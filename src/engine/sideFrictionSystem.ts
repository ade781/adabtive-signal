import { getGlobalLat } from './behaviors';
import { CompiledArmGeometry, CompiledTopology } from './topologyTypes';
import { SideFrictionZone } from './types';

const MAX_AUTO_ZONES = 2;
const AUTO_MIN_DIST_BEFORE_STOP = 14.0;
const AUTO_MAX_DIST_BEFORE_STOP = 40.0;
const AUTO_MIN_DURATION_SEC = 10.0;
const AUTO_MAX_DURATION_SEC = 18.0;
const USER_ROADWORK_DURATION_SEC = 9999;
const USER_TOGGLE_RADIUS = 4.0;
const USER_SNAP_MAX_DIST = 10.0;
const BLOCK_LOOKAHEAD_DIST = 26.0;
const MIN_ZONE_SPACING = 12.0;

export interface FrictionVehicleQuery {
  x: number;
  y: number;
  heading: number;
  length: number;
  width: number;
  originArm: string;
  laneIndex: number;
  distanceAlongPath: number;
  stopLineDist: number;
}

export interface FrictionZoneHit {
  zone: SideFrictionZone;
  gap: number;
  suggestShiftDir: 'right' | 'left' | null;
}

interface InternalZone {
  id: number;
  armId: string;
  laneIndex: number;
  distanceAlongPath: number;
  distBeforeStop: number;
  globalLat: number;
  x: number;
  y: number;
  heading: number;
  width: number;
  length: number;
  kind: SideFrictionZone['kind'];
  remainingSec: number;
  isUserPlaced: boolean;
  label: string;
}

function cloneZone(z: InternalZone): SideFrictionZone {
  return {
    id: z.id,
    armId: z.armId,
    laneIndex: z.laneIndex,
    distanceAlongPath: z.distanceAlongPath,
    x: z.x,
    y: z.y,
    heading: z.heading,
    width: z.width,
    length: z.length,
    kind: z.kind,
    remainingSec: z.remainingSec,
    isUserPlaced: z.isUserPlaced,
    label: z.label,
  };
}

/**
 * Ide #7: Authentic Indonesian Side Friction System.
 * Models angkot/bus ngetem stops, curbside parked vehicles, and interactive user-placed
 * roadwork/cone zones ("Galian Jalan").
 */
export class SideFrictionSystem {
  private zones: InternalZone[] = [];
  private pool: InternalZone[] = [];
  private nextId = 1;
  private spawnCooldown = 3.5;

  private snapshotBuf: SideFrictionZone[] = [];
  private hitZoneScratch: SideFrictionZone = {
    id: 0,
    armId: '',
    laneIndex: 0,
    distanceAlongPath: 0,
    x: 0,
    y: 0,
    heading: 0,
    width: 0,
    length: 0,
    kind: 'parked',
    remainingSec: 0,
  };
  private hitScratch: FrictionZoneHit = {
    zone: this.hitZoneScratch,
    gap: 0,
    suggestShiftDir: null,
  };

  public reset(): void {
    for (let i = 0; i < this.zones.length; i++) {
      this.pool.push(this.zones[i]);
    }
    this.zones.length = 0;
    this.snapshotBuf.length = 0;
    this.nextId = 1;
    this.spawnCooldown = 3.5;
  }

  public clearUserRoadwork(): void {
    let writeIdx = 0;
    for (let i = 0; i < this.zones.length; i++) {
      const z = this.zones[i];
      if (z.isUserPlaced) {
        this.pool.push(z);
      } else {
        this.zones[writeIdx++] = z;
      }
    }
    this.zones.length = writeIdx;
  }

