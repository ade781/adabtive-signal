import { CompiledArmGeometry, CompiledTopology } from './topologyTypes';
import { Pedestrian, SignalColor } from './types';

const MAX_ACTIVE_PEDESTRIANS = 24;
const HARD_CAP_PEDESTRIANS = 40; // Allows spawnWave() to spawn full groups even when busy
const ZEBRA_OFFSET_FROM_STOP = 2.4; // meters upstream of stop line
const CURB_WAITING_MARGIN = 0.9; // meters beyond carriageway edge
const MIN_PED_SPEED = 1.15; // m/s
const MAX_PED_SPEED = 1.55; // m/s
const MAX_LOOKAHEAD_DIST = 22.0; // meters ahead of vehicle before stop line
const PED_CORRIDOR_HALF_PAD = 0.85; // lateral personal space buffer around vehicle width
const PED_RADIUS = 0.35; // meters
const SOCIAL_FORCE_RADIUS = 1.45; // meters between nearby pedestrians on same arm
const SOCIAL_FORCE_STRENGTH = 1.35; // gentle repulsion velocity scale (m/s)
const ZEBRA_BAND_HALF_WIDTH = 1.85; // meters longitudinal clamp around zebra center
const PANIC_TTC_THRESHOLD = 2.2; // seconds
const PANIC_MIN_VEH_SPEED = 2.5; // m/s
const PANIC_NEAR_MISS_COOLDOWN = 2.5; // seconds per pedestrian
const CURB_STEP_BACK_DIST = 2.2; // meters from start curb where ped steps back instead of sprinting

type PedGroupKind = 'normal' | 'school' | 'market';

interface InternalPedestrian {
  id: number;
  armId: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  heading: number;
  speed: number;
  crossingSide: 'in' | 'out';
  state: 'waiting' | 'crossing' | 'done';
  isJaywalking: boolean;
  waitTime: number;
  panicLevel: number;
  groupKind: PedGroupKind;
  nearMissCooldown: number;
  /** Signed lateral coordinate along arm.inLeftNormal (+ = inbound curb, - = outbound curb) */
  latPos: number;
  /** Start signed lateral coordinate on origin curb */
  latStart: number;
  /** Target signed lateral coordinate on opposite curb */
  latTarget: number;
  /** Walk direction along arm.inLeftNormal: -1 (in -> out) or +1 (out -> in) */
  latDir: -1 | 1;
  /** Fixed world distance along arm.outDir (setback + ZEBRA_OFFSET_FROM_STOP + small jitter) */
  alongOut: number;
}

export interface PedVehicleQuery {
  x: number;
  y: number;
  heading: number;
  length: number;
  width: number;
  originArm: string;
  distanceAlongPath: number;
  stopLineDist: number;
}

export interface PedObstacleHit {
  dist: number;
  pedId: number;
}

export interface PedApproachVehicle {
  originArm: string;
  distanceAlongPath: number;
  stopLineDist: number;
  speed: number;
  x?: number;
  y?: number;
  heading?: number;
  id?: number;
}

/**
 * Ide #6: Zebra Cross & Pelican Crossing Pedestrian System.
 * Zero-GC fixed-pool design managing curb waiting groups, signal-coordinated crossings,
 * manual pelican triggers, and low-discipline jaywalking.
 */
export class PedestrianSystem {
  private peds: InternalPedestrian[] = [];
  private pool: InternalPedestrian[] = [];
  private nextId = 1;
  private totalCrossed = 0;

  private armSpawnCooldown: Record<string, number> = Object.create(null);
  private armJaywalkCooldown: Record<string, number> = Object.create(null);
  private pelicanArmedArms: Set<string> = new Set();
  private pelicanAllRedArmed = false;

  private snapshotBuf: Pedestrian[] = [];
  private hitScratch: PedObstacleHit = { dist: 0, pedId: 0 };

  public reset(): void {
    for (let i = 0; i < this.peds.length; i++) {
      this.pool.push(this.peds[i]);
    }
    this.peds.length = 0;
    this.snapshotBuf.length = 0;
    this.nextId = 1;
    this.totalCrossed = 0;
    this.armSpawnCooldown = Object.create(null);
    this.armJaywalkCooldown = Object.create(null);
    this.pelicanArmedArms.clear();
    this.pelicanAllRedArmed = false;
  }

  public getTotalCrossed(): number {
    return this.totalCrossed;
  }

