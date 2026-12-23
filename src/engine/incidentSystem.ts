import { effClearanceWidth, SimVehicle } from './behaviors';
import {
  buildTrailerOBB,
  buildVehicleOBB,
  OBB2D,
  OBBManifold,
  resolveOBBImpulse,
  testOBBOverlapSAT,
} from './obbCollision';
import { SpatialHashGrid } from './spatialHash';
import { IncidentEvent } from './types';

const SCAN_RADIUS = 10.0; // meters (near-miss TTC sweep)
const SCAN_RADIUS_SQ = SCAN_RADIUS * SCAN_RADIUS;
const TRAILER_SCAN_RADIUS = 16.0; // meters (covers articulated heavy trailer tails)
const TRAILER_SCAN_RADIUS_SQ = TRAILER_SCAN_RADIUS * TRAILER_SCAN_RADIUS;
const NEAR_MISS_TTC_THRESHOLD = 1.1; // seconds
const NEAR_MISS_PAIR_COOLDOWN = 3.5; // seconds per vehicle pair
const MAX_ACTIVE_INCIDENTS = 2;
const INCIDENT_MIN_DURATION = 10.0; // seconds
const INCIDENT_MAX_DURATION = 14.0; // seconds
const FENDER_BENDER_MIN_REL_SPEED = 3.8; // m/s (avoid false-positive low-speed shunts)
const BREAKDOWN_COOLDOWN_SEC = 25.0;
const INCIDENT_LOOKAHEAD_DIST = 24.0; // meters
const POST_IMPACT_SLIDE_DECEL = 5.5; // m/s^2 locked-wheel slide friction
const IMPACT_RESTITUTION = 0.22;
const MIN_SAT_PENETRATION_HIT = 0.04; // meters (ignore hairline float touches)

const _incObbA: OBB2D = { x: 0, y: 0, halfL: 0, halfW: 0, cosH: 1, sinH: 0 };
const _incObbB: OBB2D = { x: 0, y: 0, halfL: 0, halfW: 0, cosH: 1, sinH: 0 };
const _incObbTrailer: OBB2D = { x: 0, y: 0, halfL: 0, halfW: 0, cosH: 1, sinH: 0 };
const _incManifold: OBBManifold = { nx: 0, ny: 0, penetration: 0, contactX: 0, contactY: 0 };

export interface IncidentVehicleQuery {
  x: number;
  y: number;
  heading: number;
  length: number;
  width: number;
  inIncidentId?: number;
}

export interface IncidentBlockHit {
  incident: IncidentEvent;
  gap: number;
}

export interface IncidentStepResult {
  nearMissesThisTick: number;
  minTtcByVehicle: Map<number, number>;
}

/**
 * Ide #9: True Swept TTC Near-Miss, Fender-Bender Collisions & Temporary Lane Blockage.
 * Uses SpatialHashGrid for O(N) pairwise sweeps with debounced near-miss tracking
 * and conservative high-speed conflict checks to prevent false-positive collisions.
 */
export class IncidentSystem {
  private incidents: IncidentEvent[] = [];
  private activeIncidentIds: Set<number> = new Set();
  private pairCooldownExpiry: Map<number, number> = new Map();
  private pairCollisionCooldown: Map<number, number> = new Map();
  private vehiclePostReleaseExpiry: Map<number, number> = new Map();
  private minTtcByVehicle: Map<number, number> = new Map();

  private nextId = 1;
  private nearMissCount = 0;
  private incidentCount = 0;
  private clockSec = 0;
  private nextPruneSec = 10.0;
  private breakdownCooldown = 14.0;
  private fallbackRngState = 0x12345678;

  private nextFallbackRng(): number {
    this.fallbackRngState = (Math.imul(this.fallbackRngState, 1664525) + 1013904223) >>> 0;
    return this.fallbackRngState / 4294967296;
  }

  private stepResult: IncidentStepResult = {
    nearMissesThisTick: 0,
    minTtcByVehicle: this.minTtcByVehicle,
  };
  private snapshotBuf: IncidentEvent[] = [];
  private blockIncidentScratch: IncidentEvent = {
    id: 0,
    x: 0,
    y: 0,
    heading: 0,
    armId: '',
    vehicleIds: [],
    severity: 'fender-bender',
    remainingSec: 0,
    radius: 0,
    resolved: false,
  };
  private blockScratch: IncidentBlockHit = {
    incident: this.blockIncidentScratch,
    gap: 0,
  };