  /**
   * Toggles a persistent user-placed roadwork cone zone on the closest inbound arm lane.
   * Clicking within 4m of an existing user-placed zone removes it and returns null.
   */
  public placeUserRoadwork(
    topology: CompiledTopology,
    worldX: number,
    worldY: number
  ): SideFrictionZone | null {
    // Toggle off if clicking on an existing user-placed roadwork zone
    const toggleR2 = USER_TOGGLE_RADIUS * USER_TOGGLE_RADIUS;
    for (let i = 0; i < this.zones.length; i++) {
      const z = this.zones[i];
      if (!z.isUserPlaced) continue;
      const dx = worldX - z.x;
      const dy = worldY - z.y;
      if (dx * dx + dy * dy <= toggleR2) {
        this.pool.push(z);
        this.zones.splice(i, 1);
        return null;
      }
    }

    // Find closest inbound arm lane within 10m of its centerline
    let bestArm: CompiledArmGeometry | null = null;
    let bestLane = 0;
    let bestDistBeforeStop = 0;
    let bestCenterDist = USER_SNAP_MAX_DIST;

    for (let i = 0; i < topology.armOrder.length; i++) {
      const arm = topology.armsById[topology.armOrder[i]];
      if (!arm) continue;

      const alongOut = worldX * arm.outDir.x + worldY * arm.outDir.y;
      const distBeforeStop = alongOut - arm.setback;
      if (distBeforeStop < 6.0 || distBeforeStop > Math.max(8.0, arm.def.length - 6.0)) {
        continue;
      }

      const lat = worldX * arm.inLeftNormal.x + worldY * arm.inLeftNormal.y;
      const inCenterOffset = arm.halfMedian + arm.inWidth * 0.5;
      const distFromInboundCenter = Math.abs(lat - inCenterOffset);
      if (distFromInboundCenter > USER_SNAP_MAX_DIST) continue;

      // Pick nearest inbound lane center
      let closestLane = 0;
      let minLaneErr = Infinity;
      for (let lane = 0; lane < arm.def.inLanes; lane++) {
        const err = Math.abs(lat - arm.inLaneCenters[lane]);
        if (err < minLaneErr) {
          minLaneErr = err;
          closestLane = lane;
        }
      }

      if (minLaneErr < bestCenterDist) {
        bestCenterDist = minLaneErr;
        bestArm = arm;
        bestLane = closestLane;
        bestDistBeforeStop = distBeforeStop;
      }
    }

    if (!bestArm) return null;

    const laneW = bestArm.def.inLaneWidths[bestLane] ?? 3.2;
    const laneCenter = bestArm.inLaneCenters[bestLane];
    const alongOut = bestArm.setback + bestDistBeforeStop;
    const z = this.allocZone();
    z.id = this.nextId++;
    z.armId = bestArm.def.id;
    z.laneIndex = bestLane;
    z.distBeforeStop = bestDistBeforeStop;
    z.distanceAlongPath = Math.max(0, bestArm.def.length - bestDistBeforeStop);
    z.globalLat = laneCenter;
    z.x = bestArm.outDir.x * alongOut + bestArm.inLeftNormal.x * laneCenter;
    z.y = bestArm.outDir.y * alongOut + bestArm.inLeftNormal.y * laneCenter;
    z.heading = Math.atan2(bestArm.inDir.y, bestArm.inDir.x);
    z.width = Math.min(2.6, laneW * 0.8);
    z.length = 5.2;
    z.kind = 'roadwork';
    z.remainingSec = USER_ROADWORK_DURATION_SEC;
    z.isUserPlaced = true;
    z.label = 'Galian Jalan';

    this.zones.push(z);
    return cloneZone(z);
  }

  public step(
    dt: number,
    topology: CompiledTopology,
    enabled: boolean,
    rng: () => number
  ): void {
    if (!Number.isFinite(dt) || dt <= 0) return;

    let autoCount = 0;
    let writeIdx = 0;
    for (let i = 0; i < this.zones.length; i++) {
      const z = this.zones[i];
      if (!z.isUserPlaced) {
        if (!enabled) {
          this.pool.push(z);
          continue;
        }
        z.remainingSec -= dt;
        if (z.remainingSec <= 0) {
          this.pool.push(z);
          continue;
        }
        autoCount++;
      }
      this.zones[writeIdx++] = z;
    }
    this.zones.length = writeIdx;

    if (!enabled || autoCount >= MAX_AUTO_ZONES) return;

    this.spawnCooldown -= dt;
    if (this.spawnCooldown > 0) return;

    this.trySpawnAutoZone(topology, rng);
    this.spawnCooldown = 4.5 + rng() * 5.0;
  }

