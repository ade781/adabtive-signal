import { effClearanceWidth, SimVehicle } from './behaviors';
import { SpatialHashGrid } from './spatialHash';
import { IncidentEvent } from './types';

const SCAN_RADIUS = 10.0; // meters
const SCAN_RADIUS_SQ = SCAN_RADIUS * SCAN_RADIUS;
const NEAR_MISS_TTC_THRESHOLD = 1.1; // seconds
const NEAR_MISS_PAIR_COOLDOWN = 3.5; // seconds per vehicle pair
const MAX_ACTIVE_INCIDENTS = 2;
const INCIDENT_MIN_DURATION = 10.0; // seconds
const INCIDENT_MAX_DURATION = 14.0; // seconds
const FENDER_BENDER_MIN_REL_SPEED = 3.2; // m/s (avoid false-positive low-speed shunts)
const BREAKDOWN_COOLDOWN_SEC = 25.0;
const INCIDENT_LOOKAHEAD_DIST = 24.0; // meters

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
  private minTtcByVehicle: Map<number, number> = new Map();

  private nextId = 1;
  private nearMissCount = 0;
  private incidentCount = 0;
  private clockSec = 0;
  private nextPruneSec = 10.0;
  private breakdownCooldown = 14.0;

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
    this.minTtcByVehicle.clear();
    this.snapshotBuf.length = 0;
    this.nextId = 1;
    this.nearMissCount = 0;
    this.incidentCount = 0;
    this.clockSec = 0;
    this.nextPruneSec = 10.0;
    this.breakdownCooldown = 14.0;
  }

  public clearIncidents(): void {
    this.incidents.length = 0;
    this.activeIncidentIds.clear();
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
    onCollision?: (a: SimVehicle, b: SimVehicle, incident: IncidentEvent) => void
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

    // Hold incident-involved vehicles stationary; clear flag once incident resolves
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      const incId = v.inIncidentId;
      if (incId === undefined) continue;
      if (this.activeIncidentIds.has(incId)) {
        v.speed = 0;
        v.lateralVelocity = 0;
      } else {
        v.inIncidentId = undefined;
      }
    }

    if (!enabled) return this.stepResult;

    // Periodic prune of expired near-miss cooldown entries
    if (this.clockSec >= this.nextPruneSec) {
      this.nextPruneSec = this.clockSec + 10.0;
      for (const [key, exp] of this.pairCooldownExpiry) {
        if (exp <= this.clockSec) this.pairCooldownExpiry.delete(key);
      }
    }

    // 2. Pairwise swept TTC near-miss & genuine conflict fender-bender scan
    let nearMissesThisTick = 0;
    for (let i = 0; i < vehicles.length; i++) {
      const a = vehicles[i];
      if (a.inIncidentId !== undefined) continue;

      const cosA = Math.cos(a.heading);
      const sinA = Math.sin(a.heading);
      const vax = cosA * a.speed;
      const vay = sinA * a.speed;
      const effWA = effClearanceWidth(a);
      const halfLA = a.length * 0.5;
      const halfWA = effWA * 0.5;

      const neighbors = spatialHash.queryRadius(a.x, a.y, SCAN_RADIUS, queryBuf);
      for (let j = 0; j < neighbors.length; j++) {
        const b = neighbors[j];
        if (b.id <= a.id) continue;
        if (b.inIncidentId !== undefined) continue;

        const rx = b.x - a.x;
        const ry = b.y - a.y;
        const dist2 = rx * rx + ry * ry;
        if (dist2 > SCAN_RADIUS_SQ || dist2 < 1e-6) continue;

        const dist = Math.sqrt(dist2);
        const ux = rx / dist;
        const uy = ry / dist;

        const cosB = Math.cos(b.heading);
        const sinB = Math.sin(b.heading);
        const vbx = cosB * b.speed;
        const vby = sinB * b.speed;
        const effWB = effClearanceWidth(b);
        const halfLB = b.length * 0.5;
        const halfWB = effWB * 0.5;

        const rvx = vbx - vax;
        const rvy = vby - vay;
        const rv2 = rvx * rvx + rvy * rvy;
        const relSpeed = Math.sqrt(rv2);

        // Directional half-extents projected onto center-to-center axis u
        const extA =
          Math.abs(cosA * ux + sinA * uy) * halfLA +
          Math.abs(-sinA * ux + cosA * uy) * halfWA;
        const extB =
          Math.abs(cosB * ux + sinB * uy) * halfLB +
          Math.abs(-sinB * ux + cosB * uy) * halfWB;
        const dirMinRadius = extA + extB;

        const headingDot = cosA * cosB + sinA * sinB;
        const closingDot = -(rx * rvx + ry * rvy);

        // Swept closest-approach TTC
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

              // Meaningful aggressive near-miss (avoid steady parallel car-following spam)
              const aggressiveConverge = headingDot < 0.78 || relSpeed > 2.2;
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

        // Genuine high-speed conflict fender-bender check
        if (this.incidents.length < MAX_ACTIVE_INCIDENTS) {
          const isGenuineConflict =
            headingDot < 0.65 ||
            Boolean(a.willRunRed) ||
            Boolean(b.willRunRed) ||
            (a.originArm !== b.originArm && headingDot < 0.85);
          const sideGapLimit = (halfWA + halfWB) * 1.15 + 0.55;
          const deepOverlap = dist < dirMinRadius * 0.72 && dist < sideGapLimit;
          if (deepOverlap && relSpeed > FENDER_BENDER_MIN_REL_SPEED && isGenuineConflict) {
            const dur =
              INCIDENT_MIN_DURATION +
              (((a.id * 37 + b.id * 17) & 255) / 255) * (INCIDENT_MAX_DURATION - INCIDENT_MIN_DURATION);
            const inc: IncidentEvent = {
              id: this.nextId++,
              x: (a.x + b.x) * 0.5,
              y: (a.y + b.y) * 0.5,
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
            this.incidentCount++;
            a.inIncidentId = inc.id;
            b.inIncidentId = inc.id;
            a.speed = 0;
            b.speed = 0;
            a.lateralVelocity = 0;
            b.lateralVelocity = 0;
            if (onCollision) onCollision(a, b, inc);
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
        const hash = ((Math.floor(this.clockSec * 1000) * 2654435761) >>> 0) / 4294967296;
        if (hash < prob) {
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
