import { sampleDetectorLoops } from './adaptiveController';
import { SimVehicle } from './behaviors';
import { ARM_ORDER, QUEUE_SPEED_THRESHOLD } from './constants';
import { ARCHETYPE_ORDER, getDriverTraits } from './driverIntelligence';
import { EnvironmentState } from './environmentDynamics';
import { EventDirector } from './eventDirector';
import { computeGameplayMetrics, ScenarioChallenge } from './gameplayMetrics';
import { IncidentSystem } from './incidentSystem';
import { SpatialFrictionGrid } from './mapContextAI';
import { PedestrianSystem } from './pedestrianSystem';
import { getEffectiveBlinkerDir } from './perceptionAI';
import { SideFrictionSystem } from './sideFrictionSystem';
import { toLegacyArmId } from './simHelpers';
import { CompiledTopology, SignalPhaseDef } from './topologyTypes';
import {
  ArchetypeStat,
  ArmId,
  CycleRecord,
  DriverArchetype,
  EmergencyPreemptionState,
  PakOgahState,
  PhaseRecord,
  RoadMicroHazard,
  SignalColor,
  SignalControlMode,
  SimConfig,
  SimSnapshot,
} from './types';

export interface ArchetypeStatAccumulator {
  exited: number;
  totalWait: number;
  overtakes: number;
  markingCrosses: number;
  hardBrakes: number;
  yieldsGiven: number;
  yellowBoxHolds: number;
  tailgateYields: number;
  handshakes: number;
  frustrationSum: number;
  frustrationSamples: number;
  speedSum: number;
  speedSamples: number;
}

export interface SnapshotContext {
  config: SimConfig;
  compiledTopology: CompiledTopology;
  phases: SignalPhaseDef[];
  activePhaseIndex: number;
  activeColor: SignalColor;
  phaseRemaining: number;
  phaseElapsed: number;
  cycleNumber: number;
  signalMode: SignalControlMode;
  holdArmId: string | null;
  vehicles: SimVehicle[];
  simTime: number;
  currentPhaseExited: { motor: number; car: number; heavy: number; total: number };
  currentCycleExited: { motor: number; car: number; heavy: number; total: number };
  totalExitedAllTime: number;
  totalExitedWaitTime: number;
  exitedWaitCount: number;
  maxWaitTimeObserved: number;
  rollingExits: { t: number; wait: number }[];
  carOvertakeCount: number;
  oncomingOvertakeCount: number;
  yieldConflictCount: number;
  yellowBoxHoldCount: number;
  reverseRecoveryCount: number;
  deadlockResolvedCount?: number;
  markingCrossCount: number;
  emergencyServedCount: number;
  emergencyPreemption: EmergencyPreemptionState;
  stopGoEvents: number;
  activeChallenge: ScenarioChallenge | null;
  challengeElapsed: number;
  interventionCooldownSec: number;
  playerVehicleId: number | null;
  physicsAlpha: number;
  archetypeStats: Record<DriverArchetype, ArchetypeStatAccumulator>;
  envState: EnvironmentState;
  frictionGrid: SpatialFrictionGrid;
  pedestrians: PedestrianSystem;
  sideFriction: SideFrictionSystem;
  microHazards: RoadMicroHazard[];
  incidents: IncidentSystem;
  eventDirector: EventDirector;
  pakOgah?: PakOgahState | null;
  phaseHistory: PhaseRecord[];
  cycleHistory: CycleRecord[];
  getArmDisplayColor: (armId: string) => SignalColor;
  getArmRightArrowColor: (armId: string) => SignalColor | undefined;
}

