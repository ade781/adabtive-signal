import type { SimEvent } from './simEvents';
import type {
  ArchetypeStat,
  CycleRecord,
  DriverArchetype,
  FrictionHeatmapSnapshot,
  IncidentEvent,
  PhaseRecord,
  RoadMicroHazard,
  SideFrictionZone,
  SignalState,
  SimConfig,
  SimSnapshot,
  SimStats,
  Vehicle,
  VehicleClass,
} from './types';

const VCLASS_LIST: readonly VehicleClass[] = ['motor', 'car', 'heavy'];
const TURN_LIST: readonly Vehicle['turn'][] = ['left', 'straight', 'right', 'uturn'];
const ARCH_LIST: readonly DriverArchetype[] = [
  'defensive',
  'commuter',
  'hurried',
  'courier',
  'transit',
  'logistics',
];
const OV_LIST: readonly NonNullable<Vehicle['overtakeState']>[] = [
  'none',
  'pull_out',
  'passing',
  'merge_back',
  'abort',
];

// Bitmask flags packing 16 booleans into a single integer
const F_BRAKING_HARD = 1 << 0;
const F_YIELDING = 1 << 1;
const F_YELLOW_BOX = 1 << 2;
const F_REVERSING = 1 << 3;
const F_CROSS_MARKING = 1 << 4;
const F_CONNECTED = 1 << 5;
const F_EMERGENCY = 1 << 6;
const F_PLAYER = 1 << 7;
const F_EXITED = 1 << 8;
const F_HAZARD = 1 << 9;
const F_RHK_ANT = 1 << 10;
const F_OCC_PEEK = 1 << 11;
const F_IN_INCIDENT = 1 << 12;
const F_WIDE_PRE = 1 << 13;
const F_WIDE_TURN = 1 << 14;

// Compact sprite dictionary shared between encoder & decoder instances per stream
export const LIVE_SPRITE_TABLE: readonly string[] = [
  '/assets/vehicles/moto-commuter.svg',
  '/assets/vehicles/moto-scooter.svg',
  '/assets/vehicles/moto-sport.svg',
  '/assets/vehicles/moto-delivery-box.svg',
  '/assets/vehicles/moto-cruiser.svg',
  '/assets/vehicles/moto-ev-white.svg',
  '/assets/vehicles/car-sedan-navy.svg',
  '/assets/vehicles/car-sedan-white.svg',
  '/assets/vehicles/car-suv-slate.svg',
  '/assets/vehicles/car-compact-teal.svg',
  '/assets/vehicles/car-taxi-yellow.svg',
  '/assets/vehicles/car-van-delivery.svg',
  '/assets/vehicles/car-pickup-slate.svg',
  '/assets/vehicles/car-ev-mint.svg',
  '/assets/vehicles/car-luxury-black.svg',
  '/assets/vehicles/truck-box.svg',
  '/assets/vehicles/truck-heavy.svg',
  '/assets/vehicles/bus-city.svg',
  '/assets/vehicles/truck-dump.svg',
  '/assets/vehicles/truck-tanker.svg',
];

const SPRITE_TO_IDX = new Map<string, number>(
  LIVE_SPRITE_TABLE.map((url, idx) => [url, idx])
);

const ARM_SHORT_LIST = ['north', 'east', 'south', 'west'] as const;

export type LiveTrailerTuple = [number, number, number, number]; // [tx, ty, th, tLen]

/**
 * Compact 19-slot vehicle tuple (~85-105 bytes JSON vs ~2,062 bytes full object):
 * 0:id 1:clsIdx 2:spriteIdx 3:archIdx 4:turnIdx 5:x 6:y 7:heading 8:speed
 * 9:latOff 10:lean 11:frust 12:flags 13:sigCode 14:ovIdx 15:w 16:l
 * 17:originArmIdxOrStr 18:trailer?
 */
export type LiveVehicleTuple = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number | string,
  LiveTrailerTuple?,
];

export interface LiveHotPacket {
  type: 'hot';
  seq: number;
  serverTimeMs: number;
  startedAtMs: number;
  uptimeSec: number;
  viewers: number;
  running: boolean;
  speed: number;
  seed: number;
  sig: SignalState;
  st: Omit<SimStats, 'phaseHistory' | 'cycleHistory' | 'driverStats'>;
  vehs: LiveVehicleTuple[];
  sf?: SideFrictionZone[];
  inc?: IncidentEvent[];
  evs?: SimEvent[];
}

