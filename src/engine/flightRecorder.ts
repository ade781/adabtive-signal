import type { SimEvent } from './simEvents';
import type { SignalState, SimConfig, SimSnapshot, Vehicle } from './types';

export const EVENT_MAX_AGE_SEC = 3600;
export const EVENT_MAX_COUNT = 2000;
export const TRAJ_SAMPLE_INTERVAL_SEC = 0.25; // 4 Hz
export const TRAJ_WINDOW_SEC = 30;
export const TRAJ_MAX_FRAMES = Math.round(TRAJ_WINDOW_SEC / TRAJ_SAMPLE_INTERVAL_SEC); // 120
export const MAX_BUNDLE_BYTES = 900 * 1024; // Safety margin below Nginx 1 MB limit
export const MAX_GLOBAL_VEHICLES = 25;
export const FOCUS_NEIGHBOR_RADIUS_M = 12;

export type FlightEventKind =
  | SimEvent['kind']
  | 'stuck_box'
  | 'stuck_road'
  | 'reverse_start'
  | 'overtake_abort'
  | 'hard_brake'
  | 'yellow_box_hold';

export interface FlightEventRecord {
  t: number;
  kind: FlightEventKind;
  vid?: number;
  x?: number;
  y?: number;
  val?: number;
  msg?: string;
}

/**
 * Compact vehicle sample tuple:
 * [id, cls, x, y, heading, speed, latOffset, steer, wheel, lean, frust, flagMask, intent, lock]
 * flagMask bits: 1=reversing, 2=brakingHard, 4=isYielding, 8=holdingYellowBox,
 *                16=overtaking, 32=inIncident, 64=emergency, 128=player
 */
export type CompactVehicleSample = [
  number, // id
  'm' | 'c' | 'h', // class short code
  number, // x
  number, // y
  number, // heading (rad)
  number, // speed (m/s)
  number, // lateralOffset (m)
  number, // steerAngle/wheelAngle (rad)
  number, // leanAngle (rad)
  number, // frustration (0..1)
  number, // flagMask
  string, // intentTag
  string, // lockReason (short)
];

interface TrajectoryFrame {
  t: number;
  sigColor: SignalState['activeColor'];
  sigArm: string;
  vehicles: CompactVehicleSample[];
}

export interface VehicleTrajectorySeries {
  id: number;
  vClass: Vehicle['vClass'];
  archetype?: Vehicle['archetype'];
  originArm: string;
  destArm: string;
  turn: Vehicle['turn'];
  samples: Array<[number, number, number, number, number, number, number, number, number, number, string, string]>;
  // [t, x, y, h, v, lat, steer, lean, frust, flagMask, intent, lock]
}

export interface FlightLogBundle {
  meta: {
    schema: 'adaptive-signal-flight-log/v1';
    capturedAt: string;
    simTime: number;
    seed: number;
    mode: 'global' | 'vehicle';
    focusVehicleId: number | null;
    note: string;
    userAgent?: string;
    eventWindowSec: number;
    trajectoryWindowSec: number;
    sampleHz: number;
    truncatedEvents: boolean;
  };
  config: SimConfig;
  signal: {
    activeArm: string;
    activeColor: SignalState['activeColor'];
    phaseRemaining: number;
    cycleNumber: number;
    mode?: SignalState['mode'];
    armLights: SignalState['armLights'];
  };
  statsSummary: {
    totalExitedAllTime: number;
    activeVehicles: number;
    activeQueueCount: number;
    boxStuckCount: number;
    avgWaitTime: number;
    maxWaitTime: number;
    nearMissCount: number;
    incidentCount: number;
    reverseRecoveryCount: number;
    yellowBoxHoldCount: number;
    carOvertakeCount: number;
    oncomingOvertakeCount: number;
    weather?: string;
    friction?: number;
  };
  targetSummary: {
    id: number;
    foundActive: boolean;
    snapshot?: Partial<Vehicle>;
    neighborIds: number[];
  } | null;
  anomalySummary: {
    eventCountsByKind: Record<string, number>;
    topStuckVehicleIds: number[];
    topHardBrakeVehicleIds: number[];
    activeIncidents: NonNullable<SimSnapshot['incidents']>;
  };
  events: FlightEventRecord[];
  trajectories: Record<string, VehicleTrajectorySeries>;
}