  public getZones(): SideFrictionZone[] {
    const n = this.zones.length;
    this.snapshotBuf.length = n;
    for (let i = 0; i < n; i++) {
      const z = this.zones[i];
      let snap = this.snapshotBuf[i];
      if (!snap) {
        snap = cloneZone(z);
        this.snapshotBuf[i] = snap;
      } else {
        snap.id = z.id;
        snap.armId = z.armId;
        snap.laneIndex = z.laneIndex;
        snap.distanceAlongPath = z.distanceAlongPath;
        snap.x = z.x;
        snap.y = z.y;
        snap.heading = z.heading;
        snap.width = z.width;
        snap.length = z.length;
        snap.kind = z.kind;
        snap.remainingSec = z.remainingSec;
        snap.isUserPlaced = z.isUserPlaced;
        snap.label = z.label;
      }
    }
    return this.snapshotBuf.slice(0, n);
  }

  /**
   * Detects if a vehicle's current lateral footprint will hit a friction zone ahead within 26m.
   * Suggests shifting away from curb ('right' in LHT where lane 0 = median/right, lane L-1 = curb/left).
   */
  public findBlockingZone(
    v: FrictionVehicleQuery,
    lateralOffset: number,
    lw: number,
    laneCenters?: readonly number[]
  ): FrictionZoneHit | null {
    if (this.zones.length === 0) return null;
    if (v.distanceAlongPath > v.stopLineDist + 0.5) return null;

    const cosH = Math.cos(v.heading);
    const sinH = Math.sin(v.heading);
    const myHalfLen = v.length * 0.5;
    const myGlobalLat = getGlobalLat(v.laneIndex, lateralOffset, lw, laneCenters);

    let bestGap = Infinity;
    let bestZone: InternalZone | null = null;
    let bestShift: 'right' | 'left' | null = null;

    for (let i = 0; i < this.zones.length; i++) {
      const z = this.zones[i];
      if (z.armId !== v.originArm) continue;

      const dx = z.x - v.x;
      const dy = z.y - v.y;
      const fwd = dx * cosH + dy * sinH;
      const zoneHalfLen = z.length * 0.5;
      if (fwd < -zoneHalfLen * 0.6) continue;

      const gap = fwd - myHalfLen - zoneHalfLen;
      if (gap > BLOCK_LOOKAHEAD_DIST) continue;

      // Lateral footprint check in arm coordinates (falls back to vehicle-frame projection)
      const zoneLat = laneCenters && z.laneIndex < laneCenters.length ? z.globalLat : getGlobalLat(z.laneIndex, 0, lw);
      const latSep = Math.abs(myGlobalLat - zoneLat);
      const minLatNeed = (v.width + z.width) * 0.5 + 0.25;
      if (latSep >= minLatNeed) continue;

      const clampedGap = gap < 0 ? 0 : gap;
      if (clampedGap < bestGap) {
        bestGap = clampedGap;
        bestZone = z;
        // LHT: lane 0 is innermost (median / driver's right), lane L-1 is curb (driver's left).
        // Shift away from curb ('right') whenever an inner lane exists; otherwise 'left' if room.
        const maxLane = laneCenters ? laneCenters.length - 1 : Math.max(v.laneIndex, z.laneIndex);
        if (z.laneIndex > 0) {
          bestShift = 'right';
        } else if (maxLane >= 1) {
          bestShift = 'left';
        } else {
          bestShift = null;
        }
      }
    }

    if (!bestZone) return null;

    const hz = this.hitZoneScratch;
    hz.id = bestZone.id;
    hz.armId = bestZone.armId;
    hz.laneIndex = bestZone.laneIndex;
    hz.distanceAlongPath = bestZone.distanceAlongPath;
    hz.x = bestZone.x;
    hz.y = bestZone.y;
    hz.heading = bestZone.heading;
    hz.width = bestZone.width;
    hz.length = bestZone.length;
    hz.kind = bestZone.kind;
    hz.remainingSec = bestZone.remainingSec;
    hz.isUserPlaced = bestZone.isUserPlaced;
    hz.label = bestZone.label;

    this.hitScratch.zone = hz;
    this.hitScratch.gap = bestGap;
    this.hitScratch.suggestShiftDir = bestShift;
    return this.hitScratch;
  }

