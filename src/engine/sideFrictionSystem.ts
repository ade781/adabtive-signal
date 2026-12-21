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

const ANGKOT_APPROACH_SEC = 2.6;
const ANGKOT_STOPPED_SEC = 2.0;
const ANGKOT_DEPART_SEC = 2.6;
const ANGKOT_SLIDE_DIST_M = 9.0;
const ROADWORK_TAPER_LENGTH_M = 6.5;
const FLAGMAN_CYCLE_SEC = 9.0;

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
  requiredShiftMeters: number; // 0.4..1.2m smooth partial straddle bypass
}

interface InternalZone {
  id: number;
  armId: string;
  laneIndex: number;
  distanceAlongPath: number;
  distBeforeStop: number;
  baseDistBeforeStop: number;
  globalLat: number;
  baseGlobalLat: number;
  trafficLaneCenter: number;
  armSetback: number;
  armLength: number;
  armOutDirX: number;
  armOutDirY: number;
  armInLeftX: number;
  armInLeftY: number;
  x: number;
  y: number;
  heading: number;
  width: number;
  length: number;
  kind: SideFrictionZone['kind'];
  remainingSec: number;
  totalDurationSec: number;
  phaseTimer: number;
  flagmanTimer: number;
  phase: NonNullable<SideFrictionZone['phase']>;
  hazardBlink: boolean;
  taperLength: number;
  flagmanState?: 'go' | 'stop';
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
    phase: z.phase,
    hazardBlink: z.hazardBlink,
    taperLength: z.taperLength,
    flagmanState: z.flagmanState,
  };
}

/**
 * Returns 4 cone world coordinates tapering diagonally upstream of a roadwork zone
 * so Canvas rendering can place traffic cones cleanly without guessing geometry.
 */