  public reset(): void {
    this.incidents.length = 0;
    this.activeIncidentIds.clear();
    this.pairCooldownExpiry.clear();
    this.pairCollisionCooldown.clear();
    this.vehiclePostReleaseExpiry.clear();
    this.minTtcByVehicle.clear();
    this.snapshotBuf.length = 0;
    this.nextId = 1;
    this.nearMissCount = 0;
    this.incidentCount = 0;
    this.clockSec = 0;
    this.nextPruneSec = 10.0;
    this.breakdownCooldown = 14.0;
    this.fallbackRngState = 0x12345678;
  }

  public clearIncidents(): void {
    this.incidents.length = 0;
    this.activeIncidentIds.clear();
    this.pairCooldownExpiry.clear();
    this.pairCollisionCooldown.clear();
    this.vehiclePostReleaseExpiry.clear();
  }

  private createBreakdownIncident(v: SimVehicle): IncidentEvent {
    const inc: IncidentEvent = {
      id: this.nextId++,
      x: v.x,
      y: v.y,
      heading: v.heading,
      armId: v.originArm,
      vehicleIds: [v.id],
      severity: 'breakdown',
      remainingSec: INCIDENT_MIN_DURATION + 2.0,
      radius: Math.max(effClearanceWidth(v) * 0.65, 1.4),
      resolved: false,
    };
    this.incidents.push(inc);
    this.activeIncidentIds.add(inc.id);
    this.incidentCount++;
    v.inIncidentId = inc.id;
    v.speed = 0;
    v.lateralVelocity = 0;
    v.impactTimer = 0;
    v.impactSpin = 0;
    if (v.vx !== undefined) v.vx = 0;
    if (v.vy !== undefined) v.vy = 0;
    return inc;
  }

