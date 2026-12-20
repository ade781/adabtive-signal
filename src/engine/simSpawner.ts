import { effClearanceWidth, getGlobalLat, SimVehicle } from './behaviors';
import { computeDisciplineParams } from './conflictResolver';
import { VEHICLE_SPECS } from './constants';
import { getDriverTraits, resolveSpawnDriverIdentity } from './driverIntelligence';
import { EnvironmentState } from './environmentDynamics';
import { getLaneWidth, sampleWithLateralOffset } from './geometry';
import { MapBehavioralContext } from './mapContextAI';
import { makeVehiclePathWrapper, toLegacyArmId } from './simHelpers';
import { WHEELBASE_BY_CLASS } from './steeringAI';
import { CompiledMovementPath, CompiledTopology, MovementKind } from './topologyTypes';
import { DriverArchetype, SimConfig, VehicleClass } from './types';

export interface SpawnContext {
  config: SimConfig;
  compiledTopology: CompiledTopology;
  envState: EnvironmentState;
  mapContext: MapBehavioralContext;
  vehicles: SimVehicle[];
  rng: () => number;
  armSpawnCursor: number;
  nextId: () => number;
}

export function getEffectiveArmWeight(ctx: SpawnContext, armId: string): number {
  const base = ctx.config.customTopology
    ? (ctx.compiledTopology.armsById[armId]?.def.demandWeight ?? 1)
    : (ctx.config.armWeights?.[toLegacyArmId(armId)] ?? 1);
  if (base <= 0) return 0;
  const tidal = ctx.envState.tidalShift;
  if (Math.abs(tidal) < 1e-3) return base;
  const armGeom = ctx.compiledTopology.armsById[armId];
  const dirSign = armGeom ? Math.sin(armGeom.angleRad - Math.PI / 4) : 0;
  return Math.max(0.1, base * (1 - tidal * dirSign));
}

export function pickWeightedArmOrder(ctx: SpawnContext): string[] {
  const order = ctx.compiledTopology.armOrder;
  const candidates: string[] = [];
  for (let i = 0; i < order.length; i++) {
    const armId = order[(ctx.armSpawnCursor + i) % order.length];
    if (getEffectiveArmWeight(ctx, armId) > 0) candidates.push(armId);
  }
  if (candidates.length <= 1) return candidates;
  const totalW = candidates.reduce((acc, armId) => acc + getEffectiveArmWeight(ctx, armId), 0);
  let roll = ctx.rng() * totalW;
  let firstIdx = 0;
  for (let i = 0; i < candidates.length; i++) {
    roll -= getEffectiveArmWeight(ctx, candidates[i]);
    if (roll <= 0) {
      firstIdx = i;
      break;
    }
  }
  return [...candidates.slice(firstIdx), ...candidates.slice(0, firstIdx)];
}

export function pickMovementForArm(ctx: SpawnContext, armId: string): MovementKind {
  const armGeom = ctx.compiledTopology.armsById[armId];
  if (!armGeom) return 'straight';

  const avail: { kind: MovementKind; weight: number }[] = [];
  if (armGeom.destByMovement.left && ctx.config.turnLeftPct > 0) {
    avail.push({ kind: 'left', weight: ctx.config.turnLeftPct });
  }
  if (armGeom.destByMovement.straight && ctx.config.turnStraightPct > 0) {
    avail.push({ kind: 'straight', weight: ctx.config.turnStraightPct });
  }
  if (armGeom.destByMovement.right && ctx.config.turnRightPct > 0) {
    avail.push({ kind: 'right', weight: ctx.config.turnRightPct });
  }
  const uPct = ctx.config.uTurnPct ?? (armGeom.def.uTurnBay?.enabled ? 4 : 0);
  if (armGeom.destByMovement.uturn && uPct > 0) {
    avail.push({ kind: 'uturn', weight: uPct });
  }

  if (avail.length === 0) {
    const anyKey = Object.keys(armGeom.destByMovement)[0] as MovementKind | undefined;
    return anyKey ?? 'straight';
  }
  const sum = avail.reduce((s, a) => s + a.weight, 0);
  let roll = ctx.rng() * sum;
  for (const a of avail) {
    roll -= a.weight;
    if (roll <= 0) return a.kind;
  }
  return avail[avail.length - 1].kind;
}

