import { DEFAULT_CONFIG } from './constants';
import { normalizeDriverProfileMix } from './driverIntelligence';
import { DEFAULT_ENVIRONMENT } from './environmentDynamics';
import { SimVehicle } from './behaviors';
import { CompiledMovementPath } from './topologyTypes';
import { ArmId, SimConfig } from './types';

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normalizeConfig(raw: SimConfig): SimConfig {
  const lanes = Math.max(1, Math.min(4, Math.round(raw.lanesPerDirection)));
  const lw = Math.max(2.8, Math.min(4.2, +(raw.laneWidth ?? raw.roadWidthPerDirection / lanes).toFixed(2)));
  const roadLength = Math.max(40, Math.min(200, Number.isFinite(raw.roadLength) ? raw.roadLength : DEFAULT_CONFIG.roadLength));
  const motorRate = Math.max(0, Number.isFinite(raw.motorRate) ? raw.motorRate : 0);
  const carRate = Math.max(0, Number.isFinite(raw.carRate) ? raw.carRate : 0);
  const heavyRate = Math.max(0, Number.isFinite(raw.heavyRate) ? raw.heavyRate : 0);
  const turnLeftPct = Math.max(0, Number.isFinite(raw.turnLeftPct) ? raw.turnLeftPct : 0);
  const turnStraightPct = Math.max(0, Number.isFinite(raw.turnStraightPct) ? raw.turnStraightPct : 0);
  const turnRightPct = Math.max(0, Number.isFinite(raw.turnRightPct) ? raw.turnRightPct : 0);
  const uTurnPct = Math.max(0, Math.min(30, Number.isFinite(raw.uTurnPct) ? raw.uTurnPct! : 0));
  const greenDuration = Math.max(3, Math.min(180, Number.isFinite(raw.greenDuration) ? raw.greenDuration : DEFAULT_CONFIG.greenDuration));
  const yellowDuration = Math.max(1, Number.isFinite(raw.yellowDuration) ? raw.yellowDuration : DEFAULT_CONFIG.yellowDuration);
  const allRedDuration = Math.max(0, Number.isFinite(raw.allRedDuration) ? raw.allRedDuration : DEFAULT_CONFIG.allRedDuration);
  const armGreenDurations: Record<ArmId, number> | undefined = raw.armGreenDurations
    ? {
      north: Math.max(3, Math.min(180, Number.isFinite(raw.armGreenDurations.north) ? raw.armGreenDurations.north : greenDuration)),
      east: Math.max(3, Math.min(180, Number.isFinite(raw.armGreenDurations.east) ? raw.armGreenDurations.east : greenDuration)),
      south: Math.max(3, Math.min(180, Number.isFinite(raw.armGreenDurations.south) ? raw.armGreenDurations.south : greenDuration)),
      west: Math.max(3, Math.min(180, Number.isFinite(raw.armGreenDurations.west) ? raw.armGreenDurations.west : greenDuration)),
    }
    : undefined;
  const rawWeights = raw.armWeights ?? DEFAULT_CONFIG.armWeights!;
  const armWeights: Record<ArmId, number> = {
    north: Math.max(0, Number.isFinite(rawWeights.north) ? rawWeights.north : 1),
    east: Math.max(0, Number.isFinite(rawWeights.east) ? rawWeights.east : 1),
    south: Math.max(0, Number.isFinite(rawWeights.south) ? rawWeights.south : 1),
    west: Math.max(0, Number.isFinite(rawWeights.west) ? rawWeights.west : 1),
  };
  return {
    ...raw,
    lanesPerDirection: lanes,
    laneWidth: lw,
    roadWidthPerDirection: +(lanes * lw).toFixed(2),
    roadLength,
    motorRate,
    carRate,
    heavyRate,
    turnLeftPct,
    turnStraightPct,
    turnRightPct,
    uTurnPct,
    greenDuration,
    armGreenDurations,
    yellowDuration,
    allRedDuration,
    armWeights,
    signalPhasePreset: raw.signalPhasePreset ?? '4-phase-split',
    leftTurnOnRed: Boolean(raw.leftTurnOnRed ?? DEFAULT_CONFIG.leftTurnOnRed),
    motorSwarmMode: Boolean(raw.motorSwarmMode ?? DEFAULT_CONFIG.motorSwarmMode),
    motorBoxEnabled: Boolean(raw.motorBoxEnabled ?? DEFAULT_CONFIG.motorBoxEnabled),
    hasMedian: Boolean(raw.hasMedian ?? DEFAULT_CONFIG.hasMedian),
    yellowBoxEnabled: Boolean(raw.yellowBoxEnabled ?? DEFAULT_CONFIG.yellowBoxEnabled),
    driverDiscipline: Math.max(0, Math.min(1, Number.isFinite(raw.driverDiscipline) ? raw.driverDiscipline! : 0.72)),
    driverProfileMix: raw.driverProfileMix
      ? normalizeDriverProfileMix(raw.driverProfileMix)
      : { ...DEFAULT_CONFIG.driverProfileMix! },
    smartOvertaking: raw.smartOvertaking !== false,
    oncomingOvertaking: raw.oncomingOvertaking !== false,
    connectedVehicleRatio: Math.max(0, Math.min(1, Number.isFinite(raw.connectedVehicleRatio) ? raw.connectedVehicleRatio! : 0)),
    environment: raw.environment ? { ...DEFAULT_ENVIRONMENT, ...raw.environment } : { ...DEFAULT_ENVIRONMENT },
    pedestriansEnabled: raw.pedestriansEnabled !== false,
    sideFrictionEnabled: raw.sideFrictionEnabled !== false,
    emergencyEnabled: raw.emergencyEnabled !== false,
    incidentsEnabled: raw.incidentsEnabled !== false,
    articulationEnabled: raw.articulationEnabled !== false,
    fixedTimestepHz: Math.max(
      20,
      Math.min(120, Number.isFinite(raw.fixedTimestepHz) ? Math.round(raw.fixedTimestepHz!) : 60)
    ),
    physicsMode: raw.physicsMode === 'legacy-rail' ? 'legacy-rail' : '2d-bicycle',
    directorEnabled: Boolean(raw.directorEnabled ?? false),
    cameraShakeEnabled: raw.cameraShakeEnabled !== false,
  };
}

export function toLegacyArmId(armId: string): ArmId {
  if (armId === 'north' || armId === 'east' || armId === 'south' || armId === 'west') {
    return armId;
  }
  return 'north';
}

export function makeVehiclePathWrapper(compiled: CompiledMovementPath): SimVehicle['path'] {
  return {
    turn: compiled.movement === 'uturn' ? 'right' : compiled.movement,
    stopLineDist: compiled.stopLineDist,
    exitLineDist: compiled.exitLineDist,
    totalPathLength: compiled.totalPathLength,
    sample: (d: number) => compiled.sample(d),
  };
}