export function getRoadworkTaperPoints(zone: SideFrictionZone): Array<{ x: number; y: number }> {
  const fx = Math.cos(zone.heading);
  const fy = Math.sin(zone.heading);
  // In Canvas Y-down LHT coordinates, left of travel heading (fx, fy) is (fy, -fx)
  const lx = fy;
  const ly = -fx;
  const halfLen = zone.length * 0.5;
  const halfW = zone.width * 0.5;
  const taperLen = zone.taperLength && zone.taperLength > 0 ? zone.taperLength : ROADWORK_TAPER_LENGTH_M;

  const points: Array<{ x: number; y: number }> = new Array(4);
  for (let i = 0; i < 4; i++) {
    const frac = i / 3;
    const upstream = halfLen + (i === 0 ? 0.15 : taperLen * frac);
    // Start at right/median edge just upstream of zone, widening to left/curb edge upstream
    const latShift = -halfW + zone.width * frac;
    points[i] = {
      x: zone.x - fx * upstream + lx * latShift,
      y: zone.y - fy * upstream + ly * latShift,
    };
  }
  return points;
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
  private simClock = 0;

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
    phase: 'static',
    hazardBlink: false,
    taperLength: 0,
    flagmanState: undefined,
  };
  private hitScratch: FrictionZoneHit = {
    zone: this.hitZoneScratch,
    gap: 0,
    suggestShiftDir: null,
    requiredShiftMeters: 0,
  };

  public reset(): void {
    for (let i = 0; i < this.zones.length; i++) {
      this.pool.push(this.zones[i]);
    }
    this.zones.length = 0;
    this.snapshotBuf.length = 0;
    this.nextId = 1;
    this.spawnCooldown = 3.5;
    this.simClock = 0;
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
    z.baseDistBeforeStop = bestDistBeforeStop;
    z.distanceAlongPath = Math.max(0, bestArm.def.length - bestDistBeforeStop);
    z.globalLat = laneCenter;
    z.baseGlobalLat = laneCenter;
    z.trafficLaneCenter = laneCenter;
    z.armSetback = bestArm.setback;
    z.armLength = bestArm.def.length;
    z.armOutDirX = bestArm.outDir.x;
    z.armOutDirY = bestArm.outDir.y;
    z.armInLeftX = bestArm.inLeftNormal.x;
    z.armInLeftY = bestArm.inLeftNormal.y;
    z.x = bestArm.outDir.x * alongOut + bestArm.inLeftNormal.x * laneCenter;
    z.y = bestArm.outDir.y * alongOut + bestArm.inLeftNormal.y * laneCenter;
    z.heading = Math.atan2(bestArm.inDir.y, bestArm.inDir.x);
    z.width = Math.min(2.6, laneW * 0.8);
    z.length = 5.2;
    z.kind = 'roadwork';
    z.remainingSec = USER_ROADWORK_DURATION_SEC;
    z.totalDurationSec = USER_ROADWORK_DURATION_SEC;
    z.phaseTimer = 0;
    z.flagmanTimer = 0;
    z.phase = 'static';
    z.hazardBlink = false;
    z.taperLength = ROADWORK_TAPER_LENGTH_M;
    z.flagmanState = 'go';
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
    this.simClock += dt;
    const blinkOn = Math.floor(this.simClock * 2.5) % 2 === 0;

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

      if (z.kind === 'angkot-stop') {
        this.stepAngkotZone(z, dt, blinkOn);
      } else if (z.kind === 'roadwork') {
        z.taperLength = ROADWORK_TAPER_LENGTH_M;
        z.phase = 'static';
        z.hazardBlink = false;
        z.flagmanTimer += dt;
        z.flagmanState = Math.floor(z.flagmanTimer / FLAGMAN_CYCLE_SEC) % 2 === 0 ? 'go' : 'stop';
      } else {
        z.phase = 'static';
        z.hazardBlink = false;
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
        snap.phase = z.phase;
        snap.hazardBlink = z.hazardBlink;
        snap.taperLength = z.taperLength;
        snap.flagmanState = z.flagmanState;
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
        // Shift away from curb ('right') whenever an inner lane exists or road is wide enough to squeeze;
        // otherwise 'left' if an outer lane exists.
        const maxLane = laneCenters ? laneCenters.length - 1 : Math.max(v.laneIndex, z.laneIndex);
        if (z.laneIndex > 0) {
          bestShift = 'right';
        } else if (maxLane >= 1) {
          bestShift = 'left';
        } else if (lw >= 3.4) {
          bestShift = 'right';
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
    hz.phase = bestZone.phase;
    hz.hazardBlink = bestZone.hazardBlink;
    hz.taperLength = bestZone.taperLength;
    hz.flagmanState = bestZone.flagmanState;

    this.hitScratch.zone = hz;
    this.hitScratch.gap = bestGap;
    this.hitScratch.suggestShiftDir = bestShift;
    this.hitScratch.requiredShiftMeters = bestShift
      ? Math.max(0.4, Math.min(1.25, bestZone.width * 0.45 + 0.3))
      : 0;
    return this.hitScratch;
  }

  private stepAngkotZone(z: InternalZone, dt: number, blinkOn: boolean): void {
    z.phaseTimer += dt;
    const elapsed = z.phaseTimer;
    const departStart = Math.max(ANGKOT_APPROACH_SEC + ANGKOT_STOPPED_SEC, z.totalDurationSec - ANGKOT_DEPART_SEC);
    const maxDist = Math.max(z.baseDistBeforeStop, z.armLength - 4.0);

    if (elapsed < ANGKOT_APPROACH_SEC) {
      z.phase = 'approaching';
      z.hazardBlink = false;
      const t = elapsed / ANGKOT_APPROACH_SEC;
      // Ease-out deceleration into curb stop spot
      const ease = 1 - (1 - t) * (1 - t);
      const startDist = Math.min(maxDist, z.baseDistBeforeStop + ANGKOT_SLIDE_DIST_M);
      z.distBeforeStop = startDist + (z.baseDistBeforeStop - startDist) * ease;
      z.globalLat = z.trafficLaneCenter + (z.baseGlobalLat - z.trafficLaneCenter) * ease;
    } else if (elapsed < ANGKOT_APPROACH_SEC + ANGKOT_STOPPED_SEC) {
      z.phase = 'stopped';
      z.hazardBlink = blinkOn;
      z.distBeforeStop = z.baseDistBeforeStop;
      z.globalLat = z.baseGlobalLat;
    } else if (elapsed < departStart) {
      z.phase = 'boarding';
      z.hazardBlink = blinkOn;
      z.distBeforeStop = z.baseDistBeforeStop;
      z.globalLat = z.baseGlobalLat;
    } else {
      z.phase = 'departing';
      z.hazardBlink = blinkOn;
      const departDur = Math.max(0.5, z.totalDurationSec - departStart);
      const t = Math.min(1, (elapsed - departStart) / departDur);
      // Ease-in acceleration back into inbound traffic
      const ease = t * t;
      const endDist = Math.max(4.0, z.baseDistBeforeStop - ANGKOT_SLIDE_DIST_M);
      z.distBeforeStop = z.baseDistBeforeStop + (endDist - z.baseDistBeforeStop) * ease;
      z.globalLat = z.baseGlobalLat + (z.trafficLaneCenter - z.baseGlobalLat) * ease;
    }

    z.distanceAlongPath = Math.max(0, z.armLength - z.distBeforeStop);
    const alongOut = z.armSetback + z.distBeforeStop;
    z.x = z.armOutDirX * alongOut + z.armInLeftX * z.globalLat;
    z.y = z.armOutDirY * alongOut + z.armInLeftY * z.globalLat;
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

      // Auto side friction only spawns region-universal curbside parked vehicles (no angkot ngetem).
      const laneW = arm.def.inLaneWidths[curbLane] ?? 3.2;
      const trafficLaneCenter = arm.inLaneCenters[curbLane];
      // Nudge slightly closer to the curb edge for authentic curbside friction
      const curbCenter = trafficLaneCenter + Math.min(0.45, laneW * 0.14);
      const duration =
        AUTO_MIN_DURATION_SEC + rng() * (AUTO_MAX_DURATION_SEC - AUTO_MIN_DURATION_SEC);

      const z = this.allocZone();
      z.id = this.nextId++;
      z.armId = armId;
      z.laneIndex = curbLane;
      z.baseDistBeforeStop = distBeforeStop;
      z.baseGlobalLat = curbCenter;
      z.trafficLaneCenter = trafficLaneCenter;
      z.armSetback = arm.setback;
      z.armLength = arm.def.length;
      z.armOutDirX = arm.outDir.x;
      z.armOutDirY = arm.outDir.y;
      z.armInLeftX = arm.inLeftNormal.x;
      z.armInLeftY = arm.inLeftNormal.y;
      z.heading = Math.atan2(arm.inDir.y, arm.inDir.x);
      z.width = 1.8;
      z.length = 4.2;
      z.kind = 'parked';
      z.remainingSec = duration;
      z.totalDurationSec = duration;
      z.phaseTimer = 0;
      z.flagmanTimer = 0;
      z.taperLength = 0;
      z.flagmanState = undefined;
      z.isUserPlaced = false;
      z.label = 'Parkir Bahu';

      z.distBeforeStop = distBeforeStop;
      z.globalLat = curbCenter;
      z.phase = 'static';
      z.hazardBlink = false;

      z.distanceAlongPath = Math.max(0, arm.def.length - z.distBeforeStop);
      const alongOut = arm.setback + z.distBeforeStop;
      z.x = arm.outDir.x * alongOut + arm.inLeftNormal.x * z.globalLat;
      z.y = arm.outDir.y * alongOut + arm.inLeftNormal.y * z.globalLat;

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
        baseDistBeforeStop: 0,
        globalLat: 0,
        baseGlobalLat: 0,
        trafficLaneCenter: 0,
        armSetback: 0,
        armLength: 0,
        armOutDirX: 0,
        armOutDirY: 0,
        armInLeftX: 0,
        armInLeftY: 0,
        x: 0,
        y: 0,
        heading: 0,
        width: 0,
        length: 0,
        kind: 'parked',
        remainingSec: 0,
        totalDurationSec: 0,
        phaseTimer: 0,
        flagmanTimer: 0,
        phase: 'static',
        hazardBlink: false,
        taperLength: 0,
        flagmanState: undefined,
        isUserPlaced: false,
        label: '',
      }
    );
  }
}