export function pickLaneForTurn(
  ctx: SpawnContext,
  armId: string,
  turn: MovementKind,
  vClass?: VehicleClass,
  archetype?: string
): number {
  const armGeom = ctx.compiledTopology.armsById[armId];
  const L = Math.max(1, armGeom?.def.inLanes ?? ctx.config.lanesPerDirection);
  if (L === 1) return 0;
  if (turn === 'left') return L - 1;
  if (turn === 'right' || turn === 'uturn') return 0;

  const laneScores = new Array<number>(L).fill(0);
  for (const v of ctx.vehicles) {
    if (v.originArm !== armId || v.isSlipLane || v.distanceAlongPath >= v.stopLineDist) continue;
    if (v.laneIndex < 0 || v.laneIndex >= L) continue;
    let cost = v.vClass === 'heavy' ? 2.8 : v.vClass === 'car' ? 1.2 : 0.45;
    if (v.turn === 'right' || v.turn === 'uturn') cost += 1.6;
    if (v.speed < 1.5) cost += 1.4;
    else if (v.speed < 4.5) cost += 0.5;
    if (v.vClass === 'heavy' && v.speed < 5.5) cost += 2.2;
    if (v.distanceAlongPath < 18.0) cost += 1.5;
    laneScores[v.laneIndex] += cost;
  }

  const spawnTraits = vClass
    ? getDriverTraits({
        vClass,
        archetype: archetype as DriverArchetype | undefined,
        profile:
          archetype === 'defensive' || archetype === 'transit'
            ? 'cautious'
            : archetype === 'hurried' || archetype === 'courier'
              ? 'aggressive'
              : 'normal',
      })
    : undefined;
  const curbAff = spawnTraits?.curbLaneAffinity ?? 1.0;
  const isBusBayArm = archetype === 'transit' && ctx.mapContext.busBayArms.includes(armId);

  let bestLane = 0;
  let bestScore = Infinity;
  const startOffset = Math.floor(ctx.rng() * L);
  for (let i = 0; i < L; i++) {
    const lane = (startOffset + i) % L;
    const heavyCruiseBias =
      vClass === 'heavy' && lane === L - 1
        ? -0.55 * curbAff - (isBusBayArm ? 0.5 : 0)
        : vClass === 'heavy' && lane === 0
          ? 0.35
          : 0;
    const archetypeBias =
      lane === L - 1 && curbAff > 1.05
        ? -0.55 * (curbAff - 0.8)
        : lane === 0 && curbAff < 0.85
          ? -0.45 * (1.2 - curbAff)
          : 0;
    const score = laneScores[lane] + heavyCruiseBias + archetypeBias + ctx.rng() * 0.2;
    if (score < bestScore) {
      bestScore = score;
      bestLane = lane;
    }
  }
  return bestLane;
}

