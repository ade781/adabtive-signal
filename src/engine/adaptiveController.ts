import { SimVehicle } from './behaviors';
import { getArmGreenDuration, QUEUE_SPEED_THRESHOLD } from './constants';
import { CompiledTopology, MovementKind, SignalPhaseDef } from './topologyTypes';
import { ArmId, DetectorLoopState, SimConfig, VehicleClass } from './types';

const ALL_ARMS: readonly ArmId[] = ['north', 'east', 'south', 'west'];
const DEFAULT_APPROACH_WINDOW_M = 48;
const MAX_APPROACH_WINDOW_M = 110;
const MIN_DYNAMIC_WINDOW_M = 45;
const DETECTOR_NEAR_MAX_M = 8;
const DETECTOR_FAR_MIN_M = 25;
const DETECTOR_FAR_MAX_M = 40;

/**
 * Computes a dynamic upstream detection window (meters) sized to arm length and lane count,
 * capped at 110m and defaulting to 48m when topology is unavailable.
 */
export function getDynamicApproachWindow(
  config?: SimConfig,
  topology?: CompiledTopology,
  armId?: string
): number {
  if (!topology) return DEFAULT_APPROACH_WINDOW_M;
  const arm = armId ? topology.armsById[armId] : undefined;
  const armLen = arm ? arm.def.length : (config?.roadLength ?? MAX_APPROACH_WINDOW_M);
  const lanes = Math.max(1, arm ? arm.def.inLanes : (config?.lanesPerDirection ?? 2));
  return Math.min(MAX_APPROACH_WINDOW_M, Math.min(armLen, Math.max(MIN_DYNAMIC_WINDOW_M, lanes * 22)));
}

/**
 * Samples virtual inductive detector loops for every arm in the topology.
 */
export function sampleDetectorLoops(
  vehicles: readonly SimVehicle[],
  topology: CompiledTopology
): Record<string, DetectorLoopState> {
  const result: Record<string, DetectorLoopState> = Object.create(null);
  const armOrder = topology.armOrder;
  const occAccum: Record<string, number> = Object.create(null);

  for (let i = 0; i < armOrder.length; i++) {
    const armId = armOrder[i];
    result[armId] = { near: false, far: false, occupancy: 0 };
    occAccum[armId] = 0;
  }

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (v.isSlipLane) continue;
    const state = result[v.originArm];
    if (!state) continue;
    if (v.distanceAlongPath >= v.stopLineDist) continue;

    const distToStop = v.stopLineDist - v.distanceAlongPath;
    if (distToStop >= 0 && distToStop <= DETECTOR_NEAR_MAX_M) {
      state.near = true;
    }
    if (distToStop >= DETECTOR_FAR_MIN_M && distToStop <= DETECTOR_FAR_MAX_M) {
      state.far = true;
    }

    const halfLen = v.length * 0.5;
    const frontDist = Math.max(0, v.stopLineDist - (v.distanceAlongPath + halfLen));
    const rearDist = Math.min(DETECTOR_FAR_MAX_M, v.stopLineDist - (v.distanceAlongPath - halfLen));
    if (rearDist > frontDist) {
      occAccum[v.originArm] += rearDist - frontDist;
    }
  }

  for (let i = 0; i < armOrder.length; i++) {
    const armId = armOrder[i];
    const inLanes = Math.max(1, topology.armsById[armId]?.def.inLanes ?? 1);
    const capacityMeters = DETECTOR_FAR_MAX_M * inLanes;
    const occ = occAccum[armId] / capacityMeters;
    result[armId].occupancy = occ >= 1 ? 1 : occ <= 0 ? 0 : occ;
  }

  return result;
}

// Indonesian PKJI 2023 / MKJI 1997 Passenger Car Unit (EMP/SMP) equivalents
const EMP_WEIGHT: Record<VehicleClass, number> = {
  motor: 0.25,
  car: 1.0,
  heavy: 1.5,
};