export interface LiveColdPacket {
  type: 'cold';
  cfg?: SimConfig;
  mh?: RoadMicroHazard[];
  ph?: PhaseRecord[];
  cy?: CycleRecord[];
  fg?: FrictionHeatmapSnapshot;
  drv?: Record<DriverArchetype, ArchetypeStat>;
}

function r2(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function r1(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}

function encodeFlags(v: Vehicle): number {
  let f = 0;
  if (v.brakingHard) f |= F_BRAKING_HARD;
  if (v.isYielding) f |= F_YIELDING;
  if (v.holdingYellowBox) f |= F_YELLOW_BOX;
  if (v.isReversing) f |= F_REVERSING;
  if (v.crossingMarking) f |= F_CROSS_MARKING;
  if (v.isConnected) f |= F_CONNECTED;
  if (v.isEmergency) f |= F_EMERGENCY;
  if (v.isPlayerControlled) f |= F_PLAYER;
  if (v.hasExitedIntersection) f |= F_EXITED;
  if (v.hazardActive) f |= F_HAZARD;
  if (v.rhkAnticipating) f |= F_RHK_ANT;
  if (v.occlusionPeekActive) f |= F_OCC_PEEK;
  if (v.inIncidentId !== undefined) f |= F_IN_INCIDENT;
  if (v.wideSwingState === 'pre_swing') f |= F_WIDE_PRE;
  else if (v.wideSwingState === 'turning') f |= F_WIDE_TURN;
  return f;
}

function encodeSigCode(v: Vehicle): number {
  // Low 2 bits: turnSignal (0=none, 1=left, 2=right)
  // Bits 2-3: laneChangeDir (0=none, 1=left, 2=right)
  // Bits 4-5: pendingLaneChangeDir (0=none, 1=left, 2=right)
  // Bits 6-7: destArmIdx (0=north, 1=east, 2=south, 3=west) -> 0 extra bytes!
  const enc = (d?: 'left' | 'right' | null) => (d === 'left' ? 1 : d === 'right' ? 2 : 0);
  const destIdx = Math.max(0, ARM_SHORT_LIST.indexOf(v.destArm as (typeof ARM_SHORT_LIST)[number]));
  return (
    enc(v.turnSignal) |
    (enc(v.laneChangeDir) << 2) |
    (enc(v.pendingLaneChangeDir) << 4) |
    ((destIdx & 3) << 6)
  );
}

function decodeDir(code: number): 'left' | 'right' | null {
  return code === 1 ? 'left' : code === 2 ? 'right' : null;
}

export function encodeVehicleTuple(v: Vehicle): LiveVehicleTuple {
  const clsIdx = Math.max(0, VCLASS_LIST.indexOf(v.vClass));
  const spriteIdx = SPRITE_TO_IDX.get(v.spriteKey) ?? 0;
  const archIdx = v.archetype ? Math.max(0, ARCH_LIST.indexOf(v.archetype)) : 1;
  const turnIdx = Math.max(0, TURN_LIST.indexOf(v.turn));
  const ovIdx = v.overtakeState ? Math.max(0, OV_LIST.indexOf(v.overtakeState)) : 0;
  const originIdx = ARM_SHORT_LIST.indexOf(v.originArm as (typeof ARM_SHORT_LIST)[number]);
  const originField: number | string = originIdx >= 0 ? originIdx : v.originArm;

  const base: LiveVehicleTuple = [
    v.id,
    clsIdx,
    spriteIdx,
    archIdx,
    turnIdx,
    r2(v.x),
    r2(v.y),
    r2(v.heading),
    r1(v.speed),
    r2(v.lateralOffset),
    r2(v.leanAngle),
    r2(v.frustration),
    encodeFlags(v),
    encodeSigCode(v),
    ovIdx,
    r2(v.width),
    r2(v.length),
    originField,
  ];

  if (
    v.trailerX !== undefined &&
    v.trailerY !== undefined &&
    v.trailerHeading !== undefined &&
    v.trailerLength !== undefined &&
    v.trailerLength > 0.5
  ) {
    base.push([r2(v.trailerX), r2(v.trailerY), r2(v.trailerHeading), r2(v.trailerLength)]);
  }
  return base;
}

export function encodeHotPacket(args: {
  seq: number;
  serverTimeMs: number;
  startedAtMs: number;
  uptimeSec: number;
  viewers: number;
  running: boolean;
  speed: number;
  seed: number;
  snapshot: SimSnapshot;
  events: SimEvent[];
}): LiveHotPacket {
  const { snapshot, events } = args;
  const { phaseHistory: _ph, cycleHistory: _cy, driverStats: _drv, ...st } = snapshot.stats;
  const vehs = new Array<LiveVehicleTuple>(snapshot.vehicles.length);
  for (let i = 0; i < snapshot.vehicles.length; i++) {
    vehs[i] = encodeVehicleTuple(snapshot.vehicles[i]);
  }
  const pkt: LiveHotPacket = {
    type: 'hot',
    seq: args.seq,
    serverTimeMs: args.serverTimeMs,
    startedAtMs: args.startedAtMs,
    uptimeSec: args.uptimeSec,
    viewers: args.viewers,
    running: args.running,
    speed: args.speed,
    seed: args.seed,
    sig: snapshot.signal,
    st,
    vehs,
  };
  if (snapshot.sideFrictionZones && snapshot.sideFrictionZones.length > 0) {
    pkt.sf = snapshot.sideFrictionZones;
  }
  if (snapshot.incidents && snapshot.incidents.length > 0) {
    pkt.inc = snapshot.incidents;
  }
  if (events.length > 0) {
    pkt.evs = events;
  }
  return pkt;
}

export const LIVE_COLD_MAX_PHASES = 24;
export const LIVE_COLD_MAX_CYCLES = 12;

export function encodeColdPacket(snapshot: SimSnapshot, includeConfig: boolean): LiveColdPacket {
  const pkt: LiveColdPacket = {
    type: 'cold',
    ph: snapshot.stats.phaseHistory.slice(0, LIVE_COLD_MAX_PHASES),
    cy: snapshot.stats.cycleHistory.slice(0, LIVE_COLD_MAX_CYCLES),
    drv: snapshot.stats.driverStats,
  };
  if (includeConfig) {
    pkt.cfg = snapshot.config;
    pkt.mh = snapshot.microHazards ?? [];
  }
  if (snapshot.frictionGrid) {
    pkt.fg = snapshot.frictionGrid;
  }
  return pkt;
}

export interface LiveDecoderState {
  prevPoses: Map<number, { x: number; y: number; heading: number }>;
  config: SimConfig;
  microHazards: RoadMicroHazard[];
  phaseHistory: PhaseRecord[];
  cycleHistory: CycleRecord[];
  frictionGrid?: FrictionHeatmapSnapshot;
  driverStats?: Record<DriverArchetype, ArchetypeStat>;
  inspectedDetail: Vehicle | null;
}

export function createLiveDecoderState(initialConfig: SimConfig): LiveDecoderState {
  return {
    prevPoses: new Map(),
    config: initialConfig,
    microHazards: [],
    phaseHistory: [],
    cycleHistory: [],
    inspectedDetail: null,
  };
}

export function applyColdPacket(state: LiveDecoderState, pkt: LiveColdPacket): void {
  if (pkt.cfg) state.config = pkt.cfg;
  if (pkt.mh) state.microHazards = pkt.mh;
  if (pkt.ph) state.phaseHistory = pkt.ph;
  if (pkt.cy) state.cycleHistory = pkt.cy;
  if (pkt.fg) state.frictionGrid = pkt.fg;
  if (pkt.drv) state.driverStats = pkt.drv;
}

export function applyHotPacket(state: LiveDecoderState, pkt: LiveHotPacket): SimSnapshot {
  const nextPrev = new Map<number, { x: number; y: number; heading: number }>();
  const vehicles = new Array<Vehicle>(pkt.vehs.length);
  const inspectedId = state.inspectedDetail?.id;

  for (let i = 0; i < pkt.vehs.length; i++) {
    const t = pkt.vehs[i];
    const id = t[0];
    const x = t[5];
    const y = t[6];
    const heading = t[7];
    const flags = t[12];
    const sigCode = t[13];
    const originField = t[17];
    const originArm = typeof originField === 'number' ? (ARM_SHORT_LIST[originField] ?? 'north') : originField;
    const prev = state.prevPoses.get(id);
    const tr = t[18];

    const vClass = VCLASS_LIST[t[1]] ?? 'car';
    const destArm = ARM_SHORT_LIST[(sigCode >> 6) & 3] ?? originArm;
    const veh: Vehicle = {
      id,
      vClass,
      spriteKey: LIVE_SPRITE_TABLE[t[2]] ?? LIVE_SPRITE_TABLE[0],
      archetype: ARCH_LIST[t[3]] ?? 'commuter',
      turn: TURN_LIST[t[4]] ?? 'straight',
      originArm,
      destArm,
      laneIndex: 0,
      lateralOffset: t[9],
      length: t[16],
      width: t[15],
      maxSpeed: vClass === 'heavy' ? 10.2 : 13.5,
      maxAccel: vClass === 'motor' ? 4.0 : vClass === 'heavy' ? 1.5 : 2.8,
      comfortDecel: vClass === 'motor' ? 3.4 : vClass === 'heavy' ? 2.2 : 2.8,
      minGap: 1.5,
      timeHeadway: 0.85,
      speed: t[8],
      distanceAlongPath: 0,
      totalPathLength: 100,
      stopLineDist: 50,
      exitLineDist: 65,
      x,
      y,
      heading,
      prevX: prev ? prev.x : x,
      prevY: prev ? prev.y : y,
      prevHeading: prev ? prev.heading : heading,
      leanAngle: t[10],
      frustration: t[11],
      hasExitedIntersection: Boolean(flags & F_EXITED),
      waitingTime: 0,
      brakingHard: Boolean(flags & F_BRAKING_HARD),
      isYielding: Boolean(flags & F_YIELDING),
      holdingYellowBox: Boolean(flags & F_YELLOW_BOX),
      isReversing: Boolean(flags & F_REVERSING),
      crossingMarking: Boolean(flags & F_CROSS_MARKING),
      isConnected: Boolean(flags & F_CONNECTED),
      isEmergency: Boolean(flags & F_EMERGENCY),
      isPlayerControlled: Boolean(flags & F_PLAYER),
      hazardActive: Boolean(flags & F_HAZARD),
      rhkAnticipating: Boolean(flags & F_RHK_ANT),
      occlusionPeekActive: Boolean(flags & F_OCC_PEEK),
      inIncidentId: flags & F_IN_INCIDENT ? 1 : undefined,
      wideSwingState: flags & F_WIDE_TURN ? 'turning' : flags & F_WIDE_PRE ? 'pre_swing' : 'none',
      turnSignal: decodeDir(sigCode & 3),
      laneChangeDir: decodeDir((sigCode >> 2) & 3),
      pendingLaneChangeDir: decodeDir((sigCode >> 4) & 3),
      overtakeState: OV_LIST[t[14]] ?? 'none',
      trailerX: tr ? tr[0] : undefined,
      trailerY: tr ? tr[1] : undefined,
      trailerHeading: tr ? tr[2] : undefined,
      trailerLength: tr ? tr[3] : undefined,
    };

    // Overlay rich detail fields if this vehicle is currently selected in the inspector
    if (inspectedId === id && state.inspectedDetail) {
      const d = state.inspectedDetail;
      veh.destArm = d.destArm;
      veh.laneIndex = d.laneIndex;
      veh.waitingTime = d.waitingTime;
      veh.lockReason = d.lockReason;
      veh.blockerId = d.blockerId;
      veh.leaderId = d.leaderId;
      veh.yieldTargetId = d.yieldTargetId;
      veh.ttcMin = d.ttcMin;
      veh.intentTag = d.intentTag;
      veh.svoAngle = d.svoAngle;
      veh.gLat = d.gLat;
      veh.gLon = d.gLon;
      veh.throttle = d.throttle;
      veh.brake = d.brake;
      veh.gear = d.gear;
      veh.rpmRatio = d.rpmRatio;
      veh.slipAngle = d.slipAngle;
      veh.slipRatio = d.slipRatio;
      veh.damage = d.damage;
      veh.cautionTimer = d.cautionTimer;
      veh.tailgatePressure = d.tailgatePressure;
    }

    vehicles[i] = veh;
    nextPrev.set(id, { x, y, heading });
  }

  state.prevPoses = nextPrev;

  return {
    config: state.config,
    signal: pkt.sig,
    vehicles,
    stats: {
      ...pkt.st,
      phaseHistory: state.phaseHistory,
      cycleHistory: state.cycleHistory,
      driverStats: state.driverStats,
    },
    pedestrians: [],
    sideFrictionZones: pkt.sf ?? [],
    microHazards: state.microHazards,
    incidents: pkt.inc ?? [],
    frictionGrid: state.frictionGrid,
  };
}