  /**
   * Forces an immediate crossing wave on `armId`, or on all red arms when `armId` is omitted.
   */
  public triggerPelicanCrossing(armId?: string): void {
    if (armId) {
      this.pelicanArmedArms.add(armId);
      for (let i = 0; i < this.peds.length; i++) {
        const p = this.peds[i];
        if (p.armId === armId && p.state === 'waiting') {
          p.state = 'crossing';
        }
      }
      return;
    }
    this.pelicanAllRedArmed = true;
  }

  /**
   * Spawns a realistic waiting wave of 4–7 pedestrians ('school' or 'market') on `armId`.
   * Returns the number of pedestrians actually spawned.
   */
  public spawnWave(
    armId: string,
    topology: CompiledTopology,
    groupKind: 'school' | 'market',
    rng: () => number
  ): number {
    const arm = topology.armsById[armId];
    if (!arm) return 0;
    const count = 4 + Math.floor(rng() * 4); // 4–7 pedestrians
    return this.spawnGroup(arm, count, false, rng, groupKind, HARD_CAP_PEDESTRIANS);
  }

  public step(
    dt: number,
    _simTime: number,
    topology: CompiledTopology,
    armColors: Record<string, SignalColor>,
    discipline: number,
    enabled: boolean,
    rng: () => number,
    approachingVehicles?: readonly PedApproachVehicle[],
    onPedNearMiss?: (
      ped: Pedestrian,
      veh: { id: number; x: number; y: number; speed: number },
      ttc: number
    ) => void
  ): void {
    if (!Number.isFinite(dt) || dt <= 0) return;

    const armOrder = topology.armOrder;
    const armsById = topology.armsById;

    if (this.pelicanAllRedArmed) {
      for (let i = 0; i < armOrder.length; i++) {
        const id = armOrder[i];
        if ((armColors[id] ?? 'red') === 'red') {
          this.pelicanArmedArms.add(id);
        }
      }
      this.pelicanAllRedArmed = false;
    }

    // Spawn small realistic groups waiting at curb when enabled
    if (enabled && this.peds.length < MAX_ACTIVE_PEDESTRIANS) {
      for (let i = 0; i < armOrder.length; i++) {
        const armId = armOrder[i];
        const arm = armsById[armId];
        if (!arm) continue;

        const prevCooldown = this.armSpawnCooldown[armId];
        let cd = prevCooldown === undefined ? 1.5 + rng() * 3.0 : prevCooldown - dt;

        // If pelican was triggered on an empty curb, spawn a crossing group immediately
        const pelicanForced = this.pelicanArmedArms.has(armId);
        let waitingCount = 0;
        for (let j = 0; j < this.peds.length; j++) {
          const p = this.peds[j];
          if (p.armId === armId && p.state === 'waiting') waitingCount++;
        }

        if (pelicanForced && waitingCount === 0 && this.peds.length < MAX_ACTIVE_PEDESTRIANS) {
          this.spawnGroup(arm, 2 + Math.floor(rng() * 2), true, rng, 'normal', MAX_ACTIVE_PEDESTRIANS);
          cd = 5.0 + rng() * 4.0;
        } else if (cd <= 0 && waitingCount < 5 && this.peds.length < MAX_ACTIVE_PEDESTRIANS) {
          const groupSize = 1 + Math.floor(rng() * 3); // 1–3 pedestrians
          this.spawnGroup(arm, groupSize, false, rng, 'normal', MAX_ACTIVE_PEDESTRIANS);
          cd = 4.5 + rng() * 6.5;
        }
        this.armSpawnCooldown[armId] = cd;
      }
    }

    // Decrement jaywalk cooldowns
    for (let i = 0; i < armOrder.length; i++) {
      const armId = armOrder[i];
      const prev = this.armJaywalkCooldown[armId];
      this.armJaywalkCooldown[armId] = prev === undefined ? 3.5 + rng() * 4.0 : prev - dt;
    }

    // Mild social-force spacing pass (zero-GC, same arm) so groups walk naturally
    const activeCount = this.peds.length;
    const minSep2 = SOCIAL_FORCE_RADIUS * SOCIAL_FORCE_RADIUS;
    for (let i = 0; i < activeCount; i++) {
      const a = this.peds[i];
      if (a.state === 'done') continue;
      const arm = armsById[a.armId];
      if (!arm) continue;

      let repAlong = 0;
      let repLat = 0;
      for (let j = 0; j < activeCount; j++) {
        if (i === j) continue;
        const b = this.peds[j];
        if (b.armId !== a.armId || b.state === 'done') continue;
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const d2 = dx * dx + dy * dy;
        if (d2 >= minSep2) continue;

        let nx: number;
        let ny: number;
        let dist: number;
        if (d2 > 1e-6) {
          dist = Math.sqrt(d2);
          nx = dx / dist;
          ny = dy / dist;
        } else {
          // Deterministic tie-break when overlapping on one pixel
          const sign = a.id > b.id ? 1 : -1;
          nx = arm.outDir.x * sign;
          ny = arm.outDir.y * sign;
          dist = 0.05;
        }

        const strength = ((SOCIAL_FORCE_RADIUS - dist) / SOCIAL_FORCE_RADIUS) * SOCIAL_FORCE_STRENGTH;
        repAlong += (nx * arm.outDir.x + ny * arm.outDir.y) * strength;
        repLat += (nx * arm.inLeftNormal.x + ny * arm.inLeftNormal.y) * strength;
      }

      if (repAlong !== 0 || repLat !== 0) {
        const zebraCenter = arm.setback + ZEBRA_OFFSET_FROM_STOP;
        const maxRep = SOCIAL_FORCE_STRENGTH;
        const clampedAlong = repAlong > maxRep ? maxRep : repAlong < -maxRep ? -maxRep : repAlong;
        a.alongOut += clampedAlong * dt * (a.state === 'waiting' ? 0.55 : 0.7);
        if (a.alongOut > zebraCenter + ZEBRA_BAND_HALF_WIDTH) {
          a.alongOut = zebraCenter + ZEBRA_BAND_HALF_WIDTH;
        } else if (a.alongOut < zebraCenter - ZEBRA_BAND_HALF_WIDTH) {
          a.alongOut = zebraCenter - ZEBRA_BAND_HALF_WIDTH;
        }
        if (a.state === 'crossing') {
          const clampedLat = repLat > 0.6 ? 0.6 : repLat < -0.6 ? -0.6 : repLat;
          a.latPos += clampedLat * dt * 0.45;
        }
      }
    }

    // Update all active pedestrians (compact in place for zero-GC)
    let writeIdx = 0;
    for (let i = 0; i < this.peds.length; i++) {
      const p = this.peds[i];
      const arm = armsById[p.armId];
      if (!arm) {
        this.pool.push(p);
        continue;
      }

      if (p.nearMissCooldown > 0) {
        p.nearMissCooldown = Math.max(0, p.nearMissCooldown - dt);
      }

      const prevX = p.x;
      const prevY = p.y;

      if (p.state === 'waiting') {
        if (!enabled) {
          this.pool.push(p);
          continue;
        }

        p.waitTime += dt;
        p.panicLevel = Math.max(0, p.panicLevel - dt * 0.7);
        const light = armColors[p.armId] ?? 'red';
        const pelicanGo = this.pelicanArmedArms.has(p.armId);

        if (light === 'red' || pelicanGo) {
          p.state = 'crossing';
          p.isJaywalking = false;
        } else if (
          discipline < 0.55 &&
          p.waitTime > 2.5 &&
          (this.armJaywalkCooldown[p.armId] ?? 0) <= 0
        ) {
          const risk = (0.55 - discipline) / 0.55; // 0..1
          const gapSafe = this.isJaywalkGapSafe(p.armId, approachingVehicles);
          if (gapSafe && rng() < (0.08 + 0.22 * risk) * dt) {
            p.state = 'crossing';
            p.isJaywalking = true;
            this.armJaywalkCooldown[p.armId] = 6.0 + rng() * 8.0;
          }
        }

        if (p.state === 'waiting') {
          p.x = arm.outDir.x * p.alongOut + arm.inLeftNormal.x * p.latPos;
          p.y = arm.outDir.y * p.alongOut + arm.inLeftNormal.y * p.latPos;
          p.vx = (p.x - prevX) / dt;
          p.vy = (p.y - prevY) / dt;
        }
      }

      if (p.state === 'crossing') {
        // Scan approaching vehicles for low-TTC panic dodge / hesitation
        let threatVeh: PedApproachVehicle | null = null;
        let minTtc = Infinity;
        if (approachingVehicles && approachingVehicles.length > 0) {
          for (let j = 0; j < approachingVehicles.length; j++) {
            const v = approachingVehicles[j];
            if (v.originArm !== p.armId || v.speed <= PANIC_MIN_VEH_SPEED) continue;

            let ttc = Infinity;
            if (v.x !== undefined && v.y !== undefined && v.heading !== undefined) {
              const cosH = Math.cos(v.heading);
              const sinH = Math.sin(v.heading);
              const dx = p.x - v.x;
              const dy = p.y - v.y;
              const fwd = dx * cosH + dy * sinH;
              if (fwd <= 0 || fwd > 25.0) continue;
              const lat = Math.abs(-dx * sinH + dy * cosH);
              if (lat > 3.2) continue;
              ttc = fwd / v.speed;
            } else {
              const distToStop = v.stopLineDist - v.distanceAlongPath;
              if (distToStop <= -1.0 || distToStop > 25.0) continue;
              ttc = Math.max(0, distToStop) / v.speed;
            }

            if (ttc < minTtc) {
              minTtc = ttc;
              threatVeh = v;
            }
          }
        }

        let moveDir: -1 | 1 = p.latDir;
        let speedMult = 1.0;

        if (threatVeh && minTtc < PANIC_TTC_THRESHOLD) {
          const targetPanic = Math.min(1, Math.max(0.25, 1 - minTtc / PANIC_TTC_THRESHOLD));
          p.panicLevel = Math.min(1, Math.max(p.panicLevel, targetPanic));

          const distFromStartCurb = Math.abs(p.latPos - p.latStart);
          if (distFromStartCurb < CURB_STEP_BACK_DIST && minTtc > 0.35) {
            // Still near the curb: hesitate / step back safely
            moveDir = (p.latDir * -1) as -1 | 1;
            speedMult = 0.85 + 0.55 * p.panicLevel;
          } else {
            // Past curb edge: sprint faster across to clear the lane
            moveDir = p.latDir;
            speedMult = 1.0 + 0.95 * p.panicLevel;
          }

          if (onPedNearMiss && p.nearMissCooldown <= 0) {
            p.nearMissCooldown = PANIC_NEAR_MISS_COOLDOWN;
            onPedNearMiss(
              {
                id: p.id,
                armId: p.armId,
                x: p.x,
                y: p.y,
                heading: p.heading,
                speed: p.speed,
                crossingSide: p.crossingSide,
                state: p.state,
                isJaywalking: p.isJaywalking,
                waitTime: p.waitTime,
                vx: p.vx,
                vy: p.vy,
                panicLevel: p.panicLevel,
                groupKind: p.groupKind,
              },
              {
                id: threatVeh.id ?? -1,
                x: threatVeh.x ?? p.x,
                y: threatVeh.y ?? p.y,
                speed: threatVeh.speed,
              },
              minTtc
            );
          }
        } else {
          p.panicLevel = Math.max(0, p.panicLevel - dt * 0.7);
          speedMult = 1.0 + 0.45 * p.panicLevel;
        }

        p.latPos += moveDir * p.speed * speedMult * dt;
        // Clamp against stepping past origin curb during step-back hesitation
        if (moveDir !== p.latDir) {
          if (p.latDir < 0 && p.latPos > p.latStart) p.latPos = p.latStart;
          if (p.latDir > 0 && p.latPos < p.latStart) p.latPos = p.latStart;
        }

        const done = p.latDir < 0 ? p.latPos <= p.latTarget : p.latPos >= p.latTarget;
        if (done) {
          p.latPos = p.latTarget;
          p.state = 'done';
          this.totalCrossed++;
        }

        p.x = arm.outDir.x * p.alongOut + arm.inLeftNormal.x * p.latPos;
        p.y = arm.outDir.y * p.alongOut + arm.inLeftNormal.y * p.latPos;
        p.vx = (p.x - prevX) / dt;
        p.vy = (p.y - prevY) / dt;
        if (p.vx * p.vx + p.vy * p.vy > 0.01) {
          p.heading = Math.atan2(p.vy, p.vx);
        } else {
          p.heading = Math.atan2(arm.inLeftNormal.y * moveDir, arm.inLeftNormal.x * moveDir);
        }
      }

      if (p.state === 'done') {
        this.pool.push(p);
        continue;
      }

      this.peds[writeIdx++] = p;
    }
    this.peds.length = writeIdx;

    // Consume pelican flags once any waiting pedestrians on that arm have started crossing
    if (this.pelicanArmedArms.size > 0) {
      this.pelicanArmedArms.clear();
    }
  }