interface ArmMetrics {
  queued: number;
  approaching: number;
  nearStopLine: number;
  maxWait: number;
}

function measureArm(
  vehicles: readonly SimVehicle[],
  arm: string,
  allowedMovements?: Set<MovementKind>,
  approachWindowM: number = DEFAULT_APPROACH_WINDOW_M
): ArmMetrics {
  let queued = 0;
  let approaching = 0;
  let nearStopLine = 0;
  let maxWait = 0;

  for (const v of vehicles) {
    if (v.originArm !== arm || v.distanceAlongPath >= v.stopLineDist) continue;
    if (v.isSlipLane) continue; // Slip-lane vehicles bypass the main traffic signal
    if (allowedMovements && !allowedMovements.has(v.turn)) continue;

    const emp = EMP_WEIGHT[v.vClass];
    const distToStop = v.stopLineDist - v.distanceAlongPath;
    if (v.speed < QUEUE_SPEED_THRESHOLD) {
      queued += emp;
      if (v.waitingTime > maxWait) maxWait = v.waitingTime;
    } else if (distToStop <= approachWindowM) {
      approaching += emp;
    }

    if (distToStop <= approachWindowM) {
      nearStopLine += emp;
    }
  }

  return { queued, approaching, nearStopLine, maxWait };
}

function measureAllArms(vehicles: readonly SimVehicle[], config?: SimConfig): Record<ArmId, ArmMetrics> {
  const win = getDynamicApproachWindow(config);
  return {
    north: measureArm(vehicles, 'north', undefined, win),
    east: measureArm(vehicles, 'east', undefined, win),
    south: measureArm(vehicles, 'south', undefined, win),
    west: measureArm(vehicles, 'west', undefined, win),
  };
}

function getStarvationWait(config?: SimConfig): number {
  if (!config) return 60;
  const avgBaseGreen =
    ALL_ARMS.reduce((sum, arm) => sum + getArmGreenDuration(config, arm), 0) / ALL_ARMS.length;
  return Math.min(120, Math.max(55, Math.round(avgBaseGreen * 4.0)));
}

/**
 * Computes green phase bounds `[minGreen, maxGreen]` in seconds from simulation config.
 * Protects effective green ratio (minGreen >= ~65% baseGreen to avoid wasting 4.5s clearance)
 * while allowing busy arms to extend up to 1.4x baseGreen.
 */
export function getAdaptiveGreenBounds(config: SimConfig, arm?: ArmId): { minGreen: number; maxGreen: number } {
  const baseGreen = arm ? getArmGreenDuration(config, arm) : config.greenDuration;
  const minGreen = Math.max(5, Math.min(baseGreen, Math.min(12, Math.round(baseGreen * 0.48))));
  const maxGreen = Math.max(minGreen, Math.min(180, Math.round(baseGreen * 1.4)));
  return { minGreen, maxGreen };
}

export function getPhaseAdaptiveBounds(phase: SignalPhaseDef): { minGreen: number; maxGreen: number } {
  const baseGreen = Math.max(3, Math.min(180, phase.baseGreen));
  const minGreen =
    phase.minGreen !== undefined
      ? Math.max(3, Math.min(baseGreen, phase.minGreen))
      : Math.max(5, Math.min(baseGreen, Math.min(12, Math.round(baseGreen * 0.48))));
  const maxGreen = Math.max(minGreen, Math.min(180, Math.round(baseGreen * 1.4)));
  return { minGreen, maxGreen };
}

function scoreMetrics(m: ArmMetrics): number {
  return m.queued * 2 + m.approaching + Math.min(m.maxWait, 60) * 0.15;
}