  private trySpawnAutoZone(topology: CompiledTopology, rng: () => number): void {
    const armCount = topology.armOrder.length;
    if (armCount === 0) return;

    const startIdx = Math.floor(rng() * armCount);
    for (let offset = 0; offset < armCount; offset++) {
      const armId = topology.armOrder[(startIdx + offset) % armCount];
      const arm = topology.armsById[armId];
      if (!arm) continue;

      const maxAllowed = Math.min(AUTO_MAX_DIST_BEFORE_STOP, arm.def.length - 10.0);
      if (maxAllowed < AUTO_MIN_DIST_BEFORE_STOP) continue;

      const distBeforeStop =
        AUTO_MIN_DIST_BEFORE_STOP + rng() * (maxAllowed - AUTO_MIN_DIST_BEFORE_STOP);
      const curbLane = arm.def.inLanes - 1;

      if (this.hasZoneConflict(armId, distBeforeStop)) continue;

      const isAngkot = rng() < 0.62;
      const laneW = arm.def.inLaneWidths[curbLane] ?? 3.2;
      // Nudge slightly closer to the curb edge for authentic Indonesian curbside friction
      const laneCenter = arm.inLaneCenters[curbLane] + Math.min(0.45, laneW * 0.14);
      const alongOut = arm.setback + distBeforeStop;

      const z = this.allocZone();
      z.id = this.nextId++;
      z.armId = armId;
      z.laneIndex = curbLane;
      z.distBeforeStop = distBeforeStop;
      z.distanceAlongPath = Math.max(0, arm.def.length - distBeforeStop);
      z.globalLat = laneCenter;
      z.x = arm.outDir.x * alongOut + arm.inLeftNormal.x * laneCenter;
      z.y = arm.outDir.y * alongOut + arm.inLeftNormal.y * laneCenter;
      z.heading = Math.atan2(arm.inDir.y, arm.inDir.x);
      z.width = isAngkot ? 1.9 : 1.8;
      z.length = isAngkot ? 4.6 : 4.2;
      z.kind = isAngkot ? 'angkot-stop' : 'parked';
      z.remainingSec =
        AUTO_MIN_DURATION_SEC + rng() * (AUTO_MAX_DURATION_SEC - AUTO_MIN_DURATION_SEC);
      z.isUserPlaced = false;
      z.label = isAngkot ? 'Angkot Ngetem' : 'Parkir Bahu';

      this.zones.push(z);
      return;
    }
  }

  private hasZoneConflict(armId: string, distBeforeStop: number): boolean {
    for (let i = 0; i < this.zones.length; i++) {
      const z = this.zones[i];
      if (z.armId === armId && Math.abs(z.distBeforeStop - distBeforeStop) < MIN_ZONE_SPACING) {
        return true;
      }
    }
    return false;
  }

  private allocZone(): InternalZone {
    return (
      this.pool.pop() ?? {
        id: 0,
        armId: '',
        laneIndex: 0,
        distanceAlongPath: 0,
        distBeforeStop: 0,
        globalLat: 0,
        x: 0,
        y: 0,
        heading: 0,
        width: 0,
        length: 0,
        kind: 'parked',
        remainingSec: 0,
        isUserPlaced: false,
        label: '',
      }
    );
  }
}