  public getPedestrians(): Pedestrian[] {
    const n = this.peds.length;
    this.snapshotBuf.length = n;
    for (let i = 0; i < n; i++) {
      const p = this.peds[i];
      let snap = this.snapshotBuf[i];
      if (!snap) {
        snap = {
          id: p.id,
          armId: p.armId,
          x: p.x,
          y: p.y,
          heading: p.heading,
          speed: p.speed,
          crossingSide: p.crossingSide,
          state: p.state,
          isJaywalking: p.isJaywalking,
          waitTime: p.waitTime,
          vx: p.vx,
          vy: p.vy,
          panicLevel: p.panicLevel,
          groupKind: p.groupKind,
        };
        this.snapshotBuf[i] = snap;
      } else {
        snap.id = p.id;
        snap.armId = p.armId;
        snap.x = p.x;
        snap.y = p.y;
        snap.heading = p.heading;
        snap.speed = p.speed;
        snap.crossingSide = p.crossingSide;
        snap.state = p.state;
        snap.isJaywalking = p.isJaywalking;
        snap.waitTime = p.waitTime;
        snap.vx = p.vx;
        snap.vy = p.vy;
        snap.panicLevel = p.panicLevel;
        snap.groupKind = p.groupKind;
      }
    }
    return this.snapshotBuf.slice(0, n);
  }