  /**
   * Triggers a breakdown incident on an eligible vehicle (prefers heavy trucks on `armId`).
   */
  public triggerBreakdown(vehicles: SimVehicle[], armId?: string): IncidentEvent | null {
    if (this.incidents.length >= MAX_ACTIVE_INCIDENTS || vehicles.length === 0) return null;
    const isEligible = (v: SimVehicle) =>
      v.inIncidentId === undefined &&
      !v.isEmergency &&
      v.distanceAlongPath >= 12 &&
      v.distanceAlongPath <= v.stopLineDist - 12 &&
      v.speed <= 7.0;

    let target: SimVehicle | null = null;
    if (armId) {
      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i];
        if (v.vClass === 'heavy' && v.originArm === armId && isEligible(v)) {
          target = v;
          break;
        }
      }
    }
    if (!target) {
      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i];
        if (v.vClass === 'heavy' && isEligible(v)) {
          target = v;
          break;
        }
      }
    }
    if (!target) return null;
    return this.createBreakdownIncident(target);
  }

  public getNearMissCount(): number {
    return this.nearMissCount;
  }

  public getIncidentCount(): number {
    return this.incidentCount;
  }

  public getIncidents(): IncidentEvent[] {
    const n = this.incidents.length;
    this.snapshotBuf.length = n;
    for (let i = 0; i < n; i++) {
      const inc = this.incidents[i];
      let snap = this.snapshotBuf[i];
      if (!snap) {
        snap = {
          id: inc.id,
          x: inc.x,
          y: inc.y,
          heading: inc.heading,
          armId: inc.armId,
          vehicleIds: inc.vehicleIds.slice(),
          severity: inc.severity,
          remainingSec: inc.remainingSec,
          radius: inc.radius,
          resolved: inc.resolved,
        };
        this.snapshotBuf[i] = snap;
      } else {
        snap.id = inc.id;
        snap.x = inc.x;
        snap.y = inc.y;
        snap.heading = inc.heading;
        snap.armId = inc.armId;
        snap.vehicleIds = inc.vehicleIds.slice();
        snap.severity = inc.severity;
        snap.remainingSec = inc.remainingSec;
        snap.radius = inc.radius;
        snap.resolved = inc.resolved;
      }
    }
    return this.snapshotBuf.slice(0, n);
  }

  public step(
    dt: number,
    vehicles: SimVehicle[],
    spatialHash: SpatialHashGrid,
    discipline: number,
    enabled: boolean,
    queryBuf: SimVehicle[],
    onCollision?: (
      a: SimVehicle,
      b: SimVehicle,
      incident: IncidentEvent,
      contact: { x: number; y: number; impactSpeed: number }
    ) => void,
    rng?: () => number,
    onIncidentReleased?: (v: SimVehicle) => void
  ): IncidentStepResult {
    this.minTtcByVehicle.clear();
    this.stepResult.nearMissesThisTick = 0;

    if (!Number.isFinite(dt) || dt <= 0) return this.stepResult;
    this.clockSec += dt;

    // 1. Update active incidents & expire resolved ones
    let writeIdx = 0;
    for (let i = 0; i < this.incidents.length; i++) {
      const inc = this.incidents[i];
      if (!enabled) {
        inc.resolved = true;
        this.activeIncidentIds.delete(inc.id);
        continue;
      }
      inc.remainingSec -= dt;
      if (inc.remainingSec <= 0) {
        inc.remainingSec = 0;
        inc.resolved = true;
        this.activeIncidentIds.delete(inc.id);
        continue;
      }
      this.incidents[writeIdx++] = inc;
    }
    this.incidents.length = writeIdx;

    // Slide & decelerate recently impacted vehicles naturally; hold stationary once settled
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      const incId = v.inIncidentId;
      if (incId === undefined) continue;
      if (this.activeIncidentIds.has(incId)) {
        const impTimer = v.impactTimer ?? 0;
        if (impTimer > 0 && v.speed >= 0.15) {
          const nextTimer = Math.max(0, impTimer - dt);
          v.impactTimer = nextTimer;

          const nextSpeed = Math.max(0, v.speed - POST_IMPACT_SLIDE_DECEL * dt);
          const speedScale = v.speed > 1e-4 ? nextSpeed / v.speed : 0;

          if (v.vx !== undefined && v.vy !== undefined) {
            v.vx *= speedScale;
            v.vy *= speedScale;
            v.x += v.vx * dt;
            v.y += v.vy * dt;
          } else {
            v.x += Math.cos(v.heading) * nextSpeed * dt;
            v.y += Math.sin(v.heading) * nextSpeed * dt;
          }

          v.speed = nextSpeed;
          v.lateralVelocity *= Math.max(0, 1 - 6.0 * dt);

          const spin = v.impactSpin ?? 0;
          if (Math.abs(spin) > 1e-3) {
            v.heading += spin * dt;
            if (v.heading > Math.PI) v.heading -= Math.PI * 2;
            else if (v.heading < -Math.PI) v.heading += Math.PI * 2;
            v.angularVel = spin;
            const nextSpin = spin * Math.max(0, 1 - 4.5 * dt);
            v.impactSpin = Math.abs(nextSpin) < 0.02 ? 0 : nextSpin;
          } else {
            v.angularVel = 0;
          }

          if (nextTimer <= 0 || nextSpeed < 0.15) {
            v.speed = 0;
            v.lateralVelocity = 0;
            v.impactTimer = 0;
            v.impactSpin = 0;
            v.angularVel = 0;
            if (v.vx !== undefined) v.vx = 0;
            if (v.vy !== undefined) v.vy = 0;
          }
        } else {
          v.speed = 0;
          v.lateralVelocity = 0;
          v.impactTimer = 0;
          v.impactSpin = 0;
          v.angularVel = 0;
          if (v.vx !== undefined) v.vx = 0;
          if (v.vy !== undefined) v.vy = 0;
        }
      } else {
        v.inIncidentId = undefined;
        v.impactTimer = 0;
        v.impactSpin = 0;
        v.angularVel = 0;
        this.vehiclePostReleaseExpiry.set(v.id, this.clockSec + 5.0);
        if (onIncidentReleased) onIncidentReleased(v);
      }
    }

    if (!enabled) return this.stepResult;

    // Periodic prune of expired near-miss cooldown entries
    if (this.clockSec >= this.nextPruneSec) {
      this.nextPruneSec = this.clockSec + 10.0;
      for (const [key, exp] of this.pairCooldownExpiry) {
        if (exp <= this.clockSec) this.pairCooldownExpiry.delete(key);
      }
      for (const [key, exp] of this.pairCollisionCooldown) {
        if (exp <= this.clockSec) this.pairCollisionCooldown.delete(key);
      }
      for (const [vid, exp] of this.vehiclePostReleaseExpiry) {
        if (exp <= this.clockSec) this.vehiclePostReleaseExpiry.delete(vid);
      }
    }

    // 2. Pairwise swept TTC near-miss & 2D OBB/SAT collision scan (including active trailers)
    let nearMissesThisTick = 0;
    for (let i = 0; i < vehicles.length; i++) {
      const a = vehicles[i];
      if (a.inIncidentId !== undefined) continue;

      const cosA = Math.cos(a.heading);
      const sinA = Math.sin(a.heading);
      const vax = a.vx !== undefined ? a.vx : cosA * a.speed;
      const vay = a.vy !== undefined ? a.vy : sinA * a.speed;
      const effWA = effClearanceWidth(a);
      const halfWA = effWA * 0.5;
      buildVehicleOBB(a, _incObbA);
      const hasTrailerA = a.vClass === 'heavy' && buildTrailerOBB(a, _incObbTrailer);

      const neighbors = spatialHash.queryRadius(a.x, a.y, TRAILER_SCAN_RADIUS, queryBuf);
      for (let j = 0; j < neighbors.length; j++) {
        const b = neighbors[j];
        if (b.id <= a.id) continue;
        if (b.inIncidentId !== undefined) continue;

        const rx = b.x - a.x;
        const ry = b.y - a.y;
        const dist2 = rx * rx + ry * ry;
        if (dist2 > TRAILER_SCAN_RADIUS_SQ || dist2 < 1e-6) continue;

        const cosB = Math.cos(b.heading);
        const sinB = Math.sin(b.heading);
        const vbx = b.vx !== undefined ? b.vx : cosB * b.speed;
        const vby = b.vy !== undefined ? b.vy : sinB * b.speed;
        const effWB = effClearanceWidth(b);
        const halfWB = effWB * 0.5;

        const rvx = vbx - vax;
        const rvy = vby - vay;
        const rv2 = rvx * rvx + rvy * rvy;
        const relSpeed = Math.sqrt(rv2);
        const headingDot = cosA * cosB + sinA * sinB;

        // Swept closest-approach TTC (kept strictly within SCAN_RADIUS = 10m)
        if (dist2 <= SCAN_RADIUS_SQ) {
          const closingDot = -(rx * rvx + ry * rvy);
          if (closingDot > 0.05 && rv2 > 0.01) {
            const tStar = closingDot / rv2;
            if (tStar > 0 && tStar <= 4.0) {
              const cpx = rx + rvx * tStar;
              const cpy = ry + rvy * tStar;
              const cpaDist = Math.hypot(cpx, cpy);
              const hitRadius = halfWA + halfWB + 0.18;

              if (cpaDist <= hitRadius + 0.65) {
                const prevA = this.minTtcByVehicle.get(a.id);
                if (prevA === undefined || tStar < prevA) {
                  this.minTtcByVehicle.set(a.id, tStar);
                }
                const prevB = this.minTtcByVehicle.get(b.id);
                if (prevB === undefined || tStar < prevB) {
                  this.minTtcByVehicle.set(b.id, tStar);
                }

                // Meaningful aggressive near-miss (avoid steady parallel car-following & slow crawl spam)
                const aggressiveConverge =
                  (a.speed > 2.0 || b.speed > 2.0) &&
                  relSpeed >= 0.8 &&
                  (headingDot < 0.78 || relSpeed > 2.2);
                if (
                  aggressiveConverge &&
                  tStar < NEAR_MISS_TTC_THRESHOLD &&
                  cpaDist <= hitRadius
                ) {
                  const pairKey = a.id * 1048576 + b.id;
                  const exp = this.pairCooldownExpiry.get(pairKey);
                  if (exp === undefined || exp <= this.clockSec) {
                    this.pairCooldownExpiry.set(pairKey, this.clockSec + NEAR_MISS_PAIR_COOLDOWN);
                    this.nearMissCount++;
                    nearMissesThisTick++;
                  }
                }
              }
            }
          }
        }

        // Genuine high-speed 2D OBB/SAT collision check (vehicle-vehicle and trailer overlaps)
        const collPairKey = a.id * 1048576 + b.id;
        const collExp = this.pairCollisionCooldown.get(collPairKey);
        const relImmA = this.vehiclePostReleaseExpiry.get(a.id) ?? 0;
        const relImmB = this.vehiclePostReleaseExpiry.get(b.id) ?? 0;
        const hasMovingParticipant = Math.max(a.speed, b.speed) >= 1.5;
        if (
          this.incidents.length < MAX_ACTIVE_INCIDENTS &&
          hasMovingParticipant &&
          relImmA <= this.clockSec &&
          relImmB <= this.clockSec &&
          (collExp === undefined || collExp <= this.clockSec)
        ) {
          const isGenuineConflict =
            headingDot < 0.65 ||
            Boolean(a.willRunRed) ||
            Boolean(b.willRunRed) ||
            (a.originArm !== b.originArm && headingDot < 0.85);

          buildVehicleOBB(b, _incObbB);
          let collided = false;
          let hitRelSpeed = relSpeed;

          // A. Direct vehicle-vs-vehicle OBB overlap
          if (
            isGenuineConflict &&
            relSpeed > FENDER_BENDER_MIN_REL_SPEED &&
            testOBBOverlapSAT(_incObbA, _incObbB, _incManifold) &&
            _incManifold.penetration > MIN_SAT_PENETRATION_HIT
          ) {
            collided = true;
          }

          // B. Intruding vehicle `b` slamming into `a`'s active trailer
          if (!collided && hasTrailerA) {
            const tVx = a.trailerVx !== undefined ? a.trailerVx : vax;
            const tVy = a.trailerVy !== undefined ? a.trailerVy : vay;
            const tRelSpeed = Math.hypot(vbx - tVx, vby - tVy);
            const tDot = _incObbTrailer.cosH * cosB + _incObbTrailer.sinH * sinB;
            const trailerConflict =
              isGenuineConflict ||
              Math.abs(tDot) < 0.85 ||
              tRelSpeed > FENDER_BENDER_MIN_REL_SPEED + 1.0;
            if (
              trailerConflict &&
              tRelSpeed > FENDER_BENDER_MIN_REL_SPEED &&
              testOBBOverlapSAT(_incObbTrailer, _incObbB, _incManifold) &&
              _incManifold.penetration > MIN_SAT_PENETRATION_HIT
            ) {
              collided = true;
              hitRelSpeed = tRelSpeed;
            }
          }

          // C. Intruding vehicle `a` slamming into `b`'s active trailer
          if (!collided && b.vClass === 'heavy' && buildTrailerOBB(b, _incObbTrailer)) {
            const tVx = b.trailerVx !== undefined ? b.trailerVx : vbx;
            const tVy = b.trailerVy !== undefined ? b.trailerVy : vby;
            const tRelSpeed = Math.hypot(vax - tVx, vay - tVy);
            const tDot = _incObbTrailer.cosH * cosA + _incObbTrailer.sinH * sinA;
            const trailerConflict =
              isGenuineConflict ||
              Math.abs(tDot) < 0.85 ||
              tRelSpeed > FENDER_BENDER_MIN_REL_SPEED + 1.0;
            if (
              trailerConflict &&
              tRelSpeed > FENDER_BENDER_MIN_REL_SPEED &&
              testOBBOverlapSAT(_incObbA, _incObbTrailer, _incManifold) &&
              _incManifold.penetration > MIN_SAT_PENETRATION_HIT
            ) {
              collided = true;
              hitRelSpeed = tRelSpeed;
            }
          }

          if (collided) {
            const contactX = _incManifold.contactX;
            const contactY = _incManifold.contactY;
            const nx = _incManifold.nx;
            const ny = _incManifold.ny;

            const impulse = resolveOBBImpulse(a, b, _incManifold, IMPACT_RESTITUTION);
            const impactSpeed = impulse.impactSpeed > 0 ? impulse.impactSpeed : hitRelSpeed;

            if (a.vx !== undefined && a.vy !== undefined && Number.isFinite(a.vx) && Number.isFinite(a.vy)) {
              a.speed = Math.hypot(a.vx, a.vy);
            }
            if (b.vx !== undefined && b.vy !== undefined && Number.isFinite(b.vx) && Number.isFinite(b.vy)) {
              b.speed = Math.hypot(b.vx, b.vy);
            }

            const dur =
              INCIDENT_MIN_DURATION +
              (((a.id * 37 + b.id * 17) & 255) / 255) * (INCIDENT_MAX_DURATION - INCIDENT_MIN_DURATION);
            const inc: IncidentEvent = {
              id: this.nextId++,
              x: contactX,
              y: contactY,
              heading: Math.atan2(sinA + sinB, cosA + cosB),
              armId: a.originArm,
              vehicleIds: [a.id, b.id],
              severity: 'fender-bender',
              remainingSec: dur,
              radius: Math.max(halfWA + halfWB, 1.8),
              resolved: false,
            };
            this.incidents.push(inc);
            this.activeIncidentIds.add(inc.id);
            // Long cooldown (10 min) so the same pair can never enter an infinite re-collision loop
            this.pairCollisionCooldown.set(collPairKey, this.clockSec + dur + 600.0);
            this.incidentCount++;

            const rollA = rng ? rng() : this.nextFallbackRng();
            const rollB = rng ? rng() : this.nextFallbackRng();
            a.inIncidentId = inc.id;
            b.inIncidentId = inc.id;
            a.impactTimer = 0.9 + rollA * 0.6;
            b.impactTimer = 0.9 + rollB * 0.6;
            a.damage = Math.min(1, (a.damage ?? 0) + impactSpeed / 12);
            b.damage = Math.min(1, (b.damage ?? 0) + impactSpeed / 12);

            const torqueSign =
              Math.sign((contactX - a.x) * ny - (contactY - a.y) * nx) ||
              (a.id % 2 === 0 ? 1 : -1);
            const fallbackSpin = Math.min(2.8, 0.35 + impactSpeed * 0.22);
            a.impactSpin =
              a.angularVel !== undefined && Math.abs(a.angularVel) > 0.05
                ? a.angularVel
                : torqueSign * fallbackSpin;
            b.impactSpin =
              b.angularVel !== undefined && Math.abs(b.angularVel) > 0.05
                ? b.angularVel
                : -torqueSign * fallbackSpin;

            if (onCollision) {
              onCollision(a, b, inc, { x: contactX, y: contactY, impactSpeed });
            }
            break; // `a` is now in an incident
          }
        }
      }
    }

    // 3. Rare vehicle breakdown event in low-discipline conditions
    if (discipline < 0.7 && this.incidents.length < MAX_ACTIVE_INCIDENTS) {
      this.breakdownCooldown -= dt;
      if (this.breakdownCooldown <= 0 && vehicles.length > 0) {
        const prob = 0.004 * (0.7 - discipline) * dt;
        const roll = rng ? rng() : this.nextFallbackRng();
        if (roll < prob) {
          for (let i = 0; i < vehicles.length; i++) {
            const v = vehicles[i];
            if (
              v.inIncidentId !== undefined ||
              v.isEmergency ||
              v.distanceAlongPath < 12 ||
              v.distanceAlongPath > v.stopLineDist - 12 ||
              v.speed > 5.0
            ) {
              continue;
            }
            this.createBreakdownIncident(v);
            this.breakdownCooldown = BREAKDOWN_COOLDOWN_SEC;
            break;
          }
        }
      }
    }

    this.stepResult.nearMissesThisTick = nearMissesThisTick;
    return this.stepResult;
  }

  /**
   * Returns closest active blocking incident in the vehicle's forward corridor within 24m.
   */
  public findBlockingIncident(v: IncidentVehicleQuery): IncidentBlockHit | null {
    if (this.incidents.length === 0) return null;

    const cosH = Math.cos(v.heading);
    const sinH = Math.sin(v.heading);
    const halfLen = v.length * 0.5;
    const halfW = v.width * 0.5;

    let bestGap = Infinity;
    let bestInc: IncidentEvent | null = null;

    for (let i = 0; i < this.incidents.length; i++) {
      const inc = this.incidents[i];
      if (inc.resolved) continue;
      if (v.inIncidentId !== undefined && v.inIncidentId === inc.id) continue;

      const dx = inc.x - v.x;
      const dy = inc.y - v.y;
      const fwd = dx * cosH + dy * sinH;
      if (fwd < -inc.radius * 0.4) continue;

      const gap = fwd - halfLen - inc.radius;
      if (gap > INCIDENT_LOOKAHEAD_DIST) continue;

      const lat = Math.abs(-dx * sinH + dy * cosH);
      if (lat > halfW + inc.radius + 0.35) continue;

      const clampedGap = gap < 0 ? 0 : gap;
      if (clampedGap < bestGap) {
        bestGap = clampedGap;
        bestInc = inc;
      }
    }

    if (!bestInc) return null;

    const bi = this.blockIncidentScratch;
    bi.id = bestInc.id;
    bi.x = bestInc.x;
    bi.y = bestInc.y;
    bi.heading = bestInc.heading;
    bi.armId = bestInc.armId;
    bi.vehicleIds = bestInc.vehicleIds;
    bi.severity = bestInc.severity;
    bi.remainingSec = bestInc.remainingSec;
    bi.radius = bestInc.radius;
    bi.resolved = bestInc.resolved;

    this.blockScratch.incident = bi;
    this.blockScratch.gap = bestGap;
    return this.blockScratch;
  }
}