export function spawnEmergencyVehicleInSim(
  ctx: SpawnContext,
  armId?: string,
  kind?: 'ambulance' | 'fire'
): boolean {
  const order = ctx.compiledTopology.armOrder;
  if (order.length === 0) return false;
  const emKind: 'ambulance' | 'fire' = kind ?? (ctx.rng() < 0.7 ? 'ambulance' : 'fire');
  const vClass: VehicleClass = emKind === 'fire' ? 'heavy' : 'car';
  const spec = VEHICLE_SPECS[vClass];

  const candidates = armId && ctx.compiledTopology.armsById[armId]
    ? [armId]
    : pickWeightedArmOrder(ctx);

  for (const candidateArm of candidates) {
    const armGeom = ctx.compiledTopology.armsById[candidateArm];
    if (!armGeom) continue;
    const turn: MovementKind = armGeom.destByMovement.straight
      ? 'straight'
      : ((Object.keys(armGeom.destByMovement)[0] as MovementKind | undefined) ?? 'straight');
    const laneIndex = 0;
    const compiledPath = ctx.compiledTopology.pathLookup[candidateArm]?.[turn]?.[laneIndex];
    if (!compiledPath) continue;

    const lw = armGeom.def.inLaneWidths[laneIndex] ?? getLaneWidth(ctx.config);
    const myGlobalLat = getGlobalLat(laneIndex, 0, lw, armGeom.inLaneCenters);
    const length = emKind === 'fire' ? 7.4 : 5.4;
    const width = emKind === 'fire' ? 2.4 : 2.1;
    const minClearance = length + spec.minGap + 2.5;

    let blocked = false;
    for (let i = 0; i < ctx.vehicles.length; i++) {
      const other = ctx.vehicles[i];
      if (other.originArm !== candidateArm) continue;
      const otherLat = getGlobalLat(other.laneIndex, other.lateralOffset, lw, armGeom.inLaneCenters);
      if (Math.abs(myGlobalLat - otherLat) < (width + effClearanceWidth(other)) * 0.5 + 0.25) {
        if (other.distanceAlongPath < other.length * 0.5 + minClearance) {
          blocked = true;
          break;
        }
      }
    }
    if (blocked) continue;

    const maxSpeed = emKind === 'fire' ? 15.0 : 16.5;
    const maxAccel = emKind === 'fire' ? 2.8 : 3.6;
    const pathWrapper = makeVehiclePathWrapper(compiledPath);
    const initialSpeed = maxSpeed * 0.55;
    const startPt = sampleWithLateralOffset(pathWrapper, 0, 0, 0, initialSpeed, WHEELBASE_BY_CLASS[vClass], vClass);

    ctx.vehicles.push({
      id: ctx.nextId(),
      vClass,
      spriteKey: emKind === 'fire' ? '/assets/vehicles/truck-heavy.svg' : '/assets/vehicles/car-van-delivery.svg',
      originArm: candidateArm,
      destArm: compiledPath.destArmId,
      turn,
      laneIndex,
      destLaneIndex: compiledPath.destLane,
      lateralOffset: 0,
      targetLateralOffset: 0,
      lateralVelocity: 0,
      steerAngle: 0,
      wheelAngle: 0,
      leanAngle: 0,
      speedFactor: 1.0,
      accelFactor: 1.0,
      profile: 'aggressive',
      archetype: emKind === 'fire' ? 'logistics' : 'courier',
      tailgatePressure: 0,
      reactionTimer: 0,
      prevAccel: 0,
      boxWaitTime: 0,
      stuckTimer: 0,
      reverseTimer: 0,
      reverseCooldown: 0,
      frustration: 0,
      isReversing: false,
      crossingMarking: false,
      markedCrossCounted: false,
      svoAngle: 0.1,
      isConnected: true,
      turnSignalActive: null,
      signalLeadTimer: 0,
      pendingLaneChangeDir: null,
      wideSwingState: 'none',
      occlusionPeekActive: false,
      cautionTimer: 0,
      redWaitTime: 0,
      flankingHazard: 0,
      yieldTargetId: undefined,
      leaderId: undefined,
      handshakePartnerId: undefined,
      rhkAnticipating: false,
      intentTag: 'cruise',
      hardBrakeCounted: false,
      yieldCounted: false,
      yellowBoxCounted: false,
      tailgateYieldCounted: false,
      handshakeCounted: false,
      willRunRed: true,
      yellowCommitted: true,
      respectsYellowBox: false,
      stopCreepMeters: 0,
      laneChangeCooldown: 1.5,
      overtakeState: 'none',
      isSlipLane: false,
      isUTurn: compiledPath.isUTurn,
      laneChangeDir: null,
      isEmergency: true,
      emergencyKind: emKind,
      lockReason: emKind === 'fire' ? 'Pemadam Darurat' : 'Ambulans Darurat',
      ...spec,
      length,
      width,
      maxSpeed,
      maxAccel,
      comfortDecel: 3.4,
      minGap: 2.0,
      timeHeadway: 0.9,
      speed: initialSpeed,
      distanceAlongPath: 0,
      totalPathLength: compiledPath.totalPathLength,
      stopLineDist: compiledPath.stopLineDist,
      exitLineDist: compiledPath.exitLineDist,
      x: startPt.x,
      y: startPt.y,
      heading: startPt.heading,
      prevX: startPt.x,
      prevY: startPt.y,
      prevHeading: startPt.heading,
      hasExitedIntersection: false,
      waitingTime: 0,
      path: pathWrapper,
      compiledPath,
      pathKey: compiledPath.key,
    });
    return true;
  }
  return false;
}