function computeAdaptiveGreenTargetFromMetrics(
  armMetrics: Record<ArmId, ArmMetrics>,
  activeArm: ArmId,
  config: SimConfig
): number {
  const { minGreen, maxGreen } = getAdaptiveGreenBounds(config, activeArm);
  const active = armMetrics[activeArm];
  const activeDemand = active.queued * 2 + active.approaching;

  let totalRedDemand = 0;
  let maxRedDemand = 0;
  for (const arm of ALL_ARMS) {
    if (arm === activeArm) continue;
    const redScore = scoreMetrics(armMetrics[arm]);
    totalRedDemand += redScore;
    if (redScore > maxRedDemand) maxRedDemand = redScore;
  }

  if (activeDemand === 0 && totalRedDemand > 0) {
    return minGreen;
  }

  if (totalRedDemand === 0 && activeDemand > 0) {
    return maxGreen;
  }

  const saturationCap = 6 * Math.max(1, config.lanesPerDirection);
  const saturationRatio = Math.min(1, activeDemand / saturationCap);
  const avgRedDemand = totalRedDemand / (ALL_ARMS.length - 1);
  const effectiveRedDemand = Math.max(avgRedDemand, maxRedDemand * 0.7);
  const pressureRatio = activeDemand / Math.max(1, activeDemand + effectiveRedDemand);
  const effectiveRatio = Math.max(saturationRatio, pressureRatio);
  const rawTarget = minGreen + (maxGreen - minGreen) * effectiveRatio;

  return Math.min(maxGreen, Math.max(minGreen, Math.round(rawTarget)));
}

/**
 * Legacy 4-arm adaptive green target computation (kept exported for full test & API compatibility).
 */
export function computeAdaptiveGreenTarget(
  vehicles: readonly SimVehicle[],
  activeArm: ArmId,
  config: SimConfig
): number {
  return computeAdaptiveGreenTargetFromMetrics(measureAllArms(vehicles, config), activeArm, config);
}

/**
 * Legacy 4-arm extension decision (kept exported for compatibility).
 */
export function shouldExtendGreenPhase(
  vehicles: readonly SimVehicle[],
  activeArm: ArmId,
  phaseElapsed: number,
  config: SimConfig
): boolean {
  const { minGreen, maxGreen } = getAdaptiveGreenBounds(config, activeArm);
  if (phaseElapsed < minGreen) return true;
  if (phaseElapsed >= maxGreen) return false;

  const starvationWait = getStarvationWait(config);
  const armMetrics = measureAllArms(vehicles, config);
  const active = armMetrics[activeArm];
  let hasWaitingRedArm = false;
  let maxRedWait = 0;
  for (const arm of ALL_ARMS) {
    if (arm === activeArm) continue;
    const red = armMetrics[arm];
    if (red.maxWait > maxRedWait) maxRedWait = red.maxWait;
    if (red.queued > 0) {
      hasWaitingRedArm = true;
    }
  }

  if (maxRedWait >= starvationWait) {
    if (active.queued === 0 || (phaseElapsed >= Math.max(minGreen, Math.round(maxGreen * 0.6)) && maxRedWait > active.maxWait + 6)) {
      return false;
    }
  }

  // Fast gap-out only when green arm has truly drained and red arms are waiting
  if (
    hasWaitingRedArm &&
    phaseElapsed >= Math.max(5, minGreen - 2) &&
    active.queued === 0 &&
    active.nearStopLine === 0
  ) {
    return false;
  }

  if (active.queued === 0 && active.approaching === 0 && active.nearStopLine === 0 && hasWaitingRedArm) {
    return false;
  }

  const target = computeAdaptiveGreenTargetFromMetrics(armMetrics, activeArm, config);
  return phaseElapsed < target;
}

/**
 * Legacy 4-arm next-arm selection (kept exported for compatibility).
 */
