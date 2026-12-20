import { CompiledArmGeometry, CompiledTopology } from './topologyTypes';
import { Pedestrian, SignalColor } from './types';

const MAX_ACTIVE_PEDESTRIANS = 24;
const ZEBRA_OFFSET_FROM_STOP = 2.4; // meters upstream of stop line
const CURB_WAITING_MARGIN = 0.9; // meters beyond carriageway edge
const MIN_PED_SPEED = 1.15; // m/s
const MAX_PED_SPEED = 1.55; // m/s
const MAX_LOOKAHEAD_DIST = 22.0; // meters ahead of vehicle before stop line
const PED_CORRIDOR_HALF_PAD = 0.85; // lateral personal space buffer around vehicle width
const PED_RADIUS = 0.35; // meters

interface InternalPedestrian {
  id: number;
  armId: string;
  x: number;
  y: number;
  heading: number;
  speed: number;
  crossingSide: 'in' | 'out';
  state: 'waiting' | 'crossing' | 'done';
  isJaywalking: boolean;
  waitTime: number;
  /** Signed lateral coordinate along arm.inLeftNormal (+ = inbound curb, - = outbound curb) */
  latPos: number;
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

  public step(
    dt: number,
    _simTime: number,
    topology: CompiledTopology,
    armColors: Record<string, SignalColor>,
    discipline: number,
    enabled: boolean,
    rng: () => number,
    approachingVehicles?: readonly PedApproachVehicle[]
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
          this.spawnGroup(arm, 2 + Math.floor(rng() * 2), true, rng);
          cd = 5.0 + rng() * 4.0;
        } else if (cd <= 0 && waitingCount < 5 && this.peds.length < MAX_ACTIVE_PEDESTRIANS) {
          const groupSize = 1 + Math.floor(rng() * 3); // 1–3 pedestrians
          this.spawnGroup(arm, groupSize, false, rng);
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

    // Update all active pedestrians (compact in place for zero-GC)
    let writeIdx = 0;
    for (let i = 0; i < this.peds.length; i++) {
      const p = this.peds[i];
      const arm = armsById[p.armId];
      if (!arm) {
        this.pool.push(p);
        continue;
      }

      if (p.state === 'waiting') {
        if (!enabled) {
          this.pool.push(p);
          continue;
        }

        p.waitTime += dt;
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
      }

      if (p.state === 'crossing') {
        p.latPos += p.latDir * p.speed * dt;
        const done = p.latDir < 0 ? p.latPos <= p.latTarget : p.latPos >= p.latTarget;
        if (done) {
          p.latPos = p.latTarget;
          p.state = 'done';
          this.totalCrossed++;
        }
        p.x = arm.outDir.x * p.alongOut + arm.inLeftNormal.x * p.latPos;
        p.y = arm.outDir.y * p.alongOut + arm.inLeftNormal.y * p.latPos;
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
    rng: () => number
  ): void {
    const startOnInbound: boolean = rng() < 0.5;
    const inCurbLat = arm.halfMedian + arm.inWidth + CURB_WAITING_MARGIN;
    const outCurbLat = -(arm.halfMedian + arm.outWidth + CURB_WAITING_MARGIN);
    const latStart = startOnInbound ? inCurbLat : outCurbLat;
    const latTarget = startOnInbound ? outCurbLat : inCurbLat;
    const latDir: -1 | 1 = startOnInbound ? -1 : 1;
    const heading = Math.atan2(arm.inLeftNormal.y * latDir, arm.inLeftNormal.x * latDir);
    const baseAlong = arm.setback + ZEBRA_OFFSET_FROM_STOP;

    for (let k = 0; k < count && this.peds.length < MAX_ACTIVE_PEDESTRIANS; k++) {
      const alongOut = baseAlong + (rng() - 0.5) * 1.4;
      const latJitter = (rng() - 0.5) * 0.6;
      const latPos = latStart + (startCrossing ? latDir * k * 0.45 : latJitter * 0.35);

      const p = this.pool.pop() ?? ({
        id: 0,
        armId: '',
        x: 0,
        y: 0,
        heading: 0,
        speed: 0,
        crossingSide: 'in',
        state: 'waiting',
        isJaywalking: false,
        waitTime: 0,
        latPos: 0,
        latTarget: 0,
        latDir: -1,
        alongOut: 0,
      } satisfies InternalPedestrian);

      p.id = this.nextId++;
      p.armId = arm.def.id;
      p.heading = heading;
      p.speed = MIN_PED_SPEED + rng() * (MAX_PED_SPEED - MIN_PED_SPEED);
      p.crossingSide = startOnInbound ? 'in' : 'out';
      p.state = startCrossing ? 'crossing' : 'waiting';
      p.isJaywalking = false;
      p.waitTime = 0;
      p.latPos = latPos;
      p.latTarget = latTarget;
      p.latDir = latDir;
      p.alongOut = alongOut;
      p.x = arm.outDir.x * alongOut + arm.inLeftNormal.x * latPos;
      p.y = arm.outDir.y * alongOut + arm.inLeftNormal.y * latPos;

      this.peds.push(p);
    }
  }
}