function r2(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function classShort(c: Vehicle['vClass']): 'm' | 'c' | 'h' {
  return c === 'motor' ? 'm' : c === 'heavy' ? 'h' : 'c';
}

function computeFlags(v: Vehicle): number {
  let mask = 0;
  if (v.isReversing) mask |= 1;
  if (v.brakingHard) mask |= 2;
  if (v.isYielding) mask |= 4;
  if (v.holdingYellowBox) mask |= 8;
  if (v.overtakeState && v.overtakeState !== 'none') mask |= 16;
  if (v.inIncidentId !== undefined) mask |= 32;
  if (v.isEmergency) mask |= 64;
  if (v.isPlayerControlled) mask |= 128;
  return mask;
}

/**
 * Hybrid Smart Flight Recorder:
 * - Event-driven anomaly log retained up to 1 hour (max 2,000 events)
 * - Compact 4 Hz trajectory ring buffer for the last 30 seconds (120 frames)
 * Zero extra allocations during skipped ticks; safe JSON size cap (< 900 KB).
 */
export class FlightRecorder {
  private events: FlightEventRecord[] = [];
  private frames: TrajectoryFrame[] = [];
  private lastSampleTime = -Infinity;
  private lastSeenMap = new Map<number, {
    vClass: Vehicle['vClass'];
    archetype?: Vehicle['archetype'];
    originArm: string;
    destArm: string;
    turn: Vehicle['turn'];
  }>();

  // Edge-trigger state maps for anomaly detection (avoids per-tick spam)
  private stuckBoxIds = new Set<number>();
  private stuckRoadSince = new Map<number, number>();
  private stuckRoadLogged = new Set<number>();
  private reversingIds = new Set<number>();
  private abortIds = new Set<number>();
  private hardBrakeIds = new Set<number>();
  private yellowBoxIds = new Set<number>();

  // Rolling counters for anomaly summary
  private hardBrakeCounts = new Map<number, number>();
  private stuckCounts = new Map<number, number>();

  public reset(): void {
    this.events.length = 0;
    this.frames.length = 0;
    this.lastSampleTime = -Infinity;
    this.lastSeenMap.clear();
    this.stuckBoxIds.clear();
    this.stuckRoadSince.clear();
    this.stuckRoadLogged.clear();
    this.reversingIds.clear();
    this.abortIds.clear();
    this.hardBrakeIds.clear();
    this.yellowBoxIds.clear();
    this.hardBrakeCounts.clear();
    this.stuckCounts.clear();
  }

  public getStats(): { eventCount: number; frameCount: number; windowSec: number } {
    const oldest = this.frames.length > 0 ? this.frames[0].t : 0;
    const newest = this.frames.length > 0 ? this.frames[this.frames.length - 1].t : 0;
    return {
      eventCount: this.events.length,
      frameCount: this.frames.length,
      windowSec: Math.max(0, r2(newest - oldest)),
    };
  }

  public recordEvents(events: readonly SimEvent[], simTime: number): void {
    if (events.length === 0) return;
    const t = r2(simTime);
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      // Skip purely UI/audio clicks to preserve anomaly capacity
      if (ev.kind === 'siren_pulse' || ev.kind === 'signal_click' || ev.kind === 'pelican_beep') {
        continue;
      }
      this.pushEvent({
        t,
        kind: ev.kind,
        vid: ev.vehicleId,
        x: ev.x !== 0 || ev.y !== 0 ? r2(ev.x) : undefined,
        y: ev.x !== 0 || ev.y !== 0 ? r2(ev.y) : undefined,
        val: ev.value !== undefined ? r2(ev.value) : undefined,
        msg: ev.label ? ev.label.slice(0, 64) : undefined,
      });
    }
    this.pruneEvents(simTime);
  }

  public recordFrame(snapshot: SimSnapshot): void {
    const simTime = snapshot.stats.simTime;
    if (!Number.isFinite(simTime)) return;
    if (simTime < this.lastSampleTime) {
      // Simulation was reset externally
      this.reset();
    }
    if (simTime - this.lastSampleTime < TRAJ_SAMPLE_INTERVAL_SEC - 1e-4) {
      return;
    }
    this.lastSampleTime = simTime;
    const t = r2(simTime);

    const vehicles = snapshot.vehicles;
    const activeIds = new Set<number>();
    const compact: CompactVehicleSample[] = new Array(vehicles.length);

    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      activeIds.add(v.id);
      if (!this.lastSeenMap.has(v.id)) {
        this.lastSeenMap.set(v.id, {
          vClass: v.vClass,
          archetype: v.archetype,
          originArm: v.originArm,
          destArm: v.destArm,
          turn: v.turn,
        });
      }

      compact[i] = [
        v.id,
        classShort(v.vClass),
        r2(v.x),
        r2(v.y),
        r2(v.heading),
        r2(v.speed),
        r2(v.lateralOffset),
        r2(v.wheelAngle),
        r2(v.leanAngle),
        r2(v.frustration),
        computeFlags(v),
        v.intentTag ?? 'cruise',
        (v.lockReason ?? '').slice(0, 28),
      ];

      // Edge-triggered anomaly detectors
      this.detectVehicleAnomalies(v, t, snapshot.signal.armLights[v.originArm as keyof typeof snapshot.signal.armLights]);
    }

    // Cleanup exited vehicles from edge-trigger sets
    for (const id of this.stuckBoxIds) if (!activeIds.has(id)) this.stuckBoxIds.delete(id);
    for (const id of this.stuckRoadSince.keys()) if (!activeIds.has(id)) this.stuckRoadSince.delete(id);
    for (const id of this.stuckRoadLogged) if (!activeIds.has(id)) this.stuckRoadLogged.delete(id);
    for (const id of this.reversingIds) if (!activeIds.has(id)) this.reversingIds.delete(id);
    for (const id of this.abortIds) if (!activeIds.has(id)) this.abortIds.delete(id);
    for (const id of this.hardBrakeIds) if (!activeIds.has(id)) this.hardBrakeIds.delete(id);
    for (const id of this.yellowBoxIds) if (!activeIds.has(id)) this.yellowBoxIds.delete(id);

    this.frames.push({
      t,
      sigColor: snapshot.signal.activeColor,
      sigArm: snapshot.signal.activeArm,
      vehicles: compact,
    });

    // Evict frames older than TRAJ_WINDOW_SEC or exceeding TRAJ_MAX_FRAMES
    const minTime = simTime - TRAJ_WINDOW_SEC;
    while (
      this.frames.length > TRAJ_MAX_FRAMES ||
      (this.frames.length > 1 && this.frames[0].t < minTime)
    ) {
      this.frames.shift();
    }

    this.pruneEvents(simTime);
  }

  private detectVehicleAnomalies(v: Vehicle, t: number, originColor?: string): void {
    const inBox =
      !v.isSlipLane &&
      !v.isUTurn &&
      !v.hasExitedIntersection &&
      v.distanceAlongPath + v.length * 0.5 > v.stopLineDist + 0.1;

    // 1. Stuck inside intersection box
    if (inBox && v.speed < 0.35 && !v.isReversing && v.inIncidentId === undefined) {
      if (v.waitingTime > 0 || (this.stuckBoxIds.has(v.id) === false && v.speed < 0.1)) {
        if (!this.stuckBoxIds.has(v.id)) {
          this.stuckBoxIds.add(v.id);
          this.stuckCounts.set(v.id, (this.stuckCounts.get(v.id) ?? 0) + 1);
          this.pushEvent({
            t,
            kind: 'stuck_box',
            vid: v.id,
            x: r2(v.x),
            y: r2(v.y),
            msg: (v.lockReason ?? '').slice(0, 40),
          });
        }
      }
    } else if (!inBox || v.speed >= 1.0) {
      this.stuckBoxIds.delete(v.id);
    }

    // 2. Stuck mid-road on green (> 6.5s) or exit leg (> 3.5s)
    // Skip deep approach queue vehicles right after signal flips green to avoid false stuck floods
    const inDeepGreenQueue =
      !v.hasExitedIntersection &&
      originColor === 'green' &&
      v.stopLineDist - v.distanceAlongPath > 12.0;
    const stoppedNotSignal =
      v.speed < 0.25 &&
      !v.isReversing &&
      !v.isYielding &&
      !v.holdingYellowBox &&
      v.inIncidentId === undefined &&
      (v.hasExitedIntersection || originColor === 'green');
    const stuckThreshold = v.hasExitedIntersection ? 3.5 : inDeepGreenQueue ? 12.0 : 6.5;
    if (stoppedNotSignal) {
      const start = this.stuckRoadSince.get(v.id);
      if (start === undefined) {
        this.stuckRoadSince.set(v.id, t);
      } else if (t - start >= stuckThreshold && !this.stuckRoadLogged.has(v.id)) {
        this.stuckRoadLogged.add(v.id);
        this.stuckCounts.set(v.id, (this.stuckCounts.get(v.id) ?? 0) + 1);
        this.pushEvent({
          t,
          kind: 'stuck_road',
          vid: v.id,
          x: r2(v.x),
          y: r2(v.y),
          val: r2(t - start),
          msg: (v.lockReason ?? '').slice(0, 40),
        });
      }
    } else if (v.speed >= 0.8 || v.isYielding || v.holdingYellowBox || originColor === 'red') {
      this.stuckRoadSince.delete(v.id);
      this.stuckRoadLogged.delete(v.id);
    }

    // 3. Reverse start
    if (v.isReversing && !this.reversingIds.has(v.id)) {
      this.reversingIds.add(v.id);
      this.pushEvent({ t, kind: 'reverse_start', vid: v.id, x: r2(v.x), y: r2(v.y) });
    } else if (!v.isReversing) {
      this.reversingIds.delete(v.id);
    }

    // 4. Overtake abort
    if (v.overtakeState === 'abort' && !this.abortIds.has(v.id)) {
      this.abortIds.add(v.id);
      this.pushEvent({ t, kind: 'overtake_abort', vid: v.id, x: r2(v.x), y: r2(v.y) });
    } else if (v.overtakeState !== 'abort') {
      this.abortIds.delete(v.id);
    }

    // 5. Hard braking
    if (v.brakingHard && v.speed > 2.0 && !this.hardBrakeIds.has(v.id)) {
      this.hardBrakeIds.add(v.id);
      this.hardBrakeCounts.set(v.id, (this.hardBrakeCounts.get(v.id) ?? 0) + 1);
      this.pushEvent({ t, kind: 'hard_brake', vid: v.id, x: r2(v.x), y: r2(v.y), val: r2(v.speed) });
    } else if (!v.brakingHard) {
      this.hardBrakeIds.delete(v.id);
    }

    // 6. Yellow box hold
    if (v.holdingYellowBox && !this.yellowBoxIds.has(v.id)) {
      this.yellowBoxIds.add(v.id);
      this.pushEvent({ t, kind: 'yellow_box_hold', vid: v.id, x: r2(v.x), y: r2(v.y) });
    } else if (!v.holdingYellowBox) {
      this.yellowBoxIds.delete(v.id);
    }
  }

  private pushEvent(ev: FlightEventRecord): void {
    this.events.push(ev);
    if (this.events.length > EVENT_MAX_COUNT) {
      this.events.shift();
    }
  }

  private pruneEvents(simTime: number): void {
    const minT = simTime - EVENT_MAX_AGE_SEC;
    while (this.events.length > 0 && this.events[0].t < minT) {
      this.events.shift();
    }
    if (this.events.length > EVENT_MAX_COUNT) {
      this.events.splice(0, this.events.length - EVENT_MAX_COUNT);
    }
  }

  public buildBundle(opts: {
    snapshot: SimSnapshot;
    seed: number;
    note?: string;
    focusVehicleId?: number | null;
  }): FlightLogBundle {
    const { snapshot, seed } = opts;
    const note = (opts.note ?? '').trim().slice(0, 500);
    const focusId =
      opts.focusVehicleId !== undefined && opts.focusVehicleId !== null
        ? opts.focusVehicleId
        : null;

    // Event counts summary
    const eventCountsByKind: Record<string, number> = {};
    for (let i = 0; i < this.events.length; i++) {
      const k = this.events[i].kind;
      eventCountsByKind[k] = (eventCountsByKind[k] ?? 0) + 1;
    }

    const topStuckVehicleIds = [...this.stuckCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([id]) => id);
    const topHardBrakeVehicleIds = [...this.hardBrakeCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([id]) => id);

    // Choose target vehicle IDs for trajectory inclusion
    const includedIds = new Set<number>();
    let targetSummary: FlightLogBundle['targetSummary'] = null;

    if (focusId !== null) {
      includedIds.add(focusId);
      const activeTarget = snapshot.vehicles.find((v) => v.id === focusId);
      const neighborIds: number[] = [];

      if (activeTarget) {
        const r2Max = FOCUS_NEIGHBOR_RADIUS_M * FOCUS_NEIGHBOR_RADIUS_M;
        for (let i = 0; i < snapshot.vehicles.length; i++) {
          const other = snapshot.vehicles[i];
          if (other.id === focusId) continue;
          const dx = other.x - activeTarget.x;
          const dy = other.y - activeTarget.y;
          if (dx * dx + dy * dy <= r2Max) {
            neighborIds.push(other.id);
            includedIds.add(other.id);
          }
        }
        if (activeTarget.leaderId !== undefined) includedIds.add(activeTarget.leaderId);
        if (activeTarget.blockerId !== undefined) includedIds.add(activeTarget.blockerId);
        if (activeTarget.yieldTargetId !== undefined) includedIds.add(activeTarget.yieldTargetId);

        targetSummary = {
          id: focusId,
          foundActive: true,
          snapshot: {
            id: activeTarget.id,
            vClass: activeTarget.vClass,
            archetype: activeTarget.archetype,
            originArm: activeTarget.originArm,
            destArm: activeTarget.destArm,
            turn: activeTarget.turn,
            laneIndex: activeTarget.laneIndex,
            x: r2(activeTarget.x),
            y: r2(activeTarget.y),
            heading: r2(activeTarget.heading),
            speed: r2(activeTarget.speed),
            lateralOffset: r2(activeTarget.lateralOffset),
            wheelAngle: r2(activeTarget.wheelAngle),
            leanAngle: r2(activeTarget.leanAngle),
            frustration: r2(activeTarget.frustration),
            waitingTime: r2(activeTarget.waitingTime),
            intentTag: activeTarget.intentTag,
            lockReason: activeTarget.lockReason,
            leaderId: activeTarget.leaderId,
            blockerId: activeTarget.blockerId,
            yieldTargetId: activeTarget.yieldTargetId,
            overtakeState: activeTarget.overtakeState,
            isReversing: activeTarget.isReversing,
            isYielding: activeTarget.isYielding,
            holdingYellowBox: activeTarget.holdingYellowBox,
            inIncidentId: activeTarget.inIncidentId,
            ttcMin: activeTarget.ttcMin !== undefined ? r2(activeTarget.ttcMin) : undefined,
          },
          neighborIds,
        };
      } else {
        targetSummary = {
          id: focusId,
          foundActive: false,
          neighborIds: [],
        };
      }
    } else {
      // Global mode: prioritize vehicles with active anomalies, then closest to intersection center
      const scored = snapshot.vehicles.map((v) => {
        let score = 0;
        if (v.inIncidentId !== undefined) score += 100;
        if (v.isReversing) score += 80;
        if (this.stuckBoxIds.has(v.id) || this.stuckRoadLogged.has(v.id)) score += 70;
        if (v.overtakeState && v.overtakeState !== 'none') score += 45;
        if (v.holdingYellowBox) score += 35;
        if (v.isYielding) score += 25;
        if (v.brakingHard) score += 20;
        if (v.isEmergency) score += 50;
        if (v.isPlayerControlled) score += 60;
        const distCenter = Math.hypot(v.x, v.y);
        score += Math.max(0, 30 - distCenter * 0.5);
        return { id: v.id, score };
      });
      scored.sort((a, b) => b.score - a.score);
      for (let i = 0; i < Math.min(MAX_GLOBAL_VEHICLES, scored.length); i++) {
        includedIds.add(scored[i].id);
      }
      for (const id of topStuckVehicleIds) {
        if (includedIds.size >= MAX_GLOBAL_VEHICLES + 4) break;
        includedIds.add(id);
      }
    }

    // Build compact trajectories map from ring buffer
    const trajectories: Record<string, VehicleTrajectorySeries> = {};
    for (let f = 0; f < this.frames.length; f++) {
      const frame = this.frames[f];
      for (let i = 0; i < frame.vehicles.length; i++) {
        const row = frame.vehicles[i];
        const vid = row[0];
        if (!includedIds.has(vid)) continue;
        const key = String(vid);
        let series = trajectories[key];
        if (!series) {
          const meta = this.lastSeenMap.get(vid);
          series = {
            id: vid,
            vClass: meta?.vClass ?? (row[1] === 'm' ? 'motor' : row[1] === 'h' ? 'heavy' : 'car'),
            archetype: meta?.archetype,
            originArm: meta?.originArm ?? '',
            destArm: meta?.destArm ?? '',
            turn: meta?.turn ?? 'straight',
            samples: [],
          };
          trajectories[key] = series;
        }
        // [t, x, y, h, v, lat, steer, lean, frust, flagMask, intent, lock]
        series.samples.push([
          frame.t,
          row[2],
          row[3],
          row[4],
          row[5],
          row[6],
          row[7],
          row[8],
          row[9],
          row[10],
          row[11],
          row[12],
        ]);
      }
    }

    const bundle: FlightLogBundle = {
      meta: {
        schema: 'adaptive-signal-flight-log/v1',
        capturedAt: new Date().toISOString(),
        simTime: r2(snapshot.stats.simTime),
        seed,
        mode: focusId !== null ? 'vehicle' : 'global',
        focusVehicleId: focusId,
        note,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 120) : undefined,
        eventWindowSec: EVENT_MAX_AGE_SEC,
        trajectoryWindowSec: TRAJ_WINDOW_SEC,
        sampleHz: Math.round(1 / TRAJ_SAMPLE_INTERVAL_SEC),
        truncatedEvents: false,
      },
      config: snapshot.config,
      signal: {
        activeArm: snapshot.signal.activeArm,
        activeColor: snapshot.signal.activeColor,
        phaseRemaining: r2(snapshot.signal.phaseRemaining),
        cycleNumber: snapshot.signal.cycleNumber,
        mode: snapshot.signal.mode,
        armLights: snapshot.signal.armLights,
      },
      statsSummary: {
        totalExitedAllTime: snapshot.stats.totalExitedAllTime,
        activeVehicles: snapshot.vehicles.length,
        activeQueueCount: snapshot.stats.activeQueueCount,
        boxStuckCount: snapshot.stats.boxStuckCount,
        avgWaitTime: r2(snapshot.stats.avgWaitTime),
        maxWaitTime: r2(snapshot.stats.maxWaitTime),
        nearMissCount: snapshot.stats.nearMissCount ?? 0,
        incidentCount: snapshot.stats.incidentCount ?? 0,
        reverseRecoveryCount: snapshot.stats.reverseRecoveryCount ?? 0,
        yellowBoxHoldCount: snapshot.stats.yellowBoxHoldCount ?? 0,
        carOvertakeCount: snapshot.stats.carOvertakeCount ?? 0,
        oncomingOvertakeCount: snapshot.stats.oncomingOvertakeCount ?? 0,
        weather: snapshot.stats.environment?.weather,
        friction: snapshot.stats.environment?.friction,
      },
      targetSummary,
      anomalySummary: {
        eventCountsByKind,
        topStuckVehicleIds,
        topHardBrakeVehicleIds,
        activeIncidents: snapshot.incidents ? snapshot.incidents.slice(0, 10) : [],
      },
      events: focusId !== null
        ? this.events.filter((ev) => ev.vid === focusId || ev.vid === undefined || includedIds.has(ev.vid))
        : this.events.slice(),
      trajectories,
    };

    // Enforce strict < 900 KB safety budget (trim oldest events first, then thin trajectories if still huge)
    let serialized = JSON.stringify(bundle);
    if (serialized.length > MAX_BUNDLE_BYTES && bundle.events.length > 200) {
      bundle.meta.truncatedEvents = true;
      while (serialized.length > MAX_BUNDLE_BYTES && bundle.events.length > 200) {
        bundle.events = bundle.events.slice(Math.floor(bundle.events.length * 0.25));
        serialized = JSON.stringify(bundle);
      }
    }
    if (serialized.length > MAX_BUNDLE_BYTES) {
      for (const series of Object.values(bundle.trajectories)) {
        if (series.samples.length > 30) {
          series.samples = series.samples.filter((_, idx) => idx % 2 === 0 || idx === series.samples.length - 1);
        }
      }
    }

    return bundle;
  }
}

export function resolveLogsApiUrl(): string {
  const base = (import.meta.env?.BASE_URL || '/').replace(/\/+$/, '');
  return `${base}/api/logs`;
}

export function downloadFlightLogJson(bundle: FlightLogBundle): void {
  const json = JSON.stringify(bundle, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const tag = bundle.meta.focusVehicleId !== null ? `veh-${bundle.meta.focusVehicleId}` : 'global';
  a.href = url;
  a.download = `adaptive-signal-log-${tag}-t${Math.round(bundle.meta.simTime)}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