export function pickNextArmAdaptive(
  vehicles: readonly SimVehicle[],
  currentArmIndex: number,
  armOrder: readonly ArmId[],
  config?: SimConfig
): number {
  const len = armOrder.length;
  if (len === 0) return 0;

  const starvationWait = getStarvationWait(config);
  const approachWindowM = getDynamicApproachWindow(config);
  const fallbackIndex = (currentArmIndex + 1) % len;
  let starvedIndex = -1;
  let maxStarvedWait = -1;
  let bestIndex = fallbackIndex;
  let bestScore = 0;

  for (let offset = 1; offset < len; offset++) {
    const idx = (currentArmIndex + offset) % len;
    const arm = armOrder[idx];
    const metrics = measureArm(vehicles, arm, undefined, approachWindowM);

    if (metrics.maxWait >= starvationWait && metrics.maxWait > maxStarvedWait) {
      maxStarvedWait = metrics.maxWait;
      starvedIndex = idx;
    }

    const score = scoreMetrics(metrics);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = idx;
    }
  }

  if (starvedIndex !== -1) return starvedIndex;
  return bestScore > 0 ? bestIndex : fallbackIndex;
}

// --- Phase-Aware Adaptive Controller (Supports 2/3/4/5-Phase, Protected Right-Turn, & N-Arm Topologies) ---

function measurePhase(
  vehicles: readonly SimVehicle[],
  phase: SignalPhaseDef,
  topology?: CompiledTopology
): ArmMetrics {
  const movementsByArm = new Map<string, Set<MovementKind>>();
  for (const perm of phase.permissions) {
    let set = movementsByArm.get(perm.armId);
    if (!set) {
      set = new Set();
      movementsByArm.set(perm.armId, set);
    }
    for (const m of perm.movements) set.add(m);
  }

  let queued = 0;
  let approaching = 0;
  let nearStopLine = 0;
  let maxWait = 0;

  for (const [armId, moveSet] of movementsByArm.entries()) {
    const approachWindowM = getDynamicApproachWindow(undefined, topology, armId);
    const m = measureArm(vehicles, armId, moveSet, approachWindowM);
    queued += m.queued;
    approaching += m.approaching;
    nearStopLine += m.nearStopLine;
    if (m.maxWait > maxWait) maxWait = m.maxWait;
  }

  return { queued, approaching, nearStopLine, maxWait };
}

function getPhaseStarvationWait(phases: readonly SignalPhaseDef[]): number {
  if (phases.length === 0) return 60;
  const avgGreen = phases.reduce((s, p) => s + p.baseGreen, 0) / phases.length;
  return Math.min(120, Math.max(55, Math.round(avgGreen * 4.0)));
}

export function shouldExtendPhaseAdaptive(
  vehicles: readonly SimVehicle[],
  phases: readonly SignalPhaseDef[],
  activePhaseIndex: number,
  phaseElapsed: number,
  topology: CompiledTopology
): boolean {
  const activePhase = phases[activePhaseIndex];
  if (!activePhase) return false;

  const { minGreen, maxGreen } = getPhaseAdaptiveBounds(activePhase);
  if (phaseElapsed < minGreen) return true;
  if (phaseElapsed >= maxGreen) return false;

  const starvationWait = getPhaseStarvationWait(phases);
  const active = measurePhase(vehicles, activePhase, topology);

  let totalRedDemand = 0;
  let maxRedDemand = 0;
  let maxRedWait = 0;
  let hasWaitingRed = false;

  for (let i = 0; i < phases.length; i++) {
    if (i === activePhaseIndex) continue;
    const m = measurePhase(vehicles, phases[i], topology);
    if (m.maxWait > maxRedWait) maxRedWait = m.maxWait;
    if (m.queued > 0) hasWaitingRed = true;
    const redScore = scoreMetrics(m);
    totalRedDemand += redScore;
    if (redScore > maxRedDemand) maxRedDemand = redScore;
  }

  if (maxRedWait >= starvationWait) {
    if (active.queued === 0 || (phaseElapsed >= Math.max(minGreen, Math.round(maxGreen * 0.6)) && maxRedWait > active.maxWait + 6)) {
      return false;
    }
  }

  if (
    hasWaitingRed &&
    phaseElapsed >= Math.max(5, minGreen - 2) &&
    active.queued === 0 &&
    active.nearStopLine === 0
  ) {
    return false;
  }

  if (active.queued === 0 && active.approaching === 0 && active.nearStopLine === 0 && hasWaitingRed) {
    return false;
  }

  const activeDemand = active.queued * 2 + active.approaching;
  if (activeDemand === 0 && totalRedDemand > 0) return phaseElapsed < minGreen;
  if (totalRedDemand === 0 && activeDemand > 0) return phaseElapsed < maxGreen;

  // Lane-normalized saturation capacity summing unique arms served by activePhase
  const uniqueArmIds = new Set(activePhase.permissions.map((p) => p.armId));
  let totalInLanes = 0;
  for (const armId of uniqueArmIds) {
    totalInLanes += topology.armsById[armId]?.def.inLanes ?? 2;
  }
  const saturationCap = 6 * Math.max(1, totalInLanes);
  const saturationRatio = Math.min(1, activeDemand / saturationCap);
  const otherCount = Math.max(1, phases.length - 1);
  const avgRedDemand = totalRedDemand / otherCount;
  const effectiveRedDemand = Math.max(avgRedDemand, maxRedDemand * 0.7);
  const pressureRatio = activeDemand / Math.max(1, activeDemand + effectiveRedDemand);
  const effectiveRatio = Math.max(saturationRatio, pressureRatio);
  const target = Math.min(maxGreen, Math.max(minGreen, Math.round(minGreen + (maxGreen - minGreen) * effectiveRatio)));

  return phaseElapsed < target;
}