  /**
   * Fast forward-corridor check returning distance to closest crossing pedestrian
   * within 22m before the stop line. Reuses `out` when supplied for zero-GC.
   */
  public findBlockingPedestrian(
    v: PedVehicleQuery,
    out?: PedObstacleHit
  ): PedObstacleHit | null {
    if (this.peds.length === 0) return null;
    if (v.distanceAlongPath > v.stopLineDist + 0.5) return null;

    const cosH = Math.cos(v.heading);
    const sinH = Math.sin(v.heading);
    const halfLen = v.length * 0.5;
    const maxLat = v.width * 0.5 + PED_CORRIDOR_HALF_PAD;

    let bestDist = Infinity;
    let bestPedId = -1;

    for (let i = 0; i < this.peds.length; i++) {
      const p = this.peds[i];
      if (p.state !== 'crossing') continue;
      if (p.armId !== v.originArm) continue;

      const dx = p.x - v.x;
      const dy = p.y - v.y;
      const fwd = dx * cosH + dy * sinH;
      if (fwd < halfLen - 0.35) continue;

      const gap = fwd - halfLen - PED_RADIUS;
      if (gap > MAX_LOOKAHEAD_DIST) continue;

      const lat = Math.abs(-dx * sinH + dy * cosH);
      if (lat > maxLat) continue;

      const clampedGap = gap < 0 ? 0 : gap;
      if (clampedGap < bestDist) {
        bestDist = clampedGap;
        bestPedId = p.id;
      }
    }

    if (bestPedId === -1) return null;
    const target = out ?? this.hitScratch;
    target.dist = bestDist;
    target.pedId = bestPedId;
    return target;
  }