export function buildSimSnapshot(ctx: SnapshotContext): SimSnapshot {
  const queueByArm: Record<ArmId, number> = { north: 0, east: 0, south: 0, west: 0 };
  const queueByArmId: Record<string, number> = {};
  for (const id of ctx.compiledTopology.armOrder) queueByArmId[id] = 0;

  const activeByArch: Record<DriverArchetype, number> = {
    defensive: 0,
    commuter: 0,
    hurried: 0,
    courier: 0,
    transit: 0,
    logistics: 0,
  };
  let activeQueueCount = 0;
  let boxStuckCount = 0;
  for (const v of ctx.vehicles) {
    activeByArch[getDriverTraits(v).archetype] += 1;
    if (v.distanceAlongPath < v.stopLineDist && v.speed < QUEUE_SPEED_THRESHOLD) {
      queueByArmId[v.originArm] = (queueByArmId[v.originArm] ?? 0) + 1;
      if (v.originArm === 'north' || v.originArm === 'east' || v.originArm === 'south' || v.originArm === 'west') {
        queueByArm[v.originArm] += 1;
      }
      activeQueueCount += 1;
    }
    if (
      !v.isSlipLane &&
      !v.isUTurn &&
      v.distanceAlongPath + v.length * 0.5 > v.stopLineDist + 0.05 &&
      !v.hasExitedIntersection &&
      (v.boxWaitTime ?? 0) >= 2.0
    ) {
      boxStuckCount += 1;
    }
  }

  const activePhase = ctx.phases[ctx.activePhaseIndex];
  const primaryArmId = activePhase?.permissions[0]?.armId ?? ARM_ORDER[ctx.activePhaseIndex % 4];
  const activeArm = toLegacyArmId(primaryArmId);

  const armColors: Record<string, SignalColor> = {};
  const armRightArrowColors: Record<string, SignalColor | undefined> = {};
  for (const armId of ctx.compiledTopology.armOrder) {
    armColors[armId] = ctx.getArmDisplayColor(armId);
    armRightArrowColors[armId] = ctx.getArmRightArrowColor(armId);
  }

  const avgWaitTime = ctx.exitedWaitCount > 0 ? +(ctx.totalExitedWaitTime / ctx.exitedWaitCount).toFixed(1) : 0;
  const maxWaitTime = +ctx.maxWaitTimeObserved.toFixed(1);
  const throughputPerHour = ctx.simTime > 1 ? Math.round((ctx.totalExitedAllTime / ctx.simTime) * 3600) : 0;

  const rollingWindowSec = Math.min(60, Math.max(1, ctx.simTime));
  const rollingThroughputPerHour =
    ctx.simTime > 2 ? Math.round((ctx.rollingExits.length / rollingWindowSec) * 3600) : throughputPerHour;
  const rollingAvgWaitTime =
    ctx.rollingExits.length > 0
      ? +(ctx.rollingExits.reduce((s, r) => s + r.wait, 0) / ctx.rollingExits.length).toFixed(1)
      : avgWaitTime;

  const pedestriansSnap = ctx.pedestrians.getPedestrians();
  const sideFrictionSnap = ctx.sideFriction.getZones();
  const incidentsSnap = ctx.incidents.getIncidents();
  let totalHardBrakes = 0;
  for (const arch of ARCHETYPE_ORDER) {
    totalHardBrakes += ctx.archetypeStats[arch].hardBrakes;
  }
  const nearMissCount = ctx.incidents.getNearMissCount();
  const incidentCount = ctx.incidents.getIncidentCount();
  const comboState = ctx.eventDirector.getComboState();
  const activeDirectorEvent = ctx.eventDirector.getActiveEvent();
  const detectorLoops = sampleDetectorLoops(ctx.vehicles, ctx.compiledTopology);
  const gameplay = computeGameplayMetrics({
    avgWaitSec: avgWaitTime,
    maxWaitSec: maxWaitTime,
    throughputPerHour,
    totalExited: ctx.totalExitedAllTime,
    nearMissCount,
    incidentCount,
    hardBrakeCount: totalHardBrakes,
    activeQueue: activeQueueCount,
    boxStuckCount,
    stopGoEvents: ctx.stopGoEvents,
    simTime: ctx.simTime,
    activeChallenge: ctx.activeChallenge,
    challengeElapsed: ctx.challengeElapsed,
    comboCount: comboState.comboCount,
    comboMultiplier: comboState.comboMultiplier,
    maxCombo: comboState.maxCombo,
    scoreTotal: comboState.scoreTotal,
    activeEventLabel: activeDirectorEvent?.label,
    activeEventRemaining: activeDirectorEvent?.remainingSec,
    interventionCooldownSec: +ctx.interventionCooldownSec.toFixed(1),
  });

  return {
    config: { ...ctx.config },
    signal: {
      activeArm,
      activeColor: ctx.activeColor,
      phaseRemaining: Math.max(0, ctx.phaseRemaining),
      phaseElapsed: ctx.phaseElapsed,
      cycleNumber: ctx.cycleNumber,
      armLights: {
        north: armColors.north ?? 'red',
        east: armColors.east ?? 'red',
        south: armColors.south ?? 'red',
        west: armColors.west ?? 'red',
      },
      multiPhase: {
        activePhaseIndex: ctx.activePhaseIndex,
        activePhaseLabel: activePhase?.label ?? activeArm,
        phaseCount: ctx.phases.length,
        armColors,
        armRightArrowColors,
      },
      mode: ctx.signalMode,
      holdArmId: ctx.holdArmId,
      detectorLoops,
    },
    vehicles: ctx.vehicles.map((v) => {
      const {
        path: _p,
        compiledPath: _cp,
        pathKey: _pk,
        targetLateralOffset: _t,
        lateralVelocity: _lv,
        steerAngle: _sa,
        speedFactor: _sf,
        accelFactor: _af,
        reactionTimer: _rt,
        prevAccel: _pa,
        boxWaitTime: _bw,
        willRunRed: _wr,
        yellowCommitted: _yc,
        respectsYellowBox: _ryb,
        stopCreepMeters: _scm,
        laneChangeCooldown: _lcc,
        overtakeTimer: _ot,
        stuckTimer: _st,
        reverseTimer: _rtm,
        reverseCooldown: _rcd,
        reverseSteerDir: _rsd,
        reverseAttempts: _ra,
        lastRevStartDist: _lrsd,
        markedCrossCounted: _mcc,
        turnSignalActive: _tsa,
        signalLeadTimer: _slt,
        redWaitTime: _rwt,
        hardBrakeCounted: _hbc,
        yieldCounted: _ycnt,
        yellowBoxCounted: _ybc,
        tailgateYieldCounted: _tyc,
        handshakeCounted: _hsc,
        speedAccum: _sacc,
        speedSamples: _ssmp,
        frustrationAccum: _facc,
        frustrationSamples: _fsmp,
        turnApexBias: _tab,
        avoidSpringOffset: _aso,
        avoidSpringVel: _asv,
        startleTimer: _stt,
        startlePhase: _stp,
        startleCooldown: _stcd,
        swarmLeaderId: _sli,
        cutInChecked: _cic,
        stickyBlinkerTimer: _sbt,
        wrongBlinkerDone: _wbd,
        dropOffTimer: _dot,
        dropOffDone: _dod,
        hornChainTimer: _hct,
        ojolPauseTimer: _opt,
        ojolPauseDone: _opd,
        brakePumpPhase: _bpp,
        ...rest
      } = v;
      return {
        ...rest,
        archetype: getDriverTraits(v).archetype,
        frustration: +(v.frustration ?? 0).toFixed(2),
        turnSignal: getEffectiveBlinkerDir(v),
        occlusionPeekActive: Boolean(v.occlusionPeekActive),
        wideSwingState: v.wideSwingState ?? 'none',
        tailgatePressure: +(v.tailgatePressure ?? 0).toFixed(2),
        cautionTimer: +(v.cautionTimer ?? 0).toFixed(2),
        pendingLaneChangeDir: v.pendingLaneChangeDir ?? null,
        overtakeTargetId: v.overtakeTargetId,
        yieldTargetId: v.yieldTargetId,
        leaderId: v.leaderId,
        handshakePartnerId: v.handshakePartnerId,
        flankingHazard: +(v.flankingHazard ?? 0).toFixed(2),
        rhkAnticipating: Boolean(v.rhkAnticipating),
        svoAngle: v.svoAngle !== undefined ? +v.svoAngle.toFixed(3) : undefined,
        intentTag: v.intentTag ?? 'cruise',
        prevX: v.prevX ?? v.x,
        prevY: v.prevY ?? v.y,
        prevHeading: v.prevHeading ?? v.heading,
        wheelAngle: v.wheelAngle !== undefined ? +v.wheelAngle.toFixed(3) : 0,
        leanAngle: v.leanAngle !== undefined ? +v.leanAngle.toFixed(3) : 0,
        trailerX: v.trailerX,
        trailerY: v.trailerY,
        trailerHeading: v.trailerHeading,
        trailerLength: v.trailerLength,
        trailerWidth: v.trailerWidth,
        isEmergency: Boolean(v.isEmergency),
        emergencyKind: v.emergencyKind,
        lockReason: v.lockReason ?? 'Melaju Bebas',
        blockerId: v.blockerId,
        ttcMin: v.ttcMin !== undefined ? +v.ttcMin.toFixed(2) : undefined,
        inIncidentId: v.inIncidentId,
        vx: v.vx !== undefined ? +v.vx.toFixed(2) : undefined,
        vy: v.vy !== undefined ? +v.vy.toFixed(2) : undefined,
        angularVel: v.angularVel !== undefined ? +v.angularVel.toFixed(3) : undefined,
        slipAngle: v.slipAngle !== undefined ? +v.slipAngle.toFixed(3) : undefined,
        slipRatio: v.slipRatio !== undefined ? +v.slipRatio.toFixed(3) : undefined,
        gLat: v.gLat !== undefined ? +v.gLat.toFixed(2) : undefined,
        gLon: v.gLon !== undefined ? +v.gLon.toFixed(2) : undefined,
        throttle: v.throttle !== undefined ? +v.throttle.toFixed(2) : undefined,
        brake: v.brake !== undefined ? +v.brake.toFixed(2) : undefined,
        gear: v.gear,
        rpmRatio: v.rpmRatio !== undefined ? +v.rpmRatio.toFixed(2) : undefined,
        loadFactor: v.loadFactor !== undefined ? +v.loadFactor.toFixed(2) : undefined,
        isPlayerControlled: Boolean(v.isPlayerControlled),
        damage: v.damage !== undefined ? +v.damage.toFixed(2) : undefined,
        impactTimer: v.impactTimer !== undefined ? +v.impactTimer.toFixed(2) : undefined,
        microClass: v.microClass ?? 'standard',
        hazardActive: Boolean(v.hazardActive),
        shoulderSneakActive: Boolean(v.shoulderSneakActive),
        dropOffState: v.dropOffState ?? 'none',
      };
    }),
    stats: {
      simTime: ctx.simTime,
      currentPhaseExited: { ...ctx.currentPhaseExited },
      currentCycleExited: { ...ctx.currentCycleExited },
      totalExitedAllTime: ctx.totalExitedAllTime,
      avgWaitTime,
      maxWaitTime,
      throughputPerHour,
      rollingThroughputPerHour,
      rollingAvgWaitTime,
      boxStuckCount,
      activeQueueCount,
      queueByArm,
      queueByArmId,
      carOvertakeCount: ctx.carOvertakeCount,
      oncomingOvertakeCount: ctx.oncomingOvertakeCount,
      yieldConflictCount: ctx.yieldConflictCount,
      yellowBoxHoldCount: ctx.yellowBoxHoldCount,
      reverseRecoveryCount: ctx.reverseRecoveryCount,
      deadlockResolvedCount: ctx.deadlockResolvedCount ?? 0,
      markingCrossCount: ctx.markingCrossCount,
      nearMissCount,
      incidentCount,
      activeIncidentCount: incidentsSnap.length,
      pedestriansCrossedCount: ctx.pedestrians.getTotalCrossed(),
      activePedestrianCount: pedestriansSnap.length,
      activeSideFrictionCount: sideFrictionSnap.length,
      emergencyServedCount: ctx.emergencyServedCount,
      emergencyPreemption: { ...ctx.emergencyPreemption },
      gameplay,
      activeDirectorEvent,
      playerVehicleId: ctx.playerVehicleId,
      physicsAlpha: ctx.physicsAlpha,
      driverStats: ARCHETYPE_ORDER.reduce((acc, arch) => {
        const st = ctx.archetypeStats[arch];
        acc[arch] = {
          exited: st.exited,
          totalWait: +st.totalWait.toFixed(1),
          avgWait: st.exited > 0 ? +(st.totalWait / st.exited).toFixed(1) : 0,
          overtakes: st.overtakes,
          markingCrosses: st.markingCrosses,
          activeCount: activeByArch[arch],
          hardBrakes: st.hardBrakes,
          yieldsGiven: st.yieldsGiven,
          yellowBoxHolds: st.yellowBoxHolds,
          tailgateYields: st.tailgateYields,
          handshakes: st.handshakes,
          avgFrustration:
            st.frustrationSamples > 0 ? +(st.frustrationSum / st.frustrationSamples).toFixed(2) : 0,
          avgSpeed: st.speedSamples > 0 ? +(st.speedSum / st.speedSamples).toFixed(2) : 0,
        };
        return acc;
      }, {} as Record<DriverArchetype, ArchetypeStat>),
      environment: {
        timeMode: ctx.envState.timeMode,
        clockHour: ctx.envState.clockHour,
        clockLabel: ctx.envState.clockLabel,
        periodLabel: ctx.envState.periodLabel,
        demandMultiplier: +ctx.envState.demandMultiplier.toFixed(2),
        weather: ctx.envState.weather.condition,
        weatherLabel: ctx.envState.weather.label,
        friction: ctx.envState.weather.friction,
        rainIntensity: ctx.envState.weather.rainIntensity,
        ambientDarkness: ctx.envState.ambientDarkness,
      },
      phaseHistory: [...ctx.phaseHistory],
      cycleHistory: [...ctx.cycleHistory],
    },
    frictionGrid: ctx.frictionGrid.toSnapshot(),
    pedestrians: pedestriansSnap,
    sideFrictionZones: sideFrictionSnap,
    microHazards: ctx.microHazards,
    incidents: incidentsSnap,
    pakOgah: ctx.pakOgah ?? null,
  };
}