export function pickNextPhaseAdaptive(
  vehicles: readonly SimVehicle[],
  phases: readonly SignalPhaseDef[],
  currentPhaseIndex: number,
  topology?: CompiledTopology
): number {
  const len = phases.length;
  if (len <= 1) return 0;

  const starvationWait = getPhaseStarvationWait(phases);
  const fallbackIndex = (currentPhaseIndex + 1) % len;
  let starvedIndex = -1;
  let maxStarvedWait = -1;
  let bestIndex = fallbackIndex;
  let bestScore = 0;

  for (let offset = 1; offset < len; offset++) {
    const idx = (currentPhaseIndex + offset) % len;
    const metrics = measurePhase(vehicles, phases[idx], topology);
    if (metrics.maxWait >= starvationWait && metrics.maxWait > maxStarvedWait) {
      maxStarvedWait = metrics.maxWait;
      starvedIndex = idx;
    }
    const score = scoreMetrics(metrics);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = idx;
    }
  }

  if (starvedIndex !== -1) return starvedIndex;
  return bestScore > 0 ? bestIndex : fallbackIndex;
}

export interface EmergencyArmInfo {
  armId: string;
  vehicleId: number;
  kind: 'ambulance' | 'fire';
  etaSec: number;
}

/**
 * Finds the closest approaching emergency vehicle (ambulance / fire truck)
 * not yet exited so traffic signals can trigger safe yellow+all-red preemption.
 */
export function findEmergencyArm(vehicles: readonly SimVehicle[]): EmergencyArmInfo | null {
  let best: EmergencyArmInfo | null = null;
  let bestEta = Infinity;

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (!v.isEmergency || v.hasExitedIntersection || v.isSlipLane || v.isUTurn) continue;
    if (v.inIncidentId !== undefined) continue;
    if (v.distanceAlongPath >= v.exitLineDist) continue;
    const distToStop = Math.max(0, v.stopLineDist - (v.distanceAlongPath + v.length * 0.5));
    if (distToStop > 85) continue;
    const estSpeed = Math.max(v.speed, v.maxSpeed * 0.55, 6.0);
    const etaSec = distToStop / estSpeed;
    if (etaSec < bestEta) {
      bestEta = etaSec;
      best = {
        armId: v.originArm,
        vehicleId: v.id,
        kind: v.emergencyKind ?? 'ambulance',
        etaSec: +etaSec.toFixed(1),
      };
    }
  }

  return best;
}