  /**
   * Dual-side crosswalk yield check covering BOTH the origin-arm crosswalk before the stop line
   * AND the destination-arm exit crosswalk for turning / exiting vehicles.
   */
  public findBlockingPedestrianMultiArm(
    v: PedVehicleQuery & { destArm?: string; exitLineDist?: number },
    out?: PedObstacleHit
  ): PedObstacleHit | null {
    if (this.peds.length === 0) return null;

    const checkOrigin = v.distanceAlongPath <= v.stopLineDist + 0.5;
    const checkDest =
      v.destArm !== undefined &&
      v.destArm !== v.originArm &&
      (v.exitLineDist === undefined || v.distanceAlongPath <= v.exitLineDist + 6.0);

    if (!checkOrigin && !checkDest) return null;

    const cosH = Math.cos(v.heading);
    const sinH = Math.sin(v.heading);
    const halfLen = v.length * 0.5;
    const maxLat = v.width * 0.5 + PED_CORRIDOR_HALF_PAD;

    let bestDist = Infinity;
    let bestPedId = -1;

    for (let i = 0; i < this.peds.length; i++) {
      const p = this.peds[i];
      if (p.state !== 'crossing') continue;
      const matchesOrigin = checkOrigin && p.armId === v.originArm;
      const matchesDest = checkDest && p.armId === v.destArm;
      if (!matchesOrigin && !matchesDest) continue;

      const dx = p.x - v.x;
      const dy = p.y - v.y;
      const fwd = dx * cosH + dy * sinH;
      if (fwd < halfLen - 0.35) continue;

      const gap = fwd - halfLen - PED_RADIUS;
      if (gap > (matchesDest && !matchesOrigin ? 9.0 : MAX_LOOKAHEAD_DIST)) continue;

      const lat = Math.abs(-dx * sinH + dy * cosH);
      const effMaxLat = matchesDest && !matchesOrigin ? v.width * 0.5 + 0.35 : maxLat;
      if (lat > effMaxLat) continue;

      const clampedGap = gap < 0 ? 0 : gap;
      if (clampedGap < bestDist) {
        bestDist = clampedGap;
        bestPedId = p.id;
      }
    }

    if (bestPedId === -1) return null;
    const target = out ?? this.hitScratch;
    target.dist = bestDist;
    target.pedId = bestPedId;
    return target;
  }