export function trySpawnOneInSim(ctx: SpawnContext, vClass: VehicleClass): boolean {
  const spec = VEHICLE_SPECS[vClass];
  const discipline = computeDisciplineParams(ctx.config.driverDiscipline);
  const armCandidates = pickWeightedArmOrder(ctx);
  const myEffW = vClass === 'motor' ? 0.72 : spec.width;
  const minClearance =
    ctx.config.motorSwarmMode && vClass === 'motor'
      ? spec.length + spec.minGap + 1.8
      : spec.length + spec.minGap + 4.5;

  const { profile, archetype, spriteKey } = resolveSpawnDriverIdentity(
    vClass,
    ctx.config,
    ctx.envState,
    ctx.rng
  );

  for (const armId of armCandidates) {
    const armGeom = ctx.compiledTopology.armsById[armId];
    if (!armGeom) continue;

    const turn = pickMovementForArm(ctx, armId);
    const useSlipLane = turn === 'left' && Boolean(ctx.compiledTopology.slipPathsByArm[armId]);
    const laneIndex = useSlipLane
      ? armGeom.def.inLanes - 1
      : pickLaneForTurn(ctx, armId, turn, vClass, archetype);
    const compiledPath: CompiledMovementPath | undefined = useSlipLane
      ? ctx.compiledTopology.slipPathsByArm[armId]
      : ctx.compiledTopology.pathLookup[armId]?.[turn]?.[laneIndex];
    if (!compiledPath) continue;

    const lw = armGeom.def.inLaneWidths[laneIndex] ?? getLaneWidth(ctx.config);
    let lateralOffset = 0;
    if (vClass === 'motor' && !useSlipLane) {
      if (lw >= 3.1) {
        if (turn === 'left') lateralOffset = ctx.rng() < 0.9 ? lw * 0.24 : lw * 0.1;
        else if (turn === 'right' || turn === 'uturn') lateralOffset = ctx.rng() < 0.9 ? -lw * 0.24 : -lw * 0.1;
        else if (ctx.config.motorSwarmMode) {
          const cols = [-0.34 * lw, -0.11 * lw, 0.11 * lw, 0.34 * lw];
          lateralOffset = cols[Math.floor(ctx.rng() * cols.length)];
        } else {
          lateralOffset = ctx.rng() < 0.5 ? -lw * 0.27 : lw * 0.27;
        }
      } else if (ctx.config.motorSwarmMode && lw >= 2.8) {
        if (turn === 'left') lateralOffset = 0.52;
        else if (turn === 'right' || turn === 'uturn') lateralOffset = -0.52;
        else lateralOffset = ctx.rng() < 0.5 ? -0.52 : 0.52;
      }
    } else if (vClass === 'car') {
      lateralOffset = (ctx.rng() - 0.5) * 0.16;
    }

    const myGlobalLat = getGlobalLat(laneIndex, lateralOffset, lw, armGeom.inLaneCenters);
    let nearestAheadSpeed = Infinity;
    let blocked = false;

    for (const other of ctx.vehicles) {
      if (other.originArm !== armId) continue;
      const otherLat = getGlobalLat(other.laneIndex, other.lateralOffset, lw, armGeom.inLaneCenters);
      const otherTargetLat = getGlobalLat(other.laneIndex, other.targetLateralOffset, lw, armGeom.inLaneCenters);
      if (Math.min(Math.abs(myGlobalLat - otherLat), Math.abs(myGlobalLat - otherTargetLat)) < (myEffW + effClearanceWidth(other)) * 0.5 + 0.25) {
        if (other.distanceAlongPath < other.length * 0.5 + minClearance) {
          blocked = true;
          break;
        }
        if (other.distanceAlongPath < 25) nearestAheadSpeed = Math.min(nearestAheadSpeed, other.speed);
      }
    }
    if (blocked) continue;

    const idxInOrder = ctx.compiledTopology.armOrder.indexOf(armId);
    ctx.armSpawnCursor = (Math.max(0, idxInOrder) + 1) % ctx.compiledTopology.armOrder.length;
    const traits = getDriverTraits({ profile, archetype, vClass });
    const speedFactor = traits.speedMult * (0.95 + ctx.rng() * 0.1);
    const accelFactor = traits.accelMult * (0.95 + ctx.rng() * 0.1);
    const weatherSpeed = ctx.envState.weather.speedMult[vClass];
    const initialSpeed = Math.min(spec.maxSpeed * speedFactor * weatherSpeed * 0.65, nearestAheadSpeed + 1.5);
    const pathWrapper = makeVehiclePathWrapper(compiledPath);
    const startPt = sampleWithLateralOffset(pathWrapper, 0, lateralOffset, 0, initialSpeed, WHEELBASE_BY_CLASS[vClass], vClass);

    const classRedCap = vClass === 'motor' ? 0.92 : vClass === 'car' ? 0.75 : 0.25;
    const baseRunRedProb = Math.min(classRedCap, traits.riskTolerance * classRedCap * 1.1);

    const zoneDiscBoost = ctx.mapContext.cautionArms.includes(armId) ? ctx.mapContext.zoneDisciplineBoost : 0;
    const effYellowBoxCompliance = Math.max(
      0.05,
      Math.min(0.99, (discipline.yellowBoxCompliance + zoneDiscBoost) * traits.yellowBoxComplianceMult)
    );
    const respectsYellowBox = ctx.rng() < effYellowBoxCompliance;
    const stopCreepMeters =
      discipline.discipline < 0.65 &&
      discipline.stopLineCreepProb > 0 &&
      ctx.rng() < Math.min(0.95, discipline.stopLineCreepProb * (0.65 + 0.35 * traits.stopCreepBias))
        ? discipline.stopLineCreepMeters * traits.stopCreepBias * (0.5 + 0.5 * ctx.rng())
        : 0;

    const svoDeg =
      archetype === 'defensive'
        ? 26 + ctx.rng() * 19
        : archetype === 'transit'
          ? 24 + ctx.rng() * 18
          : archetype === 'logistics'
            ? 18 + ctx.rng() * 18
            : archetype === 'commuter'
              ? 12 + ctx.rng() * 20
              : archetype === 'courier'
                ? 6 + ctx.rng() * 14
                : ctx.rng() * 14;
    const svoAngle = (svoDeg * Math.PI) / 180;
    const isConnected = ctx.rng() < (ctx.config.connectedVehicleRatio ?? 0);
    const loadFactor =
      vClass === 'heavy'
        ? 0.85 + ctx.rng() * 0.6 // 0.85 (kosong) .. 1.45 (truk tua/muatan berat)
        : 1.0;
    const discImp = Math.max(0.25, 1.35 - discipline.discipline);
    const blinkerRoll = ctx.rng();
    const wrongProb = 0.025 * discImp;
    const stickyProb = 0.045;
    const blinkerBehavior: 'normal' | 'late' | 'forget' | 'wrong' | 'sticky' =
      blinkerRoll < wrongProb
        ? 'wrong'
        : blinkerRoll < wrongProb + traits.forgetBlinkerProb * discImp
          ? 'forget'
          : blinkerRoll < wrongProb + (traits.forgetBlinkerProb + traits.lateBlinkerProb) * discImp
            ? 'late'
            : blinkerRoll < wrongProb + (traits.forgetBlinkerProb + traits.lateBlinkerProb) * discImp + stickyProb
              ? 'sticky'
              : 'normal';

    // Local micro-classes (strictly no angkot)
    const microRoll = ctx.rng();
    const microClass: 'standard' | 'ojol' | 'slow_utility' | 'taxi' =
      vClass === 'motor'
        ? microRoll < 0.22
          ? 'ojol'
          : 'standard'
        : vClass === 'car'
          ? microRoll < 0.08
            ? 'slow_utility'
            : microRoll < 0.20
              ? 'taxi'
              : 'standard'
          : 'standard';
    const effSpeedFactor =
      microClass === 'slow_utility'
        ? Math.min(speedFactor, 0.44 + ctx.rng() * 0.14) // ~4.2–5.8 m/s slow pickup/gerobak feel
        : microClass === 'ojol'
          ? speedFactor * 1.04
          : speedFactor;
    // Free-arc apex bias (+ = wider toward left/curb, - = tighter toward inside)
    const rawApex = (ctx.rng() - 0.5) * (vClass === 'motor' ? 0.9 : vClass === 'car' ? 0.6 : 0.4);
    const turnApexBias = turn === 'left' ? Math.max(-0.18, Math.min(0.45, rawApex + 0.12)) : rawApex;

    ctx.vehicles.push({
      id: ctx.nextId(),
      vClass,
      spriteKey,
      originArm: armId,
      destArm: compiledPath.destArmId,
      turn,
      laneIndex,
      destLaneIndex: compiledPath.destLane,
      lateralOffset,
      targetLateralOffset: lateralOffset,
      lateralVelocity: 0,
      steerAngle: 0,
      speedFactor: effSpeedFactor,
      accelFactor: microClass === 'slow_utility' ? accelFactor * 0.72 : accelFactor,
      profile,
      archetype,
      tailgatePressure: 0,
      reactionTimer: 0,
      prevAccel: 0,
      boxWaitTime: 0,
      stuckTimer: 0,
      reverseTimer: 0,
      reverseCooldown: 0,
      frustration: 0,
      isReversing: false,
      crossingMarking: false,
      markedCrossCounted: false,
      svoAngle,
      isConnected,
      turnSignalActive: null,
      signalLeadTimer: 0,
      pendingLaneChangeDir: null,
      wideSwingState: 'none',
      occlusionPeekActive: false,
      cautionTimer: 0,
      redWaitTime: 0,
      flankingHazard: 0,
      yieldTargetId: undefined,
      leaderId: undefined,
      handshakePartnerId: undefined,
      rhkAnticipating: false,
      intentTag: 'cruise',
      hardBrakeCounted: false,
      yieldCounted: false,
      yellowBoxCounted: false,
      tailgateYieldCounted: false,
      handshakeCounted: false,
      willRunRed: ctx.rng() < Math.min(0.95, baseRunRedProb * discipline.redLightRunMult),
      yellowCommitted: false,
      respectsYellowBox,
      stopCreepMeters,
      laneChangeCooldown: 0.6,
      overtakeState: 'none',
      isSlipLane: useSlipLane,
      isUTurn: compiledPath.isUTurn,
      laneChangeDir: null,
      ...spec,
      speed: initialSpeed,
      distanceAlongPath: 0,
      totalPathLength: compiledPath.totalPathLength,
      stopLineDist: compiledPath.stopLineDist,
      exitLineDist: compiledPath.exitLineDist,
      x: startPt.x,
      y: startPt.y,
      heading: startPt.heading,
      prevX: startPt.x,
      prevY: startPt.y,
      prevHeading: startPt.heading,
      wheelAngle: 0,
      leanAngle: 0,
      loadFactor,
      clutchProgress: 1.0,
      wobblePhase: ctx.rng() * Math.PI * 2,
      yawLagVel: 0,
      stagingAngle: 0,
      hornCooldown: 0,
      flashActiveTimer: 0,
      blinkerBehavior,
      hesitationTimer: 0,
      inchingActive: false,
      earlyStartActive: false,
      straddleOffset: 0,
      hazardAvoidOffset: 0,
      microClass,
      turnApexBias,
      avoidSpringOffset: 0,
      avoidSpringVel: 0,
      startleTimer: 0,
      startlePhase: 0,
      startleCooldown: 0,
      swarmLeaderId: undefined,
      shoulderSneakActive: false,
      cutInChecked: false,
      stickyBlinkerTimer: 0,
      wrongBlinkerDone: false,
      hazardActive: false,
      dropOffState: 'none',
      dropOffTimer: 0,
      dropOffDone: false,
      hornChainTimer: 0,
      ojolPauseTimer: 0,
      ojolPauseDone: false,
      brakePumpPhase: ctx.rng() * Math.PI * 2,
      lockReason: 'Melaju Bebas',
      hasExitedIntersection: false,
      waitingTime: 0,
      path: pathWrapper,
      compiledPath,
      pathKey: compiledPath.key,
    });
    return true;
  }
  return false;
}