  private isJaywalkGapSafe(
    armId: string,
    approachingVehicles?: readonly PedApproachVehicle[]
  ): boolean {
    if (!approachingVehicles) return true;
    for (let i = 0; i < approachingVehicles.length; i++) {
      const v = approachingVehicles[i];
      if (v.originArm !== armId) continue;
      const distToStop = v.stopLineDist - v.distanceAlongPath;
      if (distToStop > -1.0 && distToStop < 18.0 && v.speed > 2.2) {
        return false;
      }
    }
    return true;
  }

  private spawnGroup(
    arm: CompiledArmGeometry,
    count: number,
    startCrossing: boolean,
    rng: () => number,
    groupKind: PedGroupKind = 'normal',
    cap: number = MAX_ACTIVE_PEDESTRIANS
  ): number {
    const startOnInbound: boolean = rng() < 0.5;
    const inCurbLat = arm.halfMedian + arm.inWidth + CURB_WAITING_MARGIN;
    const outCurbLat = -(arm.halfMedian + arm.outWidth + CURB_WAITING_MARGIN);
    const latStart = startOnInbound ? inCurbLat : outCurbLat;
    const latTarget = startOnInbound ? outCurbLat : inCurbLat;
    const latDir: -1 | 1 = startOnInbound ? -1 : 1;
    const heading = Math.atan2(arm.inLeftNormal.y * latDir, arm.inLeftNormal.x * latDir);
    const baseAlong = arm.setback + ZEBRA_OFFSET_FROM_STOP;
    const speedBias = groupKind === 'school' ? 0.14 : groupKind === 'market' ? -0.14 : 0;
    const alongSpread = groupKind === 'market' ? 2.4 : 1.4;

    let spawned = 0;
    for (let k = 0; k < count && this.peds.length < cap; k++) {
      const alongOut = baseAlong + (rng() - 0.5) * alongSpread;
      const latJitter = (rng() - 0.5) * (groupKind === 'market' ? 0.9 : 0.6);
      const latPos = latStart + (startCrossing ? latDir * k * 0.45 : latJitter * 0.35);

      const p = this.pool.pop() ?? ({
        id: 0,
        armId: '',
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        heading: 0,
        speed: 0,
        crossingSide: 'in',
        state: 'waiting',
        isJaywalking: false,
        waitTime: 0,
        panicLevel: 0,
        groupKind: 'normal',
        nearMissCooldown: 0,
        latPos: 0,
        latStart: 0,
        latTarget: 0,
        latDir: -1,
        alongOut: 0,
      } satisfies InternalPedestrian);

      p.id = this.nextId++;
      p.armId = arm.def.id;
      p.heading = heading;
      p.speed = Math.max(0.85, MIN_PED_SPEED + speedBias + rng() * (MAX_PED_SPEED - MIN_PED_SPEED));
      p.crossingSide = startOnInbound ? 'in' : 'out';
      p.state = startCrossing ? 'crossing' : 'waiting';
      p.isJaywalking = false;
      p.waitTime = 0;
      p.panicLevel = 0;
      p.groupKind = groupKind;
      p.nearMissCooldown = 0;
      p.vx = 0;
      p.vy = 0;
      p.latPos = latPos;
      p.latStart = latStart;
      p.latTarget = latTarget;
      p.latDir = latDir;
      p.alongOut = alongOut;
      p.x = arm.outDir.x * alongOut + arm.inLeftNormal.x * latPos;
      p.y = arm.outDir.y * alongOut + arm.inLeftNormal.y * latPos;

      this.peds.push(p);
      spawned++;
    }
    return spawned;
  }
}
