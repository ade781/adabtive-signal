import {
  findEmergencyArm,
  pickNextArmAdaptive,
  pickNextPhaseAdaptive,
  shouldExtendGreenPhase,
  shouldExtendPhaseAdaptive,
} from './adaptiveController';
import {
  assignReactionWave,
  effClearanceWidth,
  findBlockingLeader,
  getGlobalLat,
  SimVehicle,
} from './behaviors';
import { BoxReservationManager } from './boxReservation';
import {
  computeDisciplineParams,
  DisciplineParams,
  evaluateBlinkerIntentPocket,
  evaluatePriorityConflictYield,
  evaluateSvoCourtesyYield,
  evaluateZipperMergeGiveWay,
  findConflictCorridorBlockerId,
  negotiateDeadlockPriority,
  shouldHoldForYellowBox,
} from './conflictResolver';
import { ConstraintArbitrator } from './constraintArbitrator';
import {
  ARM_ORDER,
  DEFAULT_CONFIG,
  getArmGreenDuration,
  QUEUE_SPEED_THRESHOLD,
} from './constants';
import {
  ARCHETYPE_ORDER,
  computeContextualBehaviorMod,
  getDriverTraits,
} from './driverIntelligence';
import {
  DEFAULT_ENVIRONMENT,
  EnvironmentState,
  evaluateEnvironment,
  WEATHER_PROFILES,
} from './environmentDynamics';
import { EventDirector } from './eventDirector';
import { SCENARIO_CHALLENGES, ScenarioChallenge } from './gameplayMetrics';
import { getEffectiveRoadWidth, getLaneWidth, sampleWithLateralOffset } from './geometry';
import { IncidentSystem } from './incidentSystem';
import {
  computeIidmAcceleration,
  computeMultiAnticipativeLeader,
  evaluateGlosaAndPlatoonDischarge,
  smoothLongitudinalAccel,
} from './longitudinalAI';
import {
  evaluateMapContextMod,
  MapBehavioralContext,
  resolveMapContext,
  SpatialFrictionGrid,
} from './mapContextAI';
import { evaluateMotorcycleCorridorTarget, hasMotorSwarmPlatoonShield } from './motorcycleAI';
import {
  evaluateCourtesyLaneShift,
  evaluateDefensiveYieldForOncomingOvertaker,
  evaluateMobilLaneChange,
  updateOncomingOvertakeFSM,
} from './overtakingAI';
import { PedestrianSystem } from './pedestrianSystem';
import {
  evaluateOcclusionPeekingCap,
  evaluateVehiclePerceptionProfile,
} from './perceptionAI';
import { RoadMicroHazardSystem } from './roadHazards';
import { SimEvent, SimEventQueue } from './simEvents';
import { SideFrictionSystem } from './sideFrictionSystem';
import { SpatialHashGrid } from './spatialHash';
import { isLateralMoveSafeAgainstNeighbors } from './lateralGuard';
import {
  clampCandidateLateralStep,
  computeCurvatureTargetSpeed,
  computeHeavyWideTurnTargetOffset,
  computePurePursuit2DSteer,
  computePurePursuitLateralStep,
  computeSafeLateralTarget,
  computeTrailerTailSwingHazard,
  enforceParallelLateralSeparation,
  evaluatePredictiveConflict2D,
  resolveAllZoneOBBSeparation,
  resolvePairwiseLateralGuard,
  WHEELBASE_BY_CLASS,
} from './steeringAI';
import { stepPowertrain } from './tirePhysics';
import { compileTopology, simConfigToTopology } from './topologyBuilder';
import {
  CompiledTopology,
  MovementKind,
  MovementSignalState,
  SignalPhaseDef,
} from './topologyTypes';
import {
  CycleRecord,
  DriverArchetype,
  EmergencyPreemptionState,
  ManualInputState,
  PakOgahState,
  PhaseRecord,
  SideFrictionZone,
  SignalColor,
  SignalControlMode,
  SimConfig,
  SimSnapshot,
  VehicleClass,
  VehicleIntentTag,
} from './types';
import {
  capturePrevPose,
  projectPoseToPathProgress,
  stepBicycle2D,
  updateArticulatedTrailer,
  updateMotorcycleLean,
} from './vehicleKinematics';

export { DEFAULT_CONFIG };

import { makeVehiclePathWrapper, mulberry32, normalizeConfig, toLegacyArmId } from './simHelpers';
import { buildSimSnapshot, ArchetypeStatAccumulator } from './simSnapshot';
import { spawnEmergencyVehicleInSim, SpawnContext, trySpawnOneInSim } from './simSpawner';


export class TrafficSimulation {
  private config: SimConfig;
  private compiledTopology: CompiledTopology;
  private phases: SignalPhaseDef[] = [];
  private spatialHash = new SpatialHashGrid(10);
  private queryBufA: SimVehicle[] = [];
  private queryBufB: SimVehicle[] = [];

  private vehicles: SimVehicle[] = [];
  private nextVehicleId = 1;
  private armSpawnCursor = 0;

  private simTime = 0;
  private activePhaseIndex = 0;
  private activeColor: SignalColor = 'green';
  private phaseRemaining = 0;
  private phaseElapsed = 0;
  private greenElapsed = 0;
  private isAllRed = false;
  private cycleNumber = 1;
  private phaseCounter = 0;
  private phasesInCycle = 0;
  private rngSeed = 1337;
  private rng: () => number = mulberry32(1337);

  // 12-upgrade physics, world-agent, and gameplay managers
  private boxReservation = new BoxReservationManager(2.6);
  private arbitrator = new ConstraintArbitrator(24);
  private pedestrians = new PedestrianSystem();
  private sideFriction = new SideFrictionSystem();
  private microHazards = new RoadMicroHazardSystem();
  private incidents = new IncidentSystem();
  private stopGoEvents = 0;
  private movingVehicleIds = new Set<number>();
  private emergencyServedCount = 0;
  private emergencyServedIds = new Set<number>();
  private emergencySpawnCooldown = 180.0;
  private worldAgentAccumDt = 0;
  private activeChallenge: ScenarioChallenge | null = null;
  private challengeElapsed = 0;
  private physAccum = 0;
  private forcedEmergencyArm: string | null = null;
  private emergencyPreemption: EmergencyPreemptionState = { active: false, armId: null, vehicleId: null };
  private armColorsScratch: Record<string, SignalColor> = Object.create(null);
  private incAccumDt = 0;
  private lastMinTtc: Map<number, number> = new Map();
  private eventQueue = new SimEventQueue();
  private eventDirector = new EventDirector();
  private signalMode: SignalControlMode = 'auto';
  private holdArmId: string | null = null;
  private playerVehicleId: number | null = null;
  private playerInput: ManualInputState | null = null;
  private interventionCooldownSec = 0;
  private lastScreechEmitTime = -10;
  private lastHornEmitTime = -10;
  private lastChallengeCompleted = false;

  private spawnAccum = { motor: 0, car: 0, heavy: 0 };
  private currentPhaseExited = { motor: 0, car: 0, heavy: 0, total: 0 };
  private currentCycleExited = { motor: 0, car: 0, heavy: 0, total: 0 };
  private currentCycleQueueSum = 0;
  private currentCycleQueueTime = 0;
  private currentCycleDuration = 0;
  private currentCycleGreenDuration = 0;
  private totalExitedAllTime = 0;
  private totalExitedWaitTime = 0;
  private exitedWaitCount = 0;
  private maxWaitTimeObserved = 0;
  private currentPhaseStartQueue = 0;
  private phaseHistory: PhaseRecord[] = [];
  private cycleHistory: CycleRecord[] = [];

  // v2 telemetry counters & rolling 60s window
  private rollingExits: { t: number; wait: number }[] = [];
  private carOvertakeCount = 0;
  private oncomingOvertakeCount = 0;
  private yieldConflictCount = 0;
  private yellowBoxHoldCount = 0;
  private reverseRecoveryCount = 0;
  private deadlockResolvedCount = 0;
  private markingCrossCount = 0;
  private archetypeStats: Record<DriverArchetype, ArchetypeStatAccumulator> = {
    defensive: { exited: 0, totalWait: 0, overtakes: 0, markingCrosses: 0, hardBrakes: 0, yieldsGiven: 0, yellowBoxHolds: 0, tailgateYields: 0, handshakes: 0, frustrationSum: 0, frustrationSamples: 0, speedSum: 0, speedSamples: 0 },
    commuter: { exited: 0, totalWait: 0, overtakes: 0, markingCrosses: 0, hardBrakes: 0, yieldsGiven: 0, yellowBoxHolds: 0, tailgateYields: 0, handshakes: 0, frustrationSum: 0, frustrationSamples: 0, speedSum: 0, speedSamples: 0 },
    hurried: { exited: 0, totalWait: 0, overtakes: 0, markingCrosses: 0, hardBrakes: 0, yieldsGiven: 0, yellowBoxHolds: 0, tailgateYields: 0, handshakes: 0, frustrationSum: 0, frustrationSamples: 0, speedSum: 0, speedSamples: 0 },
    courier: { exited: 0, totalWait: 0, overtakes: 0, markingCrosses: 0, hardBrakes: 0, yieldsGiven: 0, yellowBoxHolds: 0, tailgateYields: 0, handshakes: 0, frustrationSum: 0, frustrationSamples: 0, speedSum: 0, speedSamples: 0 },
    transit: { exited: 0, totalWait: 0, overtakes: 0, markingCrosses: 0, hardBrakes: 0, yieldsGiven: 0, yellowBoxHolds: 0, tailgateYields: 0, handshakes: 0, frustrationSum: 0, frustrationSamples: 0, speedSum: 0, speedSamples: 0 },
    logistics: { exited: 0, totalWait: 0, overtakes: 0, markingCrosses: 0, hardBrakes: 0, yieldsGiven: 0, yellowBoxHolds: 0, tailgateYields: 0, handshakes: 0, frustrationSum: 0, frustrationSamples: 0, speedSum: 0, speedSamples: 0 },
  };
  private envState: EnvironmentState = evaluateEnvironment(0, DEFAULT_ENVIRONMENT);
  private mapContext: MapBehavioralContext = resolveMapContext(DEFAULT_CONFIG);
  private frictionGrid = new SpatialFrictionGrid(28, 90);
  private pakOgah: PakOgahState = {
    active: false,
    x: 0,
    y: 0,
    allowAxis: 'NS',
    switching: false,
    phaseTimer: 0,
    wavePhase: 0,
  };
  private armQueueCache: Record<string, number> = Object.create(null);

  constructor(initialConfig?: Partial<SimConfig>) {
    this.config = normalizeConfig({ ...DEFAULT_CONFIG, ...initialConfig });
    this.compiledTopology = compileTopology(simConfigToTopology(this.config));
    this.phases = this.compiledTopology.topology.phases;
    this.mapContext = resolveMapContext(this.config);
    this.reset();
  }

  public getCompiledTopology(): CompiledTopology {
    return this.compiledTopology;
  }

  public setSeed(seed: number): void {
    const normalized = Number.isFinite(seed) ? seed >>> 0 : 1337;
    this.rngSeed = normalized;
    this.rng = mulberry32(normalized);
  }

  public getSeed(): number {
    return this.rngSeed;
  }

  public drainEvents(out: SimEvent[]): SimEvent[] {
    return this.eventQueue.drain(out);
  }

  public getPhysicsAlpha(): number {
    const hz = this.config.fixedTimestepHz ?? 60;
    const fixedDt = 1 / hz;
    if (fixedDt <= 0) return 1;
    return Math.max(0, Math.min(1, this.physAccum / fixedDt));
  }

  public setSignalMode(mode: SignalControlMode, holdArmId?: string | null): void {
    this.signalMode = mode;
    if (mode === 'hold') {
      const candidate = holdArmId ?? this.compiledTopology.armOrder[0] ?? null;
      this.holdArmId = candidate && this.compiledTopology.armsById[candidate] ? candidate : null;
      if (this.holdArmId) {
        const idx = this.findPhaseIndexForArm(this.holdArmId);
        if (idx !== -1 && idx !== this.activePhaseIndex) {
          this.activePhaseIndex = idx;
          this.activeColor = 'green';
          this.isAllRed = false;
          this.phaseRemaining = this.getPhaseGreenDuration(idx);
        }
      }
    } else {
      this.holdArmId = null;
    }
    this.eventQueue.emit('signal_click', 0, 0, 0.7, mode === 'all-red' ? 'ALL-RED' : mode === 'flash-yellow' ? 'FLASH AMBER' : mode === 'hold' ? 'HOLD HIJAU' : 'AUTO');
  }

  public toggleHoldArm(armId: string): void {
    if (!this.compiledTopology.armsById[armId]) return;
    if (this.signalMode === 'hold' && this.holdArmId === armId) {
      this.setSignalMode('auto', null);
      return;
    }
    this.setSignalMode('hold', armId);
  }

  public forceAdvancePhase(): void {
    this.signalMode = 'auto';
    this.holdArmId = null;
    if (this.activeColor === 'green') {
      this.phaseRemaining = 0;
    }
    this.eventQueue.emit('signal_click', 0, 0, 0.65, 'GANTI FASE');
  }

  public setPlayerVehicle(id: number | null): void {
    for (let i = 0; i < this.vehicles.length; i++) {
      this.vehicles[i].isPlayerControlled = false;
    }
    if (id === null) {
      this.playerVehicleId = null;
      this.playerInput = null;
      return;
    }
    const target = this.vehicles.find((veh) => veh.id === id);
    if (!target || target.inIncidentId !== undefined) {
      this.playerVehicleId = null;
      this.playerInput = null;
      return;
    }
    target.isPlayerControlled = true;
    this.playerVehicleId = target.id;
    this.eventQueue.emit('signal_click', target.x, target.y, 0.75, `KENDALI #${target.id}`, target.id, target.id);
  }

  public setPlayerInput(input: ManualInputState | null): void {
    this.playerInput = input;
  }

  public getPlayerVehicleId(): number | null {
    return this.playerVehicleId;
  }

  public overrideSignalToArm(armId: string): void {
    const hasArm = this.compiledTopology.armOrder.includes(armId);
    if (!hasArm) return;
    this.signalMode = 'auto';
    this.holdArmId = null;
    const activePhase = this.phases[this.activePhaseIndex];
    const alreadyGreen =
      this.activeColor === 'green' &&
      !this.isAllRed &&
      Boolean(activePhase?.permissions.some((p) => p.armId === armId && p.movements.includes('straight')));
    if (alreadyGreen) return;
    // Safely preempt via yellow + all-red clearance inside advanceSignals
    this.forcedEmergencyArm = armId;
    this.interventionCooldownSec = Math.max(this.interventionCooldownSec, 2.5);
    this.eventQueue.emit('signal_click', 0, 0, 0.7, `PRIORITAS ${armId.toUpperCase()}`);
  }

  public triggerPelicanCrossing(_armId?: string): void {
    // Pedestrians removed per user preference
  }

  private makeSpawnCtx(): SpawnContext {
    const self = this;
    return {
      config: this.config,
      compiledTopology: this.compiledTopology,
      envState: this.envState,
      mapContext: this.mapContext,
      vehicles: this.vehicles,
      rng: this.rng,
      get armSpawnCursor() { return self.armSpawnCursor; },
      set armSpawnCursor(v: number) { self.armSpawnCursor = v; },
      nextId: () => self.nextVehicleId++,
    };
  }

  public spawnEmergencyVehicle(armId?: string, kind?: 'ambulance' | 'fire'): boolean {
    return spawnEmergencyVehicleInSim(this.makeSpawnCtx(), armId, kind);
  }

  public toggleRoadworkAt(worldX: number, worldY: number): SideFrictionZone | null {
    return this.sideFriction.placeUserRoadwork(this.compiledTopology, worldX, worldY);
  }

  public clearUserRoadwork(): void {
    this.sideFriction.clearUserRoadwork();
  }

  public clearIncidents(): void {
    this.incidents.clearIncidents();
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (v.inIncidentId !== undefined) {
        v.inIncidentId = undefined;
        v.impactTimer = 0;
        v.impactSpin = 0;
        v.angularVel = 0;
        const proj = projectPoseToPathProgress(v, v.path, v.distanceAlongPath);
        v.distanceAlongPath = proj.distanceAlongPath;
        v.lateralOffset = proj.lateralOffset;
      }
    }
  }

  public setActiveChallenge(challengeId: string | null): void {
    if (!challengeId) {
      this.activeChallenge = null;
      this.challengeElapsed = 0;
      return;
    }
    const ch = SCENARIO_CHALLENGES.find((c) => c.id === challengeId) ?? null;
    if (!ch) {
      this.activeChallenge = null;
      this.challengeElapsed = 0;
      return;
    }
    this.activeChallenge = ch;
    this.challengeElapsed = 0;
    this.updateConfig(ch.patch);
    this.reset();
  }

  public getActiveChallengeId(): string | null {
    return this.activeChallenge ? this.activeChallenge.id : null;
  }

  private isClassic4ArmSplit(): boolean {
    return (
      !this.config.customTopology &&
      (this.config.signalPhasePreset ?? '4-phase-split') === '4-phase-split' &&
      this.phases.length === 4 &&
      this.compiledTopology.armOrder.length === 4
    );
  }

  private getPhaseGreenDuration(phaseIdx: number): number {
    const ph = this.phases[phaseIdx];
    const base = !ph
      ? this.config.greenDuration
      : this.isClassic4ArmSplit()
        ? getArmGreenDuration(this.config, ARM_ORDER[phaseIdx % 4])
        : Math.max(3, Math.min(180, ph.baseGreen));
    if (this.config.adaptiveSignal && !this.eventDirector.isSensorBlackout()) {
      return Math.min(180, Math.max(base, Math.round(base * 1.4)));
    }
    return base;
  }

  public reset(): void {
    this.vehicles = [];
    this.nextVehicleId = 1;
    this.armSpawnCursor = 0;
    this.simTime = 0;
    this.activePhaseIndex = 0;
    this.activeColor = 'green';
    this.isAllRed = false;
    this.phaseRemaining = this.getPhaseGreenDuration(0);
    this.phaseElapsed = 0;
    this.greenElapsed = 0;
    this.cycleNumber = 1;
    this.phaseCounter = 0;
    this.phasesInCycle = 0;
    this.rng = mulberry32(this.rngSeed);
    this.boxReservation.reset();
    this.pedestrians.reset();
    this.sideFriction.reset();
    this.microHazards.reset(this.compiledTopology, this.config.microHazardsEnabled !== false, this.rng);
    this.incidents.reset();
    this.stopGoEvents = 0;
    this.movingVehicleIds.clear();
    this.emergencyServedCount = 0;
    this.emergencyServedIds.clear();
    this.worldAgentAccumDt = 0;
    this.emergencySpawnCooldown = this.activeChallenge?.id === 'emergency-corridor' ? 12.0 : 180.0;
    this.challengeElapsed = 0;
    this.physAccum = 0;
    this.incAccumDt = 0;
    this.lastMinTtc.clear();
    this.eventQueue.clear();
    this.eventDirector.reset(this.activeChallenge ? 12.0 : 22.0);
    this.signalMode = 'auto';
    this.holdArmId = null;
    this.playerVehicleId = null;
    this.playerInput = null;
    this.interventionCooldownSec = 0;
    this.lastScreechEmitTime = -10;
    this.lastHornEmitTime = -10;
    this.lastChallengeCompleted = false;
    this.forcedEmergencyArm = null;
    this.emergencyPreemption = { active: false, armId: null, vehicleId: null };
    this.spawnAccum = { motor: 0, car: 0, heavy: 0 };
    this.currentPhaseExited = { motor: 0, car: 0, heavy: 0, total: 0 };
    this.currentCycleExited = { motor: 0, car: 0, heavy: 0, total: 0 };
    this.currentCycleQueueSum = 0;
    this.currentCycleQueueTime = 0;
    this.currentCycleDuration = 0;
    this.currentCycleGreenDuration = 0;
    this.totalExitedAllTime = 0;
    this.totalExitedWaitTime = 0;
    this.exitedWaitCount = 0;
    this.maxWaitTimeObserved = 0;
    this.currentPhaseStartQueue = 0;
    this.phaseHistory = [];
    this.cycleHistory = [];
    this.rollingExits = [];
    this.carOvertakeCount = 0;
    this.oncomingOvertakeCount = 0;
    this.yieldConflictCount = 0;
    this.yellowBoxHoldCount = 0;
    this.reverseRecoveryCount = 0;
    this.deadlockResolvedCount = 0;
    this.markingCrossCount = 0;
    for (const arch of ARCHETYPE_ORDER) {
      const st = this.archetypeStats[arch];
      st.exited = 0;
      st.totalWait = 0;
      st.overtakes = 0;
      st.markingCrosses = 0;
      st.hardBrakes = 0;
      st.yieldsGiven = 0;
      st.yellowBoxHolds = 0;
      st.tailgateYields = 0;
      st.handshakes = 0;
      st.frustrationSum = 0;
      st.frustrationSamples = 0;
      st.speedSum = 0;
      st.speedSamples = 0;
    }
    this.envState = evaluateEnvironment(0, this.config.environment);
    this.mapContext = resolveMapContext(this.config);
    this.frictionGrid.reset(Math.max(55, Math.ceil(this.compiledTopology.maxExtentMeters)));
    this.spatialHash.clear();
    this.pakOgah = { active: false, x: 0, y: 0, allowAxis: 'NS', switching: false, phaseTimer: 0, wavePhase: 0 };
    this.armQueueCache = Object.create(null);
  }

  public updateConfig(partial: Partial<SimConfig>): void {
    const prev = this.config;
    this.config = normalizeConfig({ ...this.config, ...partial });
    this.mapContext = resolveMapContext(this.config);

    const customTopologyChanged =
      partial.customTopology !== undefined && partial.customTopology !== prev.customTopology;
    const prevTopologyId = prev.customTopology?.id ?? 'standard';
    const nextTopologyId = this.config.customTopology?.id ?? 'standard';

    // Recompile topology whenever geometry, phases, or customTopology change
    const geometryChanged =
      customTopologyChanged ||
      prevTopologyId !== nextTopologyId ||
      prev.lanesPerDirection !== this.config.lanesPerDirection ||
      prev.laneWidth !== this.config.laneWidth ||
      prev.roadLength !== this.config.roadLength ||
      prev.hasMedian !== this.config.hasMedian ||
      prev.leftTurnOnRed !== this.config.leftTurnOnRed ||
      prev.motorBoxEnabled !== this.config.motorBoxEnabled ||
      prev.signalPhasePreset !== this.config.signalPhasePreset ||
      prev.greenDuration !== this.config.greenDuration ||
      prev.yellowDuration !== this.config.yellowDuration ||
      prev.allRedDuration !== this.config.allRedDuration ||
      prev.armGreenDurations !== this.config.armGreenDurations ||
      prev.armWeights !== this.config.armWeights ||
      prev.armNames !== this.config.armNames;

    if (geometryChanged) {
      this.compiledTopology = compileTopology(simConfigToTopology(this.config));
      this.phases = this.compiledTopology.topology.phases;
      if (this.activePhaseIndex >= this.phases.length) {
        this.activePhaseIndex = 0;
      }
      const nextExtent = Math.max(55, Math.ceil(this.compiledTopology.maxExtentMeters));
      if (Math.abs(this.frictionGrid.extentMeters - nextExtent) > 5) {
        this.frictionGrid.reset(nextExtent);
      }
      this.microHazards.reset(this.compiledTopology, this.config.microHazardsEnabled !== false, this.rng);
    }
    if (partial.microHazardsEnabled !== undefined && partial.microHazardsEnabled !== prev.microHazardsEnabled) {
      this.microHazards.reset(this.compiledTopology, this.config.microHazardsEnabled !== false, this.rng);
    }

    // If customTopology changed structure completely, do a clean reset
    if (customTopologyChanged || prevTopologyId !== nextTopologyId) {
      this.reset();
      return;
    }

    // Live rescaling for standard 4-arm parametric updates (preserves running vehicles smoothly)
    if (
      !this.config.customTopology &&
      (prev.lanesPerDirection !== this.config.lanesPerDirection ||
        prev.laneWidth !== this.config.laneWidth ||
        prev.roadLength !== this.config.roadLength)
    ) {
      const maxLane = Math.max(0, this.config.lanesPerDirection - 1);
      const lw = getLaneWidth(this.config);

      for (const v of this.vehicles) {
        v.laneIndex = Math.min(v.laneIndex, maxLane);
        v.overtakeState = 'none';
        v.overtakeTargetId = undefined;
        if (v.vClass !== 'motor') {
          v.lateralOffset = 0;
          v.targetLateralOffset = 0;
          v.lateralVelocity = 0;
          v.laneChangeDir = null;
        } else {
          const maxLat = Math.max(0, lw * 0.5 - 0.42);
          const minInnerClear =
            !this.config.hasMedian &&
              this.config.lanesPerDirection === 1 &&
              lw <= 3.3 &&
              v.distanceAlongPath >= v.stopLineDist - 14.0
              ? 1.02
              : 0.42;
          const minLat = Math.min(maxLat, -(lw * 0.5 - minInnerClear));
          v.lateralOffset = Math.max(minLat, Math.min(maxLat, v.lateralOffset));
          v.targetLateralOffset = Math.max(minLat, Math.min(maxLat, v.targetLateralOffset));
        }
        const oldStop = v.stopLineDist;
        const oldExit = v.exitLineDist;
        const oldTotal = v.totalPathLength;
        const newCompiled = this.compiledTopology.pathLookup[v.originArm]?.[v.turn]?.[v.laneIndex];
        if (!newCompiled) continue;
        let scaledDist: number;
        if (v.distanceAlongPath < oldStop) {
          const segRel = oldStop > 0 ? v.distanceAlongPath / oldStop : 0;
          const safeApproachCap = Math.max(0, newCompiled.stopLineDist - (v.length * 0.5 + 0.45));
          scaledDist = Math.min(safeApproachCap, segRel * newCompiled.stopLineDist);
        } else if (v.distanceAlongPath <= oldExit) {
          const oldBoxLen = Math.max(1e-3, oldExit - oldStop);
          const segRel = (v.distanceAlongPath - oldStop) / oldBoxLen;
          scaledDist = newCompiled.stopLineDist + segRel * (newCompiled.exitLineDist - newCompiled.stopLineDist);
        } else {
          const oldExitLen = Math.max(1e-3, oldTotal - oldExit);
          const segRel = (v.distanceAlongPath - oldExit) / oldExitLen;
          scaledDist = newCompiled.exitLineDist + segRel * (newCompiled.totalPathLength - newCompiled.exitLineDist);
        }
        v.compiledPath = newCompiled;
        v.pathKey = newCompiled.key;
        v.destLaneIndex = newCompiled.destLane;
        v.path = makeVehiclePathWrapper(newCompiled);
        v.stopLineDist = newCompiled.stopLineDist;
        v.exitLineDist = newCompiled.exitLineDist;
        v.totalPathLength = newCompiled.totalPathLength;
        v.distanceAlongPath = Math.max(0, Math.min(newCompiled.totalPathLength, scaledDist));
        const pt = sampleWithLateralOffset(v.path, v.distanceAlongPath, v.lateralOffset, 0, v.speed);
        v.x = pt.x;
        v.y = pt.y;
        v.heading = pt.heading;
      }

      // De-overlap when shrinking lanes, width, or road length
      if (
        this.config.lanesPerDirection < prev.lanesPerDirection ||
        this.config.roadLength < prev.roadLength ||
        this.config.laneWidth < prev.laneWidth
      ) {
        const overflowIds = new Set<number>();
        for (const arm of ARM_ORDER) {
          for (let lane = 0; lane < this.config.lanesPerDirection; lane++) {
            const laneVehs = this.vehicles
              .filter((v) => v.originArm === arm && v.laneIndex === lane && v.distanceAlongPath < v.stopLineDist)
              .sort((a, b) => b.distanceAlongPath - a.distanceAlongPath);
            const kept: SimVehicle[] = this.vehicles
              .filter(
                (v) =>
                  v.originArm === arm &&
                  v.laneIndex === lane &&
                  v.distanceAlongPath >= v.stopLineDist &&
                  v.distanceAlongPath < v.stopLineDist + 10.0
              )
              .sort((a, b) => b.distanceAlongPath - a.distanceAlongPath);
            for (const cur of laneVehs) {
              const curLat = getGlobalLat(cur.laneIndex, cur.lateralOffset, lw);
              const curEffW = effClearanceWidth(cur);
              let blockingLead: SimVehicle | null = null;
              for (let k = kept.length - 1; k >= 0; k--) {
                const lead = kept[k];
                const leadLat = getGlobalLat(lead.laneIndex, lead.lateralOffset, lw);
                const pad = cur.vClass === 'motor' || lead.vClass === 'motor' ? 0.06 : 0.25;
                if (Math.abs(curLat - leadLat) < (curEffW + effClearanceWidth(lead)) * 0.5 + pad) {
                  blockingLead = lead;
                  break;
                }
              }
              if (blockingLead) {
                const halfSum = (blockingLead.length + cur.length) * 0.5;
                const maxDist = blockingLead.distanceAlongPath - (halfSum + cur.minGap);
                if (cur.distanceAlongPath > maxDist) {
                  if (maxDist < 0) {
                    overflowIds.add(cur.id);
                    continue;
                  }
                  cur.distanceAlongPath = maxDist;
                  cur.speed = Math.min(cur.speed, blockingLead.speed);
                  const pt = sampleWithLateralOffset(cur.path, cur.distanceAlongPath, cur.lateralOffset, 0, cur.speed);
                  cur.x = pt.x;
                  cur.y = pt.y;
                  cur.heading = pt.heading;
                } else {
                  const gap = blockingLead.distanceAlongPath - cur.distanceAlongPath - halfSum;
                  const effBrake = 4.5 * this.envState.weather.comfortDecelMult;
                  const safeSpeed = Math.sqrt(Math.max(0, blockingLead.speed * blockingLead.speed + 2 * effBrake * Math.max(0, gap - cur.minGap)));
                  cur.speed = Math.min(cur.speed, safeSpeed);
                }
              }
              kept.push(cur);
            }
          }
        }
        if (overflowIds.size > 0) this.vehicles = this.vehicles.filter((v) => !overflowIds.has(v.id));

        const exitDropIds = new Set<number>();
        for (const arm of ARM_ORDER) {
          const exitedOnArm = this.vehicles
            .filter((v) => v.destArm === arm && v.distanceAlongPath >= v.stopLineDist)
            .sort((a, b) => b.distanceAlongPath - a.distanceAlongPath);
          for (let i = 0; i < exitedOnArm.length; i++) {
            const a = exitedOnArm[i];
            if (exitDropIds.has(a.id)) continue;
            for (let j = i + 1; j < exitedOnArm.length; j++) {
              const b = exitedOnArm[j];
              if (exitDropIds.has(b.id)) continue;
              const aLat = getGlobalLat(a.laneIndex, a.lateralOffset, lw);
              const bLat = getGlobalLat(b.laneIndex, b.lateralOffset, lw);
              const minLatSep = (effClearanceWidth(a) + effClearanceWidth(b)) * 0.5 + 0.15;
              if (
                (a.originArm === b.originArm || (a.distanceAlongPath >= a.exitLineDist && b.distanceAlongPath >= b.exitLineDist)) &&
                Math.abs(aLat - bLat) >= minLatSep
              ) {
                continue;
              }
              const minSep = (a.length + b.length) * 0.5 + 0.5;
              if (Math.hypot(a.x - b.x, a.y - b.y) < minSep) exitDropIds.add(b.id);
            }
          }
          const boxOnOriginArm = this.vehicles
            .filter((v) => v.originArm === arm && v.distanceAlongPath >= v.stopLineDist && v.distanceAlongPath < v.exitLineDist)
            .sort((a, b) => b.distanceAlongPath - a.distanceAlongPath);
          for (let i = 0; i < boxOnOriginArm.length; i++) {
            const a = boxOnOriginArm[i];
            if (exitDropIds.has(a.id)) continue;
            for (let j = i + 1; j < boxOnOriginArm.length; j++) {
              const b = boxOnOriginArm[j];
              if (exitDropIds.has(b.id)) continue;
              const aLat = getGlobalLat(a.laneIndex, a.lateralOffset, lw);
              const bLat = getGlobalLat(b.laneIndex, b.lateralOffset, lw);
              const minLatSep = (effClearanceWidth(a) + effClearanceWidth(b)) * 0.5 + 0.15;
              if (Math.abs(aLat - bLat) >= minLatSep) continue;
              const minSep = (a.length + b.length) * 0.5 + 0.5;
              if (Math.hypot(a.x - b.x, a.y - b.y) < minSep) exitDropIds.add(b.id);
            }
          }
        }
        if (exitDropIds.size > 0) this.vehicles = this.vehicles.filter((v) => !exitDropIds.has(v.id));
        enforceParallelLateralSeparation(
          this.vehicles,
          lw,
          this.compiledTopology.armsById,
          this.spatialHash,
          this.queryBufB,
          Infinity
        );
      }
    }

    const activeGreen = this.getPhaseGreenDuration(this.activePhaseIndex);
    if (this.activeColor === 'green' && this.phaseRemaining > activeGreen) this.phaseRemaining = activeGreen;
    else if (this.activeColor === 'yellow' && this.phaseRemaining > this.config.yellowDuration) this.phaseRemaining = this.config.yellowDuration;
    else if (this.isAllRed && this.phaseRemaining > this.config.allRedDuration) this.phaseRemaining = this.config.allRedDuration;
  }

  public step(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    const clampedDt = Math.min(0.1, Math.max(0.001, dt));
    const hz = this.config.fixedTimestepHz ?? 60;
    const fixedDt = 1 / hz;

    // Capture previous rendered frame pose for smooth sub-frame interpolation
    for (let i = 0; i < this.vehicles.length; i++) {
      capturePrevPose(this.vehicles[i]);
    }

    this.physAccum += clampedDt;
    let steps = 0;
    const maxSteps = Math.max(6, Math.ceil(hz * 0.12));
    while (this.physAccum + 1e-6 >= fixedDt && steps < maxSteps) {
      this.stepFixed(fixedDt);
      this.physAccum -= fixedDt;
      steps++;
    }
    if (this.physAccum < 0) this.physAccum = 0;

    // Prune rolling 60s telemetry window
    const cutoff = this.simTime - 60;
    while (this.rollingExits.length > 0 && this.rollingExits[0].t < cutoff) {
      this.rollingExits.shift();
    }
  }

  private stepFixed(subDt: number): void {
    this.simTime += subDt;
    if (this.interventionCooldownSec > 0) {
      this.interventionCooldownSec = Math.max(0, this.interventionCooldownSec - subDt);
    }
    if (this.activeChallenge && this.challengeElapsed < this.activeChallenge.durationSec) {
      this.challengeElapsed = Math.min(this.activeChallenge.durationSec, this.challengeElapsed + subDt);
      if (this.challengeElapsed >= this.activeChallenge.durationSec && !this.lastChallengeCompleted) {
        this.lastChallengeCompleted = true;
        this.eventQueue.emit('challenge_result', 0, 0, 0.9, 'TANTANGAN SELESAI');
      }
    }
    this.envState = evaluateEnvironment(this.simTime, this.config.environment);

    // Live Event Director (active in challenges or when directorEnabled in sandbox)
    const directorOn = Boolean(this.activeChallenge || this.config.directorEnabled);
    const dirAction = this.eventDirector.step(subDt, directorOn, this.compiledTopology.armOrder, this.rng);
    if (dirAction) {
      this.eventQueue.emit('director_event', 0, 0, 0.85, dirAction.event.label);
      if (dirAction.kind === 'emergency_convoy') {
        this.spawnEmergencyVehicle(dirAction.armId, 'ambulance');
        this.spawnEmergencyVehicle(undefined, 'fire');
      } else if (dirAction.kind === 'truck_breakdown') {
        const inc = this.incidents.triggerBreakdown(this.vehicles, dirAction.armId);
        if (inc) {
          this.eventQueue.emit('director_event', inc.x, inc.y, 0.75, 'Truk Mogok!', inc.id, inc.vehicleIds[0]);
        }
      }
    }
    if (this.eventDirector.isDownpourForced()) {
      this.envState.weather = WEATHER_PROFILES['heavy-rain'];
      this.envState.ambientDarkness = Math.max(this.envState.ambientDarkness, 0.16);
    }

    this.frictionGrid.decay(subDt);
    this.advanceSignals(subDt);
    this.spawnVehicles(subDt);
    this.updateVehicles(subDt);
    this.currentCycleQueueSum += this.countQueue() * subDt;
    this.currentCycleQueueTime += subDt;
  }

  private findPhaseIndexForArm(armId: string): number {
    let fallback = -1;
    for (let i = 0; i < this.phases.length; i++) {
      const perms = this.phases[i].permissions;
      for (let j = 0; j < perms.length; j++) {
        if (perms[j].armId !== armId) continue;
        if (perms[j].movements.includes('straight')) return i;
        if (fallback === -1) fallback = i;
      }
    }
    return fallback;
  }

  private advanceSignals(dt: number): void {
    if (this.signalMode === 'all-red' || this.signalMode === 'flash-yellow') {
      this.phaseElapsed += dt;
      this.emergencyPreemption = { active: false, armId: null, vehicleId: null };
      return;
    }

    if (this.signalMode === 'hold' && this.holdArmId) {
      this.phaseElapsed += dt;
      this.greenElapsed += dt;
      const holdIdx = this.findPhaseIndexForArm(this.holdArmId);
      if (holdIdx !== -1 && holdIdx !== this.activePhaseIndex) {
        this.activePhaseIndex = holdIdx;
        this.activeColor = 'green';
        this.isAllRed = false;
      }
      this.phaseRemaining = Math.max(5, this.phaseRemaining);
      return;
    }

    this.phaseRemaining -= dt;
    this.phaseElapsed += dt;

    const activePhase = this.phases[this.activePhaseIndex];
    const emInfo = this.config.emergencyEnabled !== false ? findEmergencyArm(this.vehicles) : null;
    const preemptArm = emInfo?.armId ?? this.forcedEmergencyArm;
    if (emInfo) {
      this.emergencyPreemption = {
        active: true,
        armId: emInfo.armId,
        vehicleId: emInfo.vehicleId,
        kind: emInfo.kind,
        etaSec: emInfo.etaSec,
      };
    } else if (this.forcedEmergencyArm) {
      this.emergencyPreemption = {
        active: true,
        armId: this.forcedEmergencyArm,
        vehicleId: null,
      };
    } else {
      this.emergencyPreemption = { active: false, armId: null, vehicleId: null };
    }

    const activeServesPreempt =
      preemptArm !== null &&
      Boolean(
        activePhase?.permissions.some(
          (p) => p.armId === preemptArm && (p.movements.includes('straight') || p.movements.includes('left'))
        )
      );

    if (this.activeColor === 'green') {
      this.greenElapsed += dt;
      let cutEarly = false;

      if (preemptArm !== null && !activeServesPreempt && this.greenElapsed >= 1.5) {
        // Safe emergency/manual preemption: transition via yellow + all-red clearance
        cutEarly = true;
      } else if (preemptArm !== null && activeServesPreempt) {
        // Hold green for emergency vehicle (do not cut short early),
        // strictly capped at the phase's configured maxGreen to prevent permanent starvation.
        cutEarly = false;
        if (this.forcedEmergencyArm === preemptArm) {
          this.forcedEmergencyArm = null;
        }
      } else if (this.config.adaptiveSignal && !this.eventDirector.isSensorBlackout() && this.phaseRemaining > 0) {
        const activeArmsNow = this.getActivePhaseArmSet();
        const midOncomingOvertake = this.vehicles.some(
          (v) => activeArmsNow.has(v.originArm) && v.distanceAlongPath < v.stopLineDist && v.overtakeState && v.overtakeState !== 'none'
        );
        if (!midOncomingOvertake) {
          if (this.isClassic4ArmSplit()) {
            cutEarly = !shouldExtendGreenPhase(this.vehicles, ARM_ORDER[this.activePhaseIndex], this.phaseElapsed, this.config);
          } else {
            cutEarly = !shouldExtendPhaseAdaptive(
              this.vehicles,
              this.phases,
              this.activePhaseIndex,
              this.phaseElapsed,
              this.compiledTopology
            );
          }
        }
      }

      if (this.phaseRemaining > 0 && !cutEarly) {
        return;
      }

      this.activeColor = 'yellow';
      const yDur = activePhase?.yellowDuration ?? this.config.yellowDuration;
      this.phaseRemaining = Math.max(0.5, yDur);
      return;
    }

    if (this.phaseRemaining > 0) return;

    const overflow = this.phaseRemaining;
    const arDur = activePhase?.allRedDuration ?? this.config.allRedDuration;
    if (this.activeColor === 'yellow' && !this.isAllRed && arDur > 0.05) {
      this.activeColor = 'red';
      this.isAllRed = true;
      this.phaseRemaining = arDur + overflow;
      return;
    }

    const finishedPrimaryArmId = activePhase?.permissions[0]?.armId ?? ARM_ORDER[this.activePhaseIndex % 4];
    const finishedArmLegacy = toLegacyArmId(finishedPrimaryArmId);
    const finishedArms = new Set((activePhase?.permissions ?? []).map((p) => p.armId));
    let queueAtEnd = 0;
    for (const aId of finishedArms) queueAtEnd += this.countQueueForArm(aId);

    this.phaseCounter += 1;
    this.currentCycleDuration += this.phaseElapsed;
    this.currentCycleGreenDuration += this.greenElapsed;
    this.phaseHistory.unshift({
      phaseIndex: this.phaseCounter,
      cycleNumber: this.cycleNumber,
      arm: finishedArmLegacy,
      phaseArmIds: Array.from(finishedArms),
      phaseLabel: activePhase?.label,
      greenDuration: Math.round(this.greenElapsed * 10) / 10,
      exitedMotor: this.currentPhaseExited.motor,
      exitedCar: this.currentPhaseExited.car,
      exitedHeavy: this.currentPhaseExited.heavy,
      exitedTotal: this.currentPhaseExited.total,
      queueAtStart: this.currentPhaseStartQueue,
      queueAtEnd,
    });
    if (this.phaseHistory.length > 200) this.phaseHistory.pop();
    this.currentPhaseExited = { motor: 0, car: 0, heavy: 0, total: 0 };

    this.isAllRed = false;
    const preemptPhaseIdx = preemptArm ? this.findPhaseIndexForArm(preemptArm) : -1;
    if (preemptPhaseIdx !== -1) {
      this.activePhaseIndex = preemptPhaseIdx;
      if (this.forcedEmergencyArm === preemptArm) {
        this.forcedEmergencyArm = null;
      }
    } else if (this.config.adaptiveSignal && !this.eventDirector.isSensorBlackout()) {
      this.activePhaseIndex = this.isClassic4ArmSplit()
        ? pickNextArmAdaptive(this.vehicles, this.activePhaseIndex, ARM_ORDER, this.config)
        : pickNextPhaseAdaptive(this.vehicles, this.phases, this.activePhaseIndex, this.compiledTopology);
    } else {
      this.activePhaseIndex = (this.activePhaseIndex + 1) % Math.max(1, this.phases.length);
    }
    this.eventQueue.emit('signal_change', 0, 0, 0.35);

    this.phasesInCycle += 1;
    if (this.phasesInCycle >= Math.max(1, this.phases.length)) {
      const avgQ = this.currentCycleQueueTime > 0 ? this.currentCycleQueueSum / this.currentCycleQueueTime : 0;
      this.cycleHistory.unshift({
        cycleNumber: this.cycleNumber,
        totalDuration: Math.round(this.currentCycleDuration * 10) / 10,
        totalGreenDuration: Math.round(this.currentCycleGreenDuration * 10) / 10,
        exitedMotor: this.currentCycleExited.motor,
        exitedCar: this.currentCycleExited.car,
        exitedHeavy: this.currentCycleExited.heavy,
        exitedTotal: this.currentCycleExited.total,
        avgQueue: Math.round(avgQ * 10) / 10,
      });
      if (this.cycleHistory.length > 60) this.cycleHistory.pop();
      this.cycleNumber += 1;
      this.phasesInCycle = 0;
      this.currentCycleExited = { motor: 0, car: 0, heavy: 0, total: 0 };
      this.currentCycleQueueSum = 0;
      this.currentCycleQueueTime = 0;
      this.currentCycleDuration = 0;
      this.currentCycleGreenDuration = 0;
    }

    const nextPhase = this.phases[this.activePhaseIndex];
    this.activeColor = 'green';
    this.phaseRemaining = this.getPhaseGreenDuration(this.activePhaseIndex) + overflow;
    this.phaseElapsed = 0;
    this.greenElapsed = 0;

    const nextArms = new Set((nextPhase?.permissions ?? []).map((p) => p.armId));
    let startQ = 0;
    for (const aId of nextArms) {
      startQ += this.countQueueForArm(aId);
      const lanes = this.compiledTopology.armsById[aId]?.def.inLanes ?? this.config.lanesPerDirection;
      assignReactionWave(this.vehicles, aId, lanes, this.envState.weather.reactionMult, this.rng);
    }
    this.currentPhaseStartQueue = startQ;
  }

  private spawnVehicles(dt: number): void {
    const env = this.envState;
    const rates: [VehicleClass, number][] = [
      ['motor', this.config.motorRate * env.demandMultiplier * env.classMultipliers.motor],
      ['car', this.config.carRate * env.demandMultiplier * env.classMultipliers.car],
      ['heavy', this.config.heavyRate * env.demandMultiplier * env.classMultipliers.heavy],
    ];
    for (let i = rates.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [rates[i], rates[j]] = [rates[j], rates[i]];
    }
    for (const [cls, rate] of rates) {
      if (rate <= 0) continue;
      this.spawnAccum[cls] += (rate / 60) * dt;
      while (this.spawnAccum[cls] >= 1) {
        if (trySpawnOneInSim(this.makeSpawnCtx(), cls)) this.spawnAccum[cls] -= 1;
        else {
          this.spawnAccum[cls] = Math.min(this.spawnAccum[cls], 2);
          break;
        }
      }
    }

    // Occasional automatic emergency vehicle when enabled (adaptive or challenge modes).
    if (this.config.emergencyEnabled !== false && (this.config.adaptiveSignal || this.activeChallenge !== null) && this.vehicles.length > 0) {
      let hasActiveEmergency = false;
      for (let i = 0; i < this.vehicles.length; i++) {
        if (this.vehicles[i].isEmergency) {
          hasActiveEmergency = true;
          break;
        }
      }
      if (!hasActiveEmergency) {
        this.emergencySpawnCooldown -= dt;
        if (this.emergencySpawnCooldown <= 0) {
          const spawned = this.spawnEmergencyVehicle(undefined, this.rng() < 0.7 ? 'ambulance' : 'fire');
          const fastMode = this.activeChallenge?.id === 'emergency-corridor';
          this.emergencySpawnCooldown = spawned ? (fastMode ? 28 + this.rng() * 18 : 140 + this.rng() * 60) : 8.0;
        }
      }
    }
  }

  private getMovementSignal(armId: string, movement: MovementKind, isSlipLane?: boolean): MovementSignalState {
    if (isSlipLane) return 'slip-yield';
    if (this.isAllRed) return 'red';
    const activePhase = this.phases[this.activePhaseIndex];
    if (!activePhase) return 'red';
    for (const perm of activePhase.permissions) {
      if (perm.armId === armId && perm.movements.includes(movement)) {
        if (this.activeColor === 'yellow') return 'yellow';
        return perm.mode === 'protected' ? 'protected-green' : 'permissive-green';
      }
    }
    return 'red';
  }

  private getArmDisplayColor(armId: string): SignalColor {
    if (this.signalMode === 'all-red') return 'red';
    if (this.signalMode === 'flash-yellow') {
      return Math.floor(this.simTime * 1.6) % 2 === 0 ? 'yellow' : 'red';
    }
    if (this.isAllRed) return 'red';
    const activePhase = this.phases[this.activePhaseIndex];
    if (!activePhase) return 'red';
    const hasStraightOrAll = activePhase.permissions.some(
      (p) => p.armId === armId && (p.movements.includes('straight') || p.movements.includes('left'))
    );
    if (hasStraightOrAll) return this.activeColor;
    return 'red';
  }

  private getArmRightArrowColor(armId: string): SignalColor | undefined {
    const usesProtectedRight = this.phases.some((ph) =>
      ph.permissions.some((p) => p.armId === armId && p.movements.includes('right') && !p.movements.includes('straight'))
    );
    if (!usesProtectedRight) return undefined;
    if (this.signalMode === 'all-red') return 'red';
    if (this.signalMode === 'flash-yellow') {
      return Math.floor(this.simTime * 1.6) % 2 === 0 ? 'yellow' : 'red';
    }
    if (this.isAllRed) return 'red';
    const activePhase = this.phases[this.activePhaseIndex];
    if (!activePhase) return 'red';
    const hasRight = activePhase.permissions.some((p) => p.armId === armId && p.movements.includes('right'));
    return hasRight ? this.activeColor : 'red';
  }

  private getActivePhaseArmSet(): Set<string> {
    const s = new Set<string>();
    const ph = this.phases[this.activePhaseIndex];
    if (ph) {
      for (const p of ph.permissions) s.add(p.armId);
    }
    return s;
  }

  /**
   * Checks if the intersection box is occupied by vehicles from arms NOT participating in the same active phase.
   * This allows 2-phase simultaneous N+S / E+W movements without deadlocking each other!
   */
  private findOccupiedBoxBlockerId(armId: string): number | undefined {
    const activeArms = this.getActivePhaseArmSet();
    const myArmInActivePhase = activeArms.has(armId) && !this.isAllRed;
    for (const other of this.vehicles) {
      if (other.originArm === armId || other.isSlipLane || other.isUTurn) continue;
      if (myArmInActivePhase && activeArms.has(other.originArm)) continue;
      if (other.distanceAlongPath > other.exitLineDist - 1.5 && other.speed >= 2.0) continue;
      if (
        other.distanceAlongPath + other.length * 0.5 > other.stopLineDist + 0.5 &&
        other.distanceAlongPath - other.length * 0.5 < other.exitLineDist - 0.5
      ) {
        return other.id;
      }
    }
    return undefined;
  }

  private isBoxOccupiedByConflictingArm(armId: string): boolean {
    return this.findOccupiedBoxBlockerId(armId) !== undefined;
  }

  private hasLeftTurnMergeConflict(v: SimVehicle, ltorGapMult = 1.0): boolean {
    for (const other of this.vehicles) {
      if (other.id === v.id) continue;
      if (other.originArm === v.originArm) {
        if (
          other.laneIndex === v.laneIndex &&
          other.distanceAlongPath > v.distanceAlongPath &&
          other.distanceAlongPath < other.stopLineDist + 6.0
        ) {
          return true;
        }
        continue;
      }
      if (other.destArm !== v.destArm) continue;
      const inOrExitingMergeZone =
        other.distanceAlongPath + other.length * 0.5 > other.stopLineDist - 2.0 &&
        other.distanceAlongPath - other.length * 0.5 < other.exitLineDist + 4.0;
      if (inOrExitingMergeZone) return true;
      const otherSig = this.getMovementSignal(other.originArm, other.turn, other.isSlipLane);
      if (otherSig !== 'red' && other.distanceAlongPath < other.stopLineDist) {
        const otherDistToStop = other.stopLineDist - (other.distanceAlongPath + other.length * 0.5);
        const gapHorizonSec = (v.speed < 2.2 ? 3.2 : 1.8) * ltorGapMult;
        const minMergeDist = (v.speed < 2.2 ? 14.0 : 8.0) * ltorGapMult;
        if (otherDistToStop < Math.max(minMergeDist, other.speed * gapHorizonSec)) return true;
      }
    }
    return false;
  }

  private applyMotorcycleSeepage(
    v: SimVehicle,
    lw: number,
    roadW: number,
    desiredV: number,
    nearestGap: number,
    blockingLeader: SimVehicle | null,
    hasPhysicalMedian: boolean,
    discipline: DisciplineParams,
    light: SignalColor
  ): boolean {
    if (v.isReversing) return false;
    if (v.overtakeState && v.overtakeState !== 'none') return false;
    if (v.isSlipLane || v.isUTurn) return false;

    const armGeom = this.compiledTopology.armsById[v.originArm];
    if (!armGeom) return false;

    const res = evaluateMotorcycleCorridorTarget({
      v,
      vehicles: this.vehicles,
      config: this.config,
      topology: this.compiledTopology,
      armGeom,
      lw,
      roadW,
      light,
      desiredV,
      nearestGap,
      blockingLeader,
      weather: this.envState.weather,
      ambientDarkness: this.envState.ambientDarkness,
      hasPhysicalMedian,
      discipline,
    });
    if (!res) return false;

    const armLw = armGeom.def.inLaneWidths[v.laneIndex] ?? lw;
    const laneCenters = armGeom.inLaneCenters;
    if (res.targetLane !== v.laneIndex && v.turn === 'straight' && armGeom.def.inLanes >= 2) {
      const old = v.laneIndex;
      const nextCompiled = this.compiledTopology.pathLookup[v.originArm]?.[v.turn]?.[res.targetLane];
      if (nextCompiled) {
        const oldCenter = laneCenters[old] ?? getGlobalLat(old, 0, armLw);
        const newCenter = laneCenters[res.targetLane] ?? getGlobalLat(res.targetLane, 0, armLw);
        v.laneIndex = res.targetLane;
        v.destLaneIndex = nextCompiled.destLane;
        v.pathKey = nextCompiled.key;
        v.compiledPath = nextCompiled;
        v.path = makeVehiclePathWrapper(nextCompiled);
        v.stopLineDist = nextCompiled.stopLineDist;
        v.exitLineDist = nextCompiled.exitLineDist;
        v.totalPathLength = nextCompiled.totalPathLength;
        v.lateralOffset += oldCenter - newCenter;
        v.laneChangeDir = res.targetLane > old ? 'left' : 'right';
      }
    }

    const activeCenter = laneCenters[v.laneIndex] ?? getGlobalLat(v.laneIndex, 0, armLw);
    let desiredGlobalLat = res.targetGlobalLat;

    // #5 Motorcycle Swarm Momentum: trail a moving/launching lead bike carving a nearby gap
    v.swarmLeaderId = undefined;
    if (v.distanceAlongPath < v.stopLineDist - 2.0 && (light === 'green' || nearestGap > 2.2)) {
      let bestLead: SimVehicle | null = null;
      let bestFwd = 8.0;
      const nearbySwarm = this.queryBufA;
      for (let i = 0; i < nearbySwarm.length; i++) {
        const o = nearbySwarm[i];
        if (o.id === v.id || o.vClass !== 'motor' || o.originArm !== v.originArm) continue;
        const fwd = o.distanceAlongPath - v.distanceAlongPath;
        if (fwd < 1.5 || fwd >= bestFwd) continue;
        const oCenter = laneCenters[o.laneIndex] ?? getGlobalLat(o.laneIndex, 0, armLw);
        const oGlobal = oCenter + o.lateralOffset;
        if (Math.abs(oGlobal - desiredGlobalLat) < 1.35 && (o.speed >= 1.2 || light === 'green')) {
          bestFwd = fwd;
          bestLead = o;
        }
      }
      if (bestLead) {
        const lCenter = laneCenters[bestLead.laneIndex] ?? getGlobalLat(bestLead.laneIndex, 0, armLw);
        const lGlobal = lCenter + bestLead.lateralOffset;
        desiredGlobalLat = desiredGlobalLat * 0.55 + lGlobal * 0.45;
        v.swarmLeaderId = bestLead.id;
        if (light === 'green' && v.reactionTimer > 0.08) {
          v.reactionTimer = Math.max(0.05, v.reactionTimer * 0.6);
        }
      }
    }

    // #6 Motorcycle Shoulder Sneak: under dense slow queues, low-discipline/ojol/courier motors
    // borrow outer curb edge (+0.45m) then zipper back inside before the stop line/zebra cross
    const armQueue = this.armQueueCache[v.originArm] ?? 0;
    const sneakTraits = getDriverTraits(v);
    const eligibleSneak =
      armGeom.inWidth >= 3.2 &&
      armQueue >= 8 &&
      v.speed < 1.5 &&
      v.distanceAlongPath > 8.0 &&
      v.distanceAlongPath < v.stopLineDist - 8.5 &&
      discipline.discipline < 0.72 &&
      (sneakTraits.archetype === 'hurried' ||
        sneakTraits.archetype === 'courier' ||
        v.microClass === 'ojol');
    if (eligibleSneak) {
      const curbMax = armGeom.halfMedian + armGeom.inWidth + 0.35;
      desiredGlobalLat = Math.max(desiredGlobalLat, curbMax - effClearanceWidth(v) * 0.5);
      v.shoulderSneakActive = true;
    } else {
      v.shoulderSneakActive = false;
    }

    v.targetLateralOffset = desiredGlobalLat - activeCenter;
    v.crossingMarking = res.crossingMarking;
    v.stagingAngle = res.stagingAngle;
    return res.isRhkPacking;
  }

  /**
   * #10 Active Horn Domino Chain Reaction: wakes attention-drifted leaders on green,
   * propagates up to 3 vehicles ahead along the same arm with per-archetype reactions
   * (defensive yields/moves, hurried/frustrated may briefly stubborn-delay or honk back).
   */
  private emitHornStimulus(sender: SimVehicle): void {
    // Global audio/event rate guard so dense jams never emit excessive horn spam
    if (this.simTime - this.lastHornEmitTime < 1.0) return;
    this.lastHornEmitTime = this.simTime;
    const cosH = Math.cos(sender.heading);
    const sinH = Math.sin(sender.heading);
    const nearby = this.spatialHash.queryRadius(sender.x, sender.y, 26, this.queryBufB);
    const hits: { target: SimVehicle; fwd: number }[] = [];
    for (let i = 0; i < nearby.length; i++) {
      const target = nearby[i];
      if (target.id === sender.id || target.inIncidentId !== undefined) continue;
      const dx = target.x - sender.x;
      const dy = target.y - sender.y;
      const fwd = dx * cosH + dy * sinH;
      if (fwd < 0.2 || fwd > 24.0) continue;
      const lat = Math.abs(-dx * sinH + dy * cosH);
      if (lat > 3.2) continue;
      hits.push({ target, fwd });
    }
    hits.sort((a, b) => a.fwd - b.fwd);
    const maxChain = Math.min(3, hits.length);
    for (let i = 0; i < maxChain; i++) {
      const { target } = hits[i];
      const atten = 1 - i * 0.28;
      const tTraits = getDriverTraits(target);
      if (target.reactionTimer > 0.05) {
        target.reactionTimer = Math.max(0, target.reactionTimer * (0.2 + i * 0.15));
      }
      if (target.originArm === sender.originArm && target.speed < sender.speed + 2.5) {
        target.tailgatePressure = Math.min(1, (target.tailgatePressure ?? 0) + 0.35 * atten);
        target.frustration = Math.min(1, (target.frustration ?? 0) + 0.08 * atten * tTraits.frustrationGrowMult);
        if (tTraits.hornYieldSens >= 0.45 && target.vClass !== 'heavy' && !target.isReversing) {
          // Persistent horn yield channel so ambient lateral control cannot wipe it next tick
          target.hornYieldOffset = Math.min(0.65, (target.hornYieldOffset ?? 0) + 0.28 * tTraits.hornYieldSens * atten);
          target.hornYieldTimer = 1.4 + this.rng() * 0.8;
        } else if (
          i === 0 &&
          (tTraits.archetype === 'hurried' || tTraits.archetype === 'courier') &&
          (target.frustration ?? 0) > 0.65 &&
          (target.hornCooldown ?? 0) <= 0 &&
          (target.hornChainTimer ?? 0) <= 0
        ) {
          // Aggressive driver honks back briefly / hesitates in stubbornness
          target.hornChainTimer = 0.45 + this.rng() * 0.45;
          target.hesitationTimer = Math.max(target.hesitationTimer ?? 0, 0.22);
        }
      }
    }
    this.eventQueue.emit('horn', sender.x, sender.y, 0.58, undefined, undefined, sender.id);
  }

  /**
   * Active High-Beam Flash Stimulus: signals intent during overtake or intersection negotiation.
   */
  private emitFlashStimulus(sender: SimVehicle): void {
    sender.flashActiveTimer = 0.45;
    const cosH = Math.cos(sender.heading);
    const sinH = Math.sin(sender.heading);
    const nearby = this.spatialHash.queryRadius(sender.x, sender.y, 24, this.queryBufB);
    for (let i = 0; i < nearby.length; i++) {
      const target = nearby[i];
      if (target.id === sender.id || target.inIncidentId !== undefined) continue;
      const dx = target.x - sender.x;
      const dy = target.y - sender.y;
      const fwd = dx * cosH + dy * sinH;
      if (fwd < 1.0 || fwd > 22.0) continue;
      const lat = Math.abs(-dx * sinH + dy * cosH);
      if (lat > 4.2) continue;
      const tTraits = getDriverTraits(target);
      if (tTraits.hornYieldSens >= 0.55) {
        target.cautionTimer = Math.max(target.cautionTimer ?? 0, 1.4);
      }
    }
  }

  private shouldStopForYellow(
    v: SimVehicle,
    distToStop: number,
    blockingLeader: SimVehicle | null,
    physicalGap: number,
    discipline: DisciplineParams
  ): boolean {
    if (v.yellowCommitted) return false;
    const weather = this.envState.weather;
    const traits = getDriverTraits(v);
    const effComfortDecel = Math.max(
      0.8,
      v.comfortDecel * traits.comfortDecelMult * weather.comfortDecelMult
    );
    const tailgate = v.tailgatePressure ?? 0;

    // Ide #11: Yellow/Red Runner Contagion (when discipline < 0.65 and close leader within 8m is running)
    const leaderRunning =
      discipline.discipline < 0.65 &&
      traits.runnerContagionSens > 0 &&
      blockingLeader !== null &&
      blockingLeader.originArm === v.originArm &&
      physicalGap < 8.0 &&
      Boolean(blockingLeader.yellowCommitted || blockingLeader.willRunRed) &&
      blockingLeader.speed > 2.5;
    const contagionBoost = leaderRunning ? 1 + 0.35 * traits.runnerContagionSens : 1.0;
    const commitBias = traits.yellowCommitBias * contagionBoost;

    const dynamicFrustRun =
      (v.frustration ?? 0) >= 0.58 &&
      traits.riskTolerance >= 0.45 &&
      weather.friction >= 0.72 &&
      distToStop < 24.0 * Math.min(1.3, commitBias);
    const tailgatePush =
      v.vClass !== 'heavy' &&
      tailgate > 0.58 &&
      distToStop < 19.0 &&
      v.speed > 5.0 &&
      weather.friction >= 0.72 &&
      traits.riskTolerance >= 0.3;

    if ((v.willRunRed || dynamicFrustRun) && ((distToStop < 44.0 && v.speed > 1.5) || distToStop < 12.0)) {
      v.yellowCommitted = true;
      return false;
    }
    if (tailgatePush) {
      v.yellowCommitted = true;
      return false;
    }
    if (
      commitBias >= 0.92 &&
      (v.vClass !== 'heavy' || traits.archetype === 'logistics') &&
      distToStop < v.speed * (this.phaseRemaining + 0.45 * commitBias)
    ) {
      v.yellowCommitted = true;
      return false;
    }
    if (
      leaderRunning &&
      traits.runnerContagionSens >= 0.3 &&
      weather.friction >= 0.72 &&
      distToStop < 16.0 * (0.7 + 0.5 * traits.runnerContagionSens) &&
      v.speed > 3.5
    ) {
      v.yellowCommitted = true;
      return false;
    }
    const reactTime = 0.8 * traits.reactionScale * weather.reactionMult;
    const brakeMult = Math.max(0.75, Math.min(1.28, 1.32 - 0.34 * commitBias));
    const comfortableStopDist =
      v.speed * reactTime + (v.speed * v.speed) / (2 * effComfortDecel * brakeMult);
    if (distToStop < comfortableStopDist * (0.76 + 0.14 * commitBias)) {
      v.yellowCommitted = true;
      return false;
    }
    return distToStop >= comfortableStopDist;
  }

  private updateVehicles(dt: number): void {
    // Rebuild 2D spatial hash once per fixed step for fast 360° & bidirectional perception
    this.spatialHash.rebuild(this.vehicles);
    this.boxReservation.beginTick(this.simTime);

    const lwDefault = getLaneWidth(this.config);
    const roadWDefault = getEffectiveRoadWidth(this.config);
    const weather = this.envState.weather;
    const discipline = computeDisciplineParams(this.config.driverDiscipline);
    const yellowBoxEnabled = Boolean(this.config.yellowBoxEnabled || this.compiledTopology.topology.yellowBoxEnabled);
    const activeArmSet = this.getActivePhaseArmSet();
    const crossArmYellowSoon = this.activeColor === 'yellow' && !this.isAllRed && this.phaseRemaining <= 1.2;

    // Step world-agent systems (pedestrians, side friction, incidents/TTC)
    const armOrder = this.compiledTopology.armOrder;
    this.worldAgentAccumDt += dt;
    if (
      this.worldAgentAccumDt >= 0.049 ||
      this.config.pedestriansEnabled === false ||
      this.config.sideFrictionEnabled === false
    ) {
      for (let i = 0; i < armOrder.length; i++) {
        const aId = armOrder[i];
        this.armColorsScratch[aId] = this.getArmDisplayColor(aId);
      }
      this.pedestrians.step(
        this.worldAgentAccumDt,
        this.simTime,
        this.compiledTopology,
        this.armColorsScratch,
        discipline.discipline,
        false,
        this.rng,
        this.vehicles
      );
      this.sideFriction.step(
        this.worldAgentAccumDt,
        this.compiledTopology,
        this.config.sideFrictionEnabled !== false,
        this.rng
      );
      this.worldAgentAccumDt = 0;
    }
    this.incAccumDt += dt;
    let hadHazardThisTick = false;
    if (this.incAccumDt >= 0.049 || this.config.incidentsEnabled === false) {
      const incRes = this.incidents.step(
        this.incAccumDt,
        this.vehicles,
        this.spatialHash,
        discipline.discipline,
        this.config.incidentsEnabled !== false,
        this.queryBufB,
        (_a, _b, inc, contact) => {
          hadHazardThisTick = true;
          this.eventQueue.emit(
            'collision',
            contact.x,
            contact.y,
            Math.min(1, Math.max(0.45, contact.impactSpeed / 8.0)),
            'TABRAKAN!',
            contact.impactSpeed,
            inc.vehicleIds[0]
          );
          if (this.eventDirector.breakCombo()) {
            this.eventQueue.emit('combo_break', contact.x, contact.y, 0.75, 'COMBO PUTUS');
          }
        },
        this.rng,
        (released) => {
          const proj = projectPoseToPathProgress(released, released.path, released.distanceAlongPath);
          const safeDist = Math.max(1.5, Math.min(released.totalPathLength - 1.0, proj.distanceAlongPath));
          const pt = released.path.sample(safeDist);
          released.distanceAlongPath = safeDist;
          released.lateralOffset = 0;
          released.targetLateralOffset = 0;
          released.lateralVelocity = 0;
          released.overtakeState = 'none';
          released.overtakeTargetId = undefined;
          released.laneChangeDir = null;
          released.pendingLaneChangeDir = null;
          released.turnSignalActive = null;
          released.x = pt.x;
          released.y = pt.y;
          released.heading = pt.heading;
          released.vx = 0;
          released.vy = 0;
          released.speed = 0;
          released.impactSpin = 0;
          released.impactTimer = 0;
          released.angularVel = 0;
          released.stuckTimer = 0;
          released.boxWaitTime = 0;
          released.reactionTimer = Math.max(released.reactionTimer ?? 0, 0.25);
        }
      );
      if (incRes.nearMissesThisTick > 0) {
        hadHazardThisTick = true;
        this.eventQueue.emit('near_miss', 0, 0, 0.7, 'NYARIS TABRAK!');
        if (this.eventDirector.breakCombo()) {
          this.eventQueue.emit('combo_break', 0, 0, 0.6, 'COMBO PUTUS');
        }
      }
      this.incAccumDt = 0;
      this.lastMinTtc = incRes.minTtcByVehicle;
    }
    if (this.eventDirector.recordSafeTick(dt, hadHazardThisTick)) {
      const res = this.eventDirector.recordScoreEvent(100, true);
      this.eventQueue.emit('combo_up', 0, 0, 0.75, `+${res.delta} RANTAI AMAN x${res.comboMultiplier.toFixed(1)}`, res.comboCount);
    }

    let anyActiveOncomingOvertaker = false;
    let emergencyVeh: SimVehicle | null = null;
    let activeDropOffs = 0;
    for (const key in this.armQueueCache) {
      this.armQueueCache[key] = 0;
    }
    for (let i = 0; i < this.vehicles.length; i++) {
      const veh = this.vehicles[i];
      const ov = veh.overtakeState;
      if (ov === 'pull_out' || ov === 'passing' || ov === 'merge_back') {
        anyActiveOncomingOvertaker = true;
      }
      if (veh.isEmergency && !veh.hasExitedIntersection && !emergencyVeh) {
        emergencyVeh = veh;
      }
      if (veh.dropOffState && veh.dropOffState !== 'none') {
        activeDropOffs += 1;
      }
      if (veh.distanceAlongPath < veh.stopLineDist && veh.speed < QUEUE_SPEED_THRESHOLD) {
        this.armQueueCache[veh.originArm] = (this.armQueueCache[veh.originArm] ?? 0) + 1;
      }
    }

    // #9 Pak Ogah / Supeltas: activates in Flash mode (flashing amber / signals off)
    const shouldActivatePakOgah = this.signalMode === 'flash-yellow';
    if (shouldActivatePakOgah) {
      this.pakOgah.active = true;
      this.pakOgah.x = 0.0;
      this.pakOgah.y = 0.0;
      this.pakOgah.wavePhase += dt * 4.8;
      this.pakOgah.phaseTimer += dt;
      const limit = this.pakOgah.switching ? 1.2 : 6.0;
      if (this.pakOgah.phaseTimer >= limit) {
        this.pakOgah.phaseTimer = 0;
        if (this.pakOgah.switching) {
          this.pakOgah.switching = false;
          this.pakOgah.allowAxis = this.pakOgah.allowAxis === 'NS' ? 'EW' : 'NS';
        } else {
          this.pakOgah.switching = true;
        }
      }
    } else {
      this.pakOgah.active = false;
      this.pakOgah.phaseTimer = 0;
      this.pakOgah.switching = false;
    }

    const decisions: {
      v: SimVehicle;
      nextSpeed: number;
      nextLat: number;
      nextLatVel: number;
      nextSteerAngle: number;
      physicalGap: number;
      physicalLeadSpeed: number;
      hasBlockingLeader: boolean;
      sameArmBlocked: boolean;
      nearestRearGap: number;
      nextCrossingMarking: boolean;
      clampToStopLine: boolean;
      stopLineClampDist: number;
    }[] = [];

    for (const v of this.vehicles) {
      v.ttcMin = this.lastMinTtc.get(v.id);
      if (v.inIncidentId !== undefined) {
        // Keep v.speed intact while sliding so IncidentSystem owns post-collision deceleration
        if ((v.impactTimer ?? 0) <= 0) {
          v.speed = 0;
          v.lateralVelocity = 0;
        }
        v.lockReason = 'Insiden Aktif';
        v.blockerId = v.inIncidentId;
        this.boxReservation.releaseVehicle(v.id);
        decisions.push({
          v,
          nextSpeed: 0,
          nextLat: v.lateralOffset,
          nextLatVel: 0,
          nextSteerAngle: 0,
          physicalGap: 0,
          physicalLeadSpeed: 0,
          hasBlockingLeader: false,
          sameArmBlocked: false,
          nearestRearGap: 0,
          nextCrossingMarking: Boolean(v.crossingMarking),
          clampToStopLine: false,
          stopLineClampDist: v.stopLineDist,
        });
        continue;
      }

      if (v.reactionTimer > 0) v.reactionTimer = Math.max(0, v.reactionTimer - (v.isConnected ? dt * 4.0 : dt));
      if (v.laneChangeCooldown && v.laneChangeCooldown > 0) {
        v.laneChangeCooldown = Math.max(0, v.laneChangeCooldown - dt);
      }
      if (v.reverseCooldown && v.reverseCooldown > 0) {
        v.reverseCooldown = Math.max(0, v.reverseCooldown - dt);
      }
      if (v.cautionTimer && v.cautionTimer > 0) {
        v.cautionTimer = Math.max(0, v.cautionTimer - dt);
      }
      if (v.hornCooldown && v.hornCooldown > 0) {
        v.hornCooldown = Math.max(0, v.hornCooldown - dt);
      }
      if (v.flashActiveTimer && v.flashActiveTimer > 0) {
        v.flashActiveTimer = Math.max(0, v.flashActiveTimer - dt);
      }
      if (v.hesitationTimer && v.hesitationTimer > 0) {
        v.hesitationTimer = Math.max(0, v.hesitationTimer - dt);
      }
      if (v.startleCooldown && v.startleCooldown > 0) {
        v.startleCooldown = Math.max(0, v.startleCooldown - dt);
      }
      if (v.hornChainTimer && v.hornChainTimer > 0) {
        v.hornChainTimer = Math.max(0, v.hornChainTimer - dt);
        if (v.hornChainTimer <= 0 && (v.hornCooldown ?? 0) <= 0) {
          this.emitHornStimulus(v);
          v.hornCooldown = 3.2;
        }
      }
      if (v.ojolPauseTimer && v.ojolPauseTimer > 0) {
        v.ojolPauseTimer = Math.max(0, v.ojolPauseTimer - dt);
      }
      if (v.stickyBlinkerTimer && v.stickyBlinkerTimer > 0) {
        v.stickyBlinkerTimer = Math.max(0, v.stickyBlinkerTimer - dt);
      }
      if (v.hornYieldTimer && v.hornYieldTimer > 0) {
        v.hornYieldTimer = Math.max(0, v.hornYieldTimer - dt);
        if (v.hornYieldTimer <= 0) {
          v.hornYieldOffset = 0;
        }
      } else if (v.hornYieldOffset) {
        v.hornYieldOffset *= Math.max(0, 1 - 3.5 * dt);
        if (Math.abs(v.hornYieldOffset) < 0.005) v.hornYieldOffset = 0;
      }
      // Gentle Ornstein-Uhlenbeck human steering wander while cruising straight
      if (v.speed > 2.2 && !v.isReversing && !v.hasExitedIntersection && v.turn === 'straight') {
        v.wanderTimer = (v.wanderTimer ?? 0) - dt;
        if ((v.wanderTimer ?? 0) <= 0) {
          v.wanderTimer = 1.8 + this.rng() * 2.4;
          const amp = v.vClass === 'motor' ? 0.14 : v.vClass === 'heavy' ? 0.07 : 0.11;
          v.wanderTarget = (this.rng() * 2 - 1) * amp;
        }
        const wt = v.wanderTarget ?? 0;
        v.wanderOffset = (v.wanderOffset ?? 0) + (wt - (v.wanderOffset ?? 0)) * Math.min(1, dt * 1.4);
      } else if (v.wanderOffset) {
        v.wanderOffset *= Math.max(0, 1 - 4.0 * dt);
        if (Math.abs(v.wanderOffset) < 0.003) v.wanderOffset = 0;
      }
      // #4 Startle Response & proportional over-braking when TTC suddenly drops below 1.35s
      if (
        !v.isReversing &&
        !v.isEmergency &&
        !v.isPlayerControlled &&
        v.ttcMin !== undefined &&
        v.ttcMin < 1.35 &&
        v.speed > 3.2 &&
        (v.startleCooldown ?? 0) <= 0 &&
        (v.startleTimer ?? 0) <= 0
      ) {
        const dur = 0.72 + this.rng() * 0.36;
        v.startleDuration = dur;
        v.startleTimer = dur;
        v.startlePhase = 1; // 1=dead-time, 2=over-brake, 3=hesitate
        v.startleCooldown = 6.0;
      }
      if ((v.startleTimer ?? 0) > 0) {
        v.startleTimer = Math.max(0, (v.startleTimer ?? 0) - dt);
        const dur = Math.max(0.2, v.startleDuration ?? 0.85);
        const frac = 1 - (v.startleTimer ?? 0) / dur;
        if (frac < 0.22) v.startlePhase = 1;
        else if (frac < 0.62) v.startlePhase = 2;
        else v.startlePhase = 3;
      } else {
        v.startlePhase = 0;
      }

      const wasBrakingHard = Boolean(v.brakingHard);
      const wasAbortOvertake = v.overtakeState === 'abort';
      const wasReversing = Boolean(v.isReversing);

      const armGeom = this.compiledTopology.armsById[v.originArm];
      const lw = armGeom?.def.inLaneWidths[v.laneIndex] ?? lwDefault;
      const roadW = armGeom?.inWidth ?? roadWDefault;
      const widthSpeedFactor = Math.max(0.84, Math.min(1.08, 0.84 + (lw - 2.8) * 0.1714));
      const widthHeadwayFactor = Math.max(0.92, Math.min(1.18, 1.18 - (lw - 2.8) * 0.1857));

      const movSig = this.getMovementSignal(v.originArm, v.turn, v.isSlipLane);
      const light: SignalColor =
        movSig === 'protected-green' || movSig === 'permissive-green' || movSig === 'slip-yield'
          ? 'green'
          : movSig === 'yellow'
            ? 'yellow'
            : 'red';
      const frontBumper = v.distanceAlongPath + v.length * 0.5;
      const vTraits = getDriverTraits(v);
      const armMotorBox = armGeom ? armGeom.def.motorBoxEnabled : this.config.motorBoxEnabled;
      const armLTOR = armGeom ? armGeom.def.leftTurnOnRed : this.config.leftTurnOnRed;
      const rhkStopDist = v.stopLineDist - 3.5;
      const creepBonus = !armMotorBox && v.stopCreepMeters ? v.stopCreepMeters : 0;
      const stopSetback = creepBonus > 0 ? 0 : 0.25;
      // Ide #6: Dynamic countdown pre-launch creep (last 3.5s of red / cross-yellow)
      const isAboutToTurnGreen =
        light === 'red' &&
        !activeArmSet.has(v.originArm) &&
        (crossArmYellowSoon || (this.isAllRed && this.phaseRemaining <= 1.8));
      const dynamicPreCreep =
        isAboutToTurnGreen &&
        !v.isSlipLane &&
        !v.isUTurn &&
        v.distanceAlongPath < v.stopLineDist &&
        vTraits.earlyStartPropensity >= 0.14
          ? Math.min(1.15, (0.35 + vTraits.earlyStartPropensity * 1.1) * (1 - Math.min(1, Math.max(0, this.phaseRemaining) / 3.5)))
          : 0;
      // Organic RHK forward/back stagger for packed motorcycles (no robotic flat line)
      const rhkStagger =
        v.vClass === 'motor' && armMotorBox && !v.isSlipLane
          ? (v.rhkStagger ?? (v.rhkStagger = (((v.id * 97) % 100) / 100 - 0.5) * 0.5))
          : 0;
      const effectiveStopDist =
        armMotorBox && v.vClass !== 'motor' && !v.isSlipLane && frontBumper <= rhkStopDist + 0.5
          ? rhkStopDist
          : v.stopLineDist + creepBonus + dynamicPreCreep + rhkStagger - stopSetback;
      const distToStop = effectiveStopDist - frontBumper;
      if (
        isAboutToTurnGreen &&
        discipline.discipline < 0.6 &&
        this.isAllRed &&
        this.phaseRemaining <= 0.45 &&
        v.vClass === 'motor' &&
        vTraits.earlyStartPropensity >= 0.35 &&
        distToStop < 4.0 &&
        !this.isBoxOccupiedByConflictingArm(v.originArm)
      ) {
        v.earlyStartActive = true;
      } else if (light === 'green' || !isAboutToTurnGreen) {
        v.earlyStartActive = false;
      }
      if (light === 'green' && frontBumper <= v.stopLineDist + 0.3 + creepBonus) {
        v.yellowCommitted = false;
      }
      if (
        !v.isSlipLane &&
        !v.isUTurn &&
        (light === 'green' || light === 'yellow') &&
        frontBumper > v.stopLineDist + 0.3 + creepBonus &&
        v.speed >= 0.25
      ) {
        v.yellowCommitted = true;
      }

      // 1. Base Desired Speed scaled by driver profile, lane width, & contextual weather adaptation
      const ctxBehavior = computeContextualBehaviorMod(
        vTraits,
        weather,
        this.envState.ambientDarkness
      );

      // Ide #6: Red-light attention drift tracking & cross-yellow RHK launch anticipation
      if (light === 'red' && !v.isSlipLane && !v.isUTurn && v.distanceAlongPath < v.stopLineDist) {
        if (v.speed < QUEUE_SPEED_THRESHOLD) {
          v.redWaitTime = (v.redWaitTime ?? 0) + dt;
        }
        if (
          crossArmYellowSoon &&
          !activeArmSet.has(v.originArm) &&
          v.speed < QUEUE_SPEED_THRESHOLD &&
          distToStop >= -0.3 &&
          distToStop <= 6.5 &&
          vTraits.crossYellowAnticipation >= 0.7
        ) {
          v.rhkAnticipating = true;
        } else if (!crossArmYellowSoon && !this.isAllRed) {
          v.rhkAnticipating = false;
        }
      } else if (light === 'green') {
        v.redWaitTime = 0;
        v.rhkAnticipating = false;
      }

      let desiredV =
        v.maxSpeed *
        v.speedFactor *
        widthSpeedFactor *
        Math.min(1.0, weather.speedMult[v.vClass] * ctxBehavior.speedWeatherGrace);

      // Post-incident cognitive memory speed moderation (-6% while cautionTimer > 0)
      if ((v.cautionTimer ?? 0) > 0) {
        desiredV *= 0.94;
      }

      // Racing-game style curvature lookahead speed cap (brakes BEFORE sharp apexes!)
      const baseDesiredBeforeCurve = desiredV;
      desiredV = computeCurvatureTargetSpeed(v, v.compiledPath, desiredV, weather);
      // Ide #12: Road Surface Micro-Hazards (potholes, puddles, speed bumps)
      const hazardEff = this.microHazards.evaluate(
        v,
        weather,
        this.config.microHazardsEnabled !== false
      );
      v.hazardAvoidOffset = hazardEff.avoidLatOffset;
      v.hazardGripMult = hazardEff.gripMult;
      if (hazardEff.speedCap < desiredV) {
        desiredV = Math.min(desiredV, hazardEff.speedCap);
      }
      this.arbitrator.reset(baseDesiredBeforeCurve);
      if (desiredV < baseDesiredBeforeCurve - 0.15) {
        this.arbitrator.proposeValues('curve-grip', '', Infinity, desiredV, desiredV);
      }

      // 2. Perception via 2D Spatial Hash Grid (2-vehicle lookahead) — fills this.queryBufA once!
      let {
        nearestGap,
        leadSpeed,
        blockingLeader,
        isSqueezingPast,
        secondGap,
        secondLeadSpeed,
        secondLeader,
      } = findBlockingLeader(
        v,
        this.vehicles,
        lw,
        this.compiledTopology,
        this.spatialHash,
        weather,
        this.queryBufA
      );
      v.leaderId = blockingLeader ? blockingLeader.id : undefined;
      const physicalGap = nearestGap;
      const physicalLeadSpeed = leadSpeed;
      const vInsideBox = frontBumper > v.stopLineDist + 0.05 && !v.hasExitedIntersection;
      const myGlobalLatNow = getGlobalLat(v.laneIndex, v.lateralOffset, lw, armGeom?.inLaneCenters);
      const selfOffWrongSide =
        !v.hasExitedIntersection &&
        (!v.overtakeState || v.overtakeState === 'none') &&
        myGlobalLatNow < (armGeom?.halfMedian ?? 0) - 0.15;
      const isOncomingLeader =
        blockingLeader !== null &&
        blockingLeader.destArm === v.originArm &&
        blockingLeader.originArm !== v.originArm;
      const ignoreOncomingLock = selfOffWrongSide && isOncomingLeader && !vInsideBox;
      if (ignoreOncomingLock) {
        v.targetLateralOffset = 0;
      }
      if (blockingLeader !== null && Number.isFinite(nearestGap) && !ignoreOncomingLock) {
        this.arbitrator.proposeValues('leader', '', nearestGap, leadSpeed, Infinity, blockingLeader.id, false);
      }
      const hasBlockingLeader =
        !isSqueezingPast &&
        !ignoreOncomingLock &&
        blockingLeader !== null &&
        ((blockingLeader.originArm === v.originArm &&
          (blockingLeader.laneIndex === v.laneIndex || blockingLeader.turn === v.turn)) ||
          blockingLeader.destArm === v.destArm ||
          Boolean(v.overtakeState && v.overtakeState !== 'none') ||
          Boolean(blockingLeader.overtakeState && blockingLeader.overtakeState !== 'none') ||
          (vInsideBox && blockingLeader.originArm !== v.originArm && blockingLeader.destArm !== v.destArm));

      // Zero-GC single-pass reuse of this.queryBufA for:
      // (a) Straightaway Tailgate Pressure (Ide #9), (b) Defensive Flanking Cushion (Ide #11),
      // and (c) Undivided-Road Oncoming Detection (Ide #13)
      const cosH = Math.cos(v.heading);
      const sinH = Math.sin(v.heading);
      const myEffW = effClearanceWidth(v);
      let maxTailgatePressure = 0;
      let maxFlankingHazard = 0;
      let flankingAwaySign = 0;
      let hasOncomingNear = false;
      const checkFlanking =
        vTraits.flankingCushionMult >= 1.0 &&
        !v.hasExitedIntersection &&
        !v.isSlipLane &&
        !v.isUTurn &&
        v.distanceAlongPath < v.stopLineDist - 2.0;
      const nearbyA = this.queryBufA;

      for (let i = 0; i < nearbyA.length; i++) {
        const other = nearbyA[i];
        if (other.id === v.id) continue;
        const dx = other.x - v.x;
        const dy = other.y - v.y;
        const fwd = dx * cosH + dy * sinH;
        // Outward-left normal in Canvas 2D Y-down is (sinH, -cosH)
        const latSigned = dx * sinH - dy * cosH;
        const absLat = Math.abs(latSigned);

        if (other.originArm === v.originArm) {
          // (a) Tailgate pressure from close same-lane follower
          if (
            !other.isSlipLane &&
            !other.isUTurn &&
            fwd < -0.2 &&
            other.distanceAlongPath < v.distanceAlongPath &&
            absLat <= (myEffW + effClearanceWidth(other)) * 0.5 + 0.65
          ) {
            const rearGap = Math.max(0.2, -fwd - (v.length + other.length) * 0.5);
            if (rearGap < 10.0 && other.speed >= Math.max(1.5, v.speed - 0.5)) {
              const oTraits = getDriverTraits(other);
              const impatience = 0.55 + 0.45 * oTraits.riskTolerance + 0.35 * (other.frustration ?? 0);
              const closingFactor = Math.max(
                0,
                Math.min(1, ((other.speed - Math.max(0, v.speed - 1.8)) / 5.0 + (10.0 - rearGap) / 11.5) * impatience)
              );
              if (closingFactor > maxTailgatePressure) maxTailgatePressure = closingFactor;
            }
          }

          // (b) Defensive flanking cushion beside marking-crossing or overtaking neighbor
          if (
            checkFlanking &&
            absLat > 0.3 &&
            absLat < 1.9 &&
            Math.abs(other.distanceAlongPath - v.distanceAlongPath) < 5.5 &&
            (Boolean(other.crossingMarking) || Boolean(other.overtakeState && other.overtakeState !== 'none'))
          ) {
            const hazard = Math.min(1, (1 - absLat / 1.9) * 0.65 + 0.35);
            if (hazard > maxFlankingHazard) {
              maxFlankingHazard = hazard;
              flankingAwaySign = latSigned > 0 ? -1 : 1;
            }
          }
        } else if (!hasOncomingNear && fwd > -2.0 && fwd < 38.0 && absLat < roadW + 4.0) {
          const dotH = cosH * Math.cos(other.heading) + sinH * Math.sin(other.heading);
          if (dotH < -0.45) {
            hasOncomingNear = true;
          }
        }
      }

      v.tailgatePressure = Math.min(1, maxTailgatePressure);
      v.flankingHazard = maxFlankingHazard;
      if (maxFlankingHazard > 0) {
        desiredV *= 1 - 0.06 * maxFlankingHazard;
      }

      const hasPhysicalMedian = this.config.hasMedian || (armGeom?.def.medianWidth ?? 0) > 0.05;
      const blockedByHeavyAhead =
        blockingLeader !== null && blockingLeader.vClass === 'heavy' && physicalGap < 18.0;
      const mapMod = evaluateMapContextMod(
        v,
        vTraits,
        this.mapContext,
        armGeom,
        hasPhysicalMedian,
        hasOncomingNear,
        blockedByHeavyAhead
      );
      desiredV *= mapMod.zoneSpeedScale;

      // 3. Signal control, LTOR (per-arm!), RHK pocket, Yellow Box Awareness, & Right-of-Way Priority Yielding
      let stoppingForSignal = false;
      let canLTOR = false;
      const wasYielding = Boolean(v.isYielding);
      const wasHoldingYB = Boolean(v.holdingYellowBox);
      v.isYielding = false;
      v.holdingYellowBox = false;
      v.yieldTargetId = undefined;
      if (!v.laneChangeDir && !v.pendingLaneChangeDir && (!v.overtakeState || v.overtakeState === 'none')) {
        v.handshakePartnerId = undefined;
        v.handshakeCounted = false;
      }

      const alreadyInBox =
        v.distanceAlongPath >= v.stopLineDist ||
        (frontBumper > v.stopLineDist + 0.25 && (v.speed >= 0.6 || Boolean(v.yellowCommitted)));

      let stopForYellowFlag = false;
      if (!v.isSlipLane && !v.isUTurn && v.distanceAlongPath < v.stopLineDist && !alreadyInBox) {
        const stopForYellow =
          light === 'yellow' && this.shouldStopForYellow(v, distToStop, blockingLeader, physicalGap, discipline);
        stopForYellowFlag = stopForYellow;
        if (light === 'yellow' && !stopForYellow && v.turn === 'straight') {
          desiredV *= 1.18;
        }
        canLTOR =
          armLTOR &&
          v.turn === 'left' &&
          light === 'red' &&
          !this.isBoxOccupiedByConflictingArm(v.originArm) &&
          !this.hasLeftTurnMergeConflict(v, mapMod.ltorGapMult);
        if (canLTOR && frontBumper > v.stopLineDist + 0.25 && v.speed >= 0.35) {
          v.yellowCommitted = true;
        }
        if (canLTOR && distToStop < 14) {
          const ltorCap = distToStop < 8.0 ? mapMod.ltorSpeedCap : mapMod.ltorSpeedCap * 1.3;
          desiredV = Math.min(desiredV, ltorCap * weather.speedMult[v.vClass]);
        }

        const canRunEarlyRed =
          light === 'red' &&
          this.isAllRed &&
          activeArmSet.has(v.originArm) &&
          Boolean(v.willRunRed || v.yellowCommitted) &&
          distToStop < 8.5 &&
          (v.speed > 2.0 || distToStop < 4.0) &&
          distToStop / Math.max(2.0, v.speed) < this.phaseRemaining &&
          !this.isBoxOccupiedByConflictingArm(v.originArm);

        const effComfortDecel = Math.max(0.8, v.comfortDecel * weather.comfortDecelMult);
        const minBoxHoldDist = (v.speed * v.speed) / (2 * effComfortDecel * 1.4);
        const occupiedBoxBlockerId =
          light === 'green' && distToStop < 16.0 && distToStop >= minBoxHoldDist
            ? this.findOccupiedBoxBlockerId(v.originArm)
            : undefined;
        const holdForOccupiedBox = occupiedBoxBlockerId !== undefined;

        // Yellow Box Junction Awareness (No. 8) + Preventive Space-Time Box Conflict Corridor Check (Phase 2)
        const holdYellowBox =
          light === 'green' &&
          distToStop >= Math.max(0.15, minBoxHoldDist * 0.65) &&
          shouldHoldForYellowBox(v, yellowBoxEnabled, this.vehicles, this.compiledTopology);
        const conflictBlockerId =
          !holdYellowBox &&
          light === 'green' &&
          distToStop >= Math.max(0.15, minBoxHoldDist * 0.65)
            ? findConflictCorridorBlockerId(
                v,
                this.vehicles,
                this.compiledTopology,
                this.spatialHash,
                discipline,
                this.queryBufB
              )
            : undefined;
        const holdConflictCorridor = conflictBlockerId !== undefined;
        if (holdYellowBox) {
          v.holdingYellowBox = true;
        }

        if (
          ((light === 'red' && !canRunEarlyRed && !canLTOR && !v.earlyStartActive) ||
            stopForYellow ||
            holdForOccupiedBox ||
            holdYellowBox ||
            holdConflictCorridor) &&
          distToStop < nearestGap
        ) {
          nearestGap = Math.max(0.1, distToStop);
          leadSpeed = 0;
          stoppingForSignal = true;
          const sigKind = holdYellowBox
            ? 'yellow-box'
            : holdConflictCorridor || holdForOccupiedBox
              ? 'conflict-corridor'
              : stopForYellow
                ? 'signal-yellow'
                : 'signal-red';
          this.arbitrator.proposeValues(
            sigKind,
            '',
            nearestGap,
            0,
            Infinity,
            holdConflictCorridor
              ? conflictBlockerId
              : holdForOccupiedBox
                ? occupiedBoxBlockerId
                : undefined,
            true
          );
          if (holdYellowBox && !wasHoldingYB) {
            this.yellowBoxHoldCount += 1;
            this.archetypeStats[vTraits.archetype].yellowBoxHolds += 1;
          }
        }
      }

      // 3b. World-agent constraints: side friction, incidents, emergency pull-over, & box tile reservations
      let sideFrictionLatClaimed = false;
      let emergencyLatClaimed = false;
      let defensiveLatClaimed = false;
      if (v.distanceAlongPath < v.stopLineDist + 0.5 && !v.isSlipLane) {

        const sfHit = this.sideFriction.findBlockingZone(v, v.lateralOffset, lw, armGeom?.inLaneCenters);
        if (sfHit && !v.isEmergency) {
          const zoneLabel = sfHit.zone.label || 'Hambatan Samping';
          const isHardBarrier = sfHit.zone.kind === 'roadwork';
          const sfCap = isHardBarrier
            ? sfHit.gap < 4.5
              ? 0
              : 3.0
            : sfHit.gap < 6.0
              ? 2.8
              : 4.5;
          // Parked vehicles / roadwork zones trigger smooth partial straddle bypass (0.4..1.25m borrow)
          this.arbitrator.proposeValues(
            'side-friction',
            zoneLabel,
            isHardBarrier ? Math.max(0.2, sfHit.gap) : Infinity,
            0,
            sfCap,
            sfHit.zone.id,
            isHardBarrier
          );
          if (sfHit.suggestShiftDir && !v.laneChangeDir && (!v.overtakeState || v.overtakeState === 'none')) {
            const roadInnerMin = armGeom ? armGeom.halfMedian + effClearanceWidth(v) * 0.5 + 0.15 : -2.0;
            const roadOuterMax = armGeom ? armGeom.halfMedian + armGeom.inWidth - effClearanceWidth(v) * 0.5 - 0.15 : 4.0;
            const laneBase = armGeom?.inLaneCenters[v.laneIndex] ?? getGlobalLat(v.laneIndex, 0, lw);
            // Allow borrowing 0.4..1.25m into adjacent lane/shoulder smoothly when safe
            const maxBorrowLeft = Math.max(0, roadOuterMax - laneBase);
            const maxBorrowRight = Math.max(0, laneBase - roadInnerMin);
            const desiredShift = sfHit.requiredShiftMeters;
            if (sfHit.suggestShiftDir === 'right') {
              const shift = Math.min(Math.max(0.4, desiredShift), maxBorrowRight + (armGeom?.def.medianWidth ? 0 : 0.45));
              v.targetLateralOffset = -shift;
              v.straddleOffset = -shift;
            } else {
              const shift = Math.min(Math.max(0.4, desiredShift), maxBorrowLeft + 0.45);
              v.targetLateralOffset = shift;
              v.straddleOffset = shift;
            }
            sideFrictionLatClaimed = true;
          }
        }
      }

      if (!v.isEmergency) {
        const incHit = this.incidents.findBlockingIncident(v);
        if (incHit) {
          this.arbitrator.proposeValues('incident', incHit.incident.severity === 'breakdown' ? 'Kendaraan Mogok' : 'Insiden Jalan', Math.max(0.15, incHit.gap), 0, incHit.gap < 4 ? 0 : 2.5, incHit.incident.id, true);
          if (incHit.gap < nearestGap) {
            nearestGap = Math.max(0.15, incHit.gap);
            leadSpeed = 0;
          }
        }

        // Emergency corridor pull-over when an ambulance/fire truck approaches behind on same arm
        if (
          emergencyVeh &&
          emergencyVeh.originArm === v.originArm &&
          v.distanceAlongPath < v.stopLineDist + 4.0 &&
          emergencyVeh.distanceAlongPath < v.distanceAlongPath &&
          v.distanceAlongPath - emergencyVeh.distanceAlongPath < 28.0
        ) {
          const availHalf = Math.max(0, (lw - effClearanceWidth(v)) * 0.5 - 0.1);
          if (v.laneIndex === emergencyVeh.laneIndex) {
            v.targetLateralOffset = Math.min(availHalf, Math.max(0.25, availHalf));
            emergencyLatClaimed = true;
          }
          this.arbitrator.proposeValues('emergency-pullover', '', Infinity, desiredV, Math.min(desiredV, 3.2), emergencyVeh.id, false);
        }
      }

      // Box Reservation Manager: always allows vehicles already physically inside the box or emergencies
      if (!v.isSlipLane && !v.isUTurn && !v.hasExitedIntersection && v.distanceAlongPath < v.exitLineDist) {
        const distFromStop = frontBumper - v.stopLineDist;
        const nearOrInBox = distFromStop > -10.0;
        if (nearOrInBox) {
          const prio = v.isEmergency
            ? 1500
            : distFromStop > 0.2
              ? 500 + Math.max(0, v.distanceAlongPath - v.stopLineDist) * 10
              : (v.turn === 'straight' ? 20 : 10) + Math.min(20, v.waitingTime * 0.2);
          const lookahead = v.isEmergency ? 14 : Math.max(4.5, Math.min(12, v.speed * 1.15));
          const resv = this.boxReservation.tryReservePath(
            v.id,
            v.originArm,
            prio,
            v.x,
            v.y,
            v.heading,
            lookahead,
            this.simTime,
            v.speed,
            v.length,
            effClearanceWidth(v),
            distFromStop
          );
          if (!resv.allowed && !v.isEmergency && distFromStop <= 0.2 && (light === 'green' || canLTOR)) {
            const effDecelBox = Math.max(0.8, v.comfortDecel * weather.comfortDecelMult);
            const minHoldBox = (v.speed * v.speed) / (2 * effDecelBox * 1.5);
            if (distToStop >= Math.max(0.15, minHoldBox * 0.5)) {
              // Soft reservation hold: crawl up slowly until close to stop line instead of freezing far away
              const hardHold = distToStop <= 1.6;
              this.arbitrator.proposeValues(
                'box-reservation',
                '',
                Math.max(0.15, distToStop),
                hardHold ? 0 : 1.1,
                hardHold ? 0 : Math.min(2.6, 1.0 + distToStop * 0.25),
                resv.blockerId,
                hardHold
              );
              if (yellowBoxEnabled) {
                v.holdingYellowBox = true;
              }
            }
          }
        }
      } else if (v.hasExitedIntersection) {
        this.boxReservation.releaseVehicle(v.id);
      }

      // 4. Perception Profile, Occlusion Peeking, SVO Courtesy & Right-of-Way Priority Yielding
      const perception = evaluateVehiclePerceptionProfile(
        v,
        blockingLeader,
        weather,
        this.envState.ambientDarkness
      );
      // #11 Wrong Blinker (sein ngaco), Sticky Blinker, & Late/Forget imperfections
      if (!v.laneChangeDir && !v.pendingLaneChangeDir && (!v.overtakeState || v.overtakeState === 'none')) {
        const bMode = v.blinkerBehavior ?? 'normal';
        const effOnsetDist = bMode === 'late' ? Math.min(11.5, vTraits.signalOnsetDist * 0.42) : vTraits.signalOnsetDist;
        const canShowBlinker = bMode !== 'forget' || v.distanceAlongPath >= v.stopLineDist + 0.5;
        const realTurnDir: 'left' | 'right' | null =
          v.turn === 'uturn'
            ? 'right'
            : v.turn === 'left' || v.turn === 'right'
              ? v.turn
              : null;
        if (v.hasExitedIntersection && (v.stickyBlinkerTimer ?? 0) > 0 && realTurnDir) {
          v.turnSignalActive = realTurnDir;
        } else if (
          bMode === 'wrong' &&
          !v.wrongBlinkerDone &&
          realTurnDir &&
          v.distanceAlongPath > v.stopLineDist - 18.0 &&
          v.distanceAlongPath < v.stopLineDist - 5.5
        ) {
          // Intentionally blinks opposite direction before realizing & correcting near stop line
          v.turnSignalActive = realTurnDir === 'left' ? 'right' : 'left';
        } else {
          if (bMode === 'wrong' && v.distanceAlongPath >= v.stopLineDist - 5.5) {
            v.wrongBlinkerDone = true;
          }
          v.turnSignalActive =
            canShowBlinker &&
            v.distanceAlongPath < v.exitLineDist &&
            v.distanceAlongPath > v.stopLineDist - effOnsetDist
              ? realTurnDir
              : null;
        }
      }

      const nearbyConflict = nearbyA;
      const hasSwarmShield =
        v.vClass === 'motor' ? hasMotorSwarmPlatoonShield(v, '', nearbyConflict) : false;

      const peek = evaluateOcclusionPeekingCap(v, nearbyConflict, light, weather, discipline);
      v.occlusionPeekActive = peek.isPeeking;
      if (peek.isPeeking) {
        desiredV = Math.min(desiredV, peek.speedCap);
      }

      const yieldDecision = evaluatePriorityConflictYield(
        v,
        movSig,
        this.compiledTopology,
        this.spatialHash,
        weather,
        discipline,
        this.queryBufB,
        {
          hasSwarmShield,
          gapCautiousMult: perception.gapCautiousMult,
        }
      );
      v.inchingActive = false;
      if (yieldDecision.shouldYield) {
        v.isYielding = true;
        v.yieldTargetId = yieldDecision.targetId;
        v.inchingActive = Boolean(yieldDecision.inching);
        desiredV = Math.min(desiredV, yieldDecision.speedCap * weather.speedMult[v.vClass]);
        this.arbitrator.proposeValues(
          'yield',
          '',
          yieldDecision.yieldGap,
          yieldDecision.inching ? Math.min(0.95, yieldDecision.speedCap) : 0,
          yieldDecision.speedCap * weather.speedMult[v.vClass],
          yieldDecision.targetId,
          !yieldDecision.inching
        );
        if (!yieldDecision.inching && yieldDecision.yieldGap < nearestGap) {
          nearestGap = Math.max(0.1, yieldDecision.yieldGap);
          leadSpeed = 0;
          stoppingForSignal = true;
          if (!wasYielding) {
            this.yieldConflictCount += 1;
          }
        }
      } else {
        const nearbySvo = nearbyA;
        const svoYield = evaluateSvoCourtesyYield(
          v,
          movSig,
          nearbySvo,
          this.compiledTopology,
          weather,
          discipline
        );
        if (svoYield.shouldYield) {
          v.isYielding = true;
          v.yieldTargetId = svoYield.targetId;
          desiredV = Math.min(desiredV, svoYield.speedCap);
          this.arbitrator.proposeValues('yield', '', svoYield.yieldGap, 0, svoYield.speedCap, svoYield.targetId, true);
          if (svoYield.yieldGap < nearestGap) {
            nearestGap = Math.max(0.1, svoYield.yieldGap);
            leadSpeed = 0;
            stoppingForSignal = true;
          }
        }
      }

      // 5. Defensive yielding, Hybrid ORCA predictive 2D collision avoidance & box-clearing urgency
      const vBoxCheck = v.distanceAlongPath + v.length * 0.5 > v.stopLineDist + 0.05 && !v.hasExitedIntersection;
      if (vBoxCheck && (light === 'yellow' || light === 'red') && !v.isYielding) {
        desiredV *= 1.24;
      }

      let orcaEvasiveLatDelta = 0;
      const activeArmGeom =
        v.distanceAlongPath < v.stopLineDist
          ? armGeom
          : this.compiledTopology.armsById[v.destArm];
      const activeLaneIdx =
        v.distanceAlongPath < v.stopLineDist ? v.laneIndex : (v.destLaneIndex ?? 0);
      const myCenterLat =
        v.distanceAlongPath < v.stopLineDist
          ? (armGeom?.inLaneCenters[activeLaneIdx] ?? getGlobalLat(activeLaneIdx, 0, lw))
          : (activeArmGeom?.outLaneCenters[activeLaneIdx] ?? getGlobalLat(activeLaneIdx, 0, lw));
      const roadWidthActive =
        v.distanceAlongPath < v.stopLineDist
          ? (activeArmGeom?.inWidth ?? roadW)
          : (activeArmGeom?.outWidth ?? roadW);
      const activeHalfMed = activeArmGeom?.halfMedian ?? (this.config.hasMedian ? 0.5 : 0);
      const effHalfW = effClearanceWidth(v) * 0.5 + 0.15;
      const inBoxNow = v.distanceAlongPath > v.stopLineDist - 1.0 && !v.hasExitedIntersection;
      const inOncomingNow = Boolean(v.overtakeState && v.overtakeState !== 'none');
      const curGlobalEst = myCenterLat + v.lateralOffset;
      const minGlobalBound = Math.min(
        curGlobalEst,
        inBoxNow || inOncomingNow
          ? Math.min(curGlobalEst - 1.25, activeHalfMed + effHalfW)
          : activeHalfMed > 0.05 || v.vClass === 'heavy'
            ? activeHalfMed + effHalfW
            : 0.25 + effHalfW
      );
      const maxGlobalBound = Math.max(
        curGlobalEst,
        inBoxNow ? curGlobalEst + 1.25 : activeHalfMed + roadWidthActive - effHalfW
      );

      if (!v.isReversing) {
        const nearby2D = nearbyA;
        const pred2D = evaluatePredictiveConflict2D(v, nearby2D, weather, {
          minOffsetDelta: minGlobalBound - curGlobalEst,
          maxOffsetDelta: maxGlobalBound - curGlobalEst,
        });
        if (pred2D.brakeGap < nearestGap) {
          nearestGap = Math.max(0.15, pred2D.brakeGap);
          leadSpeed = Math.min(leadSpeed, pred2D.speedCap);
          desiredV = Math.min(desiredV, pred2D.speedCap);
        }
        orcaEvasiveLatDelta = pred2D.evasiveLatDelta;
      }

      if (anyActiveOncomingOvertaker) {
        const defensive = evaluateDefensiveYieldForOncomingOvertaker(v, this.spatialHash, this.queryBufB);
        if (Number.isFinite(defensive.speedCap)) {
          desiredV = Math.min(desiredV, defensive.speedCap);
          if (defensive.defensiveShiftLeft > 0 && (!v.overtakeState || v.overtakeState === 'none')) {
            const maxShift = Math.max(0, lw * 0.5 - effClearanceWidth(v) * 0.5 - 0.15);
            v.targetLateralOffset = Math.min(maxShift, v.targetLateralOffset + defensive.defensiveShiftLeft * dt * 2.5);
            defensiveLatClaimed = true;
          }
        }
      }

      // 6. Tactical Overtaking: Motor Seepage + MOBIL Lane Change (No. 3) + Oncoming-Lane Overtaking FSM (No. 4)
      if (v.vClass === 'motor' && isSqueezingPast && leadSpeed < 2.5) {
        desiredV = Math.min(desiredV, 4.8 * weather.speedMult.motor);
      }

      if (v.vClass === 'heavy' && !v.isReversing) {
        const wasWide = v.wideSwingState === 'pre_swing' || v.wideSwingState === 'turning';
        const nearbyHeavy = nearbyA;
        const wide = computeHeavyWideTurnTargetOffset(v, armGeom, nearbyHeavy, lw);
        v.wideSwingState = wide.state;
        if (wide.state !== 'none' || wasWide) {
          v.targetLateralOffset = wide.wideOffset;
        }
      }

      // Ide #11 Defensive Flanking Cushion + Ide #10 Soft Straddling + Ide #13 Undivided-road curb/peek + Ide #12 Hazard Dodge
      // Single priority gate: NEVER overwrite higher-priority sideFriction, emergency, defensive, wideSwing, or dropOff shifts!
      const highPriorityLatClaimed =
        sideFrictionLatClaimed ||
        emergencyLatClaimed ||
        defensiveLatClaimed ||
        (v.dropOffState !== undefined && v.dropOffState !== 'none');
      if (
        v.vClass !== 'motor' &&
        !v.isReversing &&
        !v.isSlipLane &&
        !v.isUTurn &&
        !v.laneChangeDir &&
        !highPriorityLatClaimed &&
        (!v.overtakeState || v.overtakeState === 'none') &&
        (v.wideSwingState === undefined || v.wideSwingState === 'none') &&
        v.distanceAlongPath < v.stopLineDist
      ) {
        const straddleExtra = !hasPhysicalMedian && v.speed > 1.5 ? 0.22 : 0.1;
        const availHalf = Math.max(0, (lw - v.width) * 0.5 - 0.12 + straddleExtra);
        const flankShift =
          maxFlankingHazard > 0
            ? flankingAwaySign * Math.min(0.24, 0.16 * maxFlankingHazard * vTraits.flankingCushionMult)
            : 0;
        const hazardShift = v.hazardAvoidOffset ?? 0;
        const hornShift = v.hornYieldOffset ?? 0;
        const desiredSubtleLat =
          distToStop > 5.0
            ? Math.max(-availHalf, Math.min(availHalf, mapMod.undividedLateralShift + flankShift + hazardShift + hornShift))
            : Math.max(-availHalf, Math.min(availHalf, hazardShift * 0.3 + hornShift * 0.5));
        if (Math.abs(desiredSubtleLat) > 1e-3 || Math.abs(v.targetLateralOffset) <= availHalf + 0.05) {
          v.targetLateralOffset = desiredSubtleLat;
        }
      }

      let isRhkPacking = false;
      if (v.vClass === 'motor') {
        isRhkPacking = this.applyMotorcycleSeepage(
          v,
          lw,
          roadW,
          desiredV,
          nearestGap,
          blockingLeader,
          hasPhysicalMedian,
          discipline,
          light
        );
        if ((v.hazardAvoidOffset ?? 0) !== 0 && !isRhkPacking && v.speed > 1.5) {
          v.targetLateralOffset += v.hazardAvoidOffset! * 0.65;
        }
        if ((v.hornYieldOffset ?? 0) !== 0 && !sideFrictionLatClaimed && !emergencyLatClaimed) {
          v.targetLateralOffset += v.hornYieldOffset!;
        }
        // Peel-out: keep angled RHK staging heading briefly while launching so bikes curve naturally into flow
        if (light === 'green' && v.speed > 1.6) {
          v.stagingAngle = (v.stagingAngle ?? 0) * Math.max(0, 1 - 3.2 * dt);
        }
      }

      let didMobilChange = false;
      let didTailgateYield = false;
      const creditOvertakeArch = () => {
        this.archetypeStats[vTraits.archetype].overtakes += 1;
      };
      if (this.config.smartOvertaking !== false) {
        didMobilChange = evaluateMobilLaneChange(
          v,
          this.vehicles,
          this.compiledTopology,
          lw,
          light,
          desiredV,
          nearestGap,
          blockingLeader,
          weather,
          discipline,
          () => {
            this.carOvertakeCount += 1;
            creditOvertakeArch();
          },
          dt,
          () => {
            this.archetypeStats[vTraits.archetype].handshakes += 1;
          }
        );
      }

      if (!didMobilChange && (!v.overtakeState || v.overtakeState === 'none')) {
        didMobilChange = evaluateCourtesyLaneShift(
          v,
          this.vehicles,
          this.compiledTopology,
          lw,
          light,
          desiredV,
          weather,
          discipline,
          v.vClass === 'car'
            ? () => {
              this.carOvertakeCount += 1;
              creditOvertakeArch();
            }
            : undefined,
          () => {
            didTailgateYield = true;
            this.archetypeStats[vTraits.archetype].tailgateYields += 1;
          },
          mapMod.busCurbPull
        );
      }

      if (!didMobilChange && this.config.oncomingOvertaking !== false) {
        const oncomingRes = updateOncomingOvertakeFSM(
          v,
          this.vehicles,
          this.compiledTopology,
          this.spatialHash,
          hasPhysicalMedian,
          light,
          this.phaseRemaining,
          desiredV,
          nearestGap,
          blockingLeader,
          weather,
          discipline,
          dt,
          this.queryBufB,
          () => {
            this.oncomingOvertakeCount += 1;
            creditOvertakeArch();
            this.frictionGrid.recordEvent(v.x, v.y, vTraits.archetype, 1.1);
          }
        );
        desiredV *= oncomingRes.speedBoost;
        if (oncomingRes.forceYieldToOncoming) {
          desiredV = Math.min(desiredV, 4.0);
        }
      }

      // Hold/slow vehicle near stop line ONLY if genuinely across the centerline into oncoming lane so it merges back before box
      const curGlobalLat = getGlobalLat(v.laneIndex, v.lateralOffset, lw, armGeom?.inLaneCenters);
      const stillAcrossCenter = curGlobalLat < (armGeom?.halfMedian ?? 0) - 0.05;
      if (
        !v.isSlipLane &&
        !v.isUTurn &&
        stillAcrossCenter &&
        v.distanceAlongPath < v.stopLineDist &&
        v.distanceAlongPath >= v.stopLineDist - 12.0
      ) {
        desiredV = Math.min(desiredV, 4.2);
        if (v.distanceAlongPath >= v.stopLineDist - 4.0 && (!v.overtakeState || v.overtakeState === 'none')) {
          const stopHoldGap = Math.max(0.1, v.stopLineDist - frontBumper - 0.5);
          if (stopHoldGap < nearestGap) {
            nearestGap = stopHoldGap;
            leadSpeed = 0;
          }
        }
      }

      if (v.laneChangeDir && (!v.overtakeState || v.overtakeState === 'none') && Math.abs(v.lateralOffset - v.targetLateralOffset) < 0.2) {
        v.laneChangeDir = null;
        if (!v.pendingLaneChangeDir && v.turn === 'straight') {
          v.turnSignalActive = null;
        }
      }

      // #12 Dynamic Curb Drop-Off (ojol / taxi ONLY — strictly NO angkot)
      if (
        !v.isEmergency &&
        !v.isReversing &&
        !v.isSlipLane &&
        !v.isUTurn &&
        (v.microClass === 'ojol' || v.microClass === 'taxi')
      ) {
        const dState = v.dropOffState ?? 'none';
        if (
          dState === 'none' &&
          !v.dropOffDone &&
          activeDropOffs < 2 &&
          v.distanceAlongPath > v.stopLineDist - 34.0 &&
          v.distanceAlongPath < v.stopLineDist - 18.0 &&
          v.speed > 1.2 &&
          ((armGeom?.def.inLanes ?? 1) >= 2 || (armGeom?.inWidth ?? 0) >= 3.5) &&
          v.laneIndex === (armGeom?.def.inLanes ?? 1) - 1 &&
          this.rng() < 0.0011 * (v.microClass === 'ojol' ? 1.35 : 1.0)
        ) {
          v.dropOffState = 'pull_in';
          v.dropOffTimer = 2.2 + this.rng() * 1.8;
          activeDropOffs += 1;
        } else if (dState === 'pull_in') {
          const outerEdge = Math.max(0.35, lw * 0.5 - effClearanceWidth(v) * 0.5 + 0.15);
          v.targetLateralOffset = outerEdge;
          v.turnSignalActive = 'left';
          desiredV = Math.min(desiredV, 2.2);
          if (Math.abs(v.lateralOffset - outerEdge) < 0.25 && v.speed < 2.6) {
            v.dropOffState = 'stopped';
          }
        } else if (dState === 'stopped') {
          v.dropOffTimer = Math.max(0, (v.dropOffTimer ?? 0) - dt);
          desiredV = 0;
          if ((v.dropOffTimer ?? 0) <= 0) {
            v.dropOffState = 'pull_out';
            v.turnSignalActive = 'right';
          }
        } else if (dState === 'pull_out') {
          v.targetLateralOffset = 0;
          v.turnSignalActive = 'right';
          desiredV = Math.min(desiredV, 4.0);
          if (Math.abs(v.lateralOffset) < 0.25) {
            v.dropOffState = 'none';
            v.dropOffDone = true;
          }
        }
      }

      // #7 Ojol brief check-phone pause on green launch (1-shot, outside box)
      if (
        v.microClass === 'ojol' &&
        !v.ojolPauseDone &&
        (v.dropOffState ?? 'none') === 'none' &&
        v.distanceAlongPath < v.stopLineDist - 4.0 &&
        light === 'green' &&
        v.speed < 0.5 &&
        this.rng() < 0.008
      ) {
        v.ojolPauseTimer = 0.7 + this.rng() * 0.6;
        v.ojolPauseDone = true;
      }
      if ((v.ojolPauseTimer ?? 0) > 0) {
        desiredV = 0;
      }

      // #8 Last-Second Cut-In: low-discipline vehicle realizes lane shift 12-24m before stop line
      if (
        !v.cutInChecked &&
        !v.isEmergency &&
        !v.isReversing &&
        !v.laneChangeDir &&
        (!v.overtakeState || v.overtakeState === 'none') &&
        (armGeom?.def.inLanes ?? 1) >= 2 &&
        v.distanceAlongPath >= v.stopLineDist - 24.0 &&
        v.distanceAlongPath <= v.stopLineDist - 12.0
      ) {
        v.cutInChecked = true;
        const cutProb = 0.045 * Math.max(0.2, 1.3 - discipline.discipline);
        if (this.rng() < cutProb) {
          const oldLane = v.laneIndex;
          const nextLane = oldLane === 0 ? 1 : oldLane - 1;
          const nextCompiled = this.compiledTopology.pathLookup[v.originArm]?.[v.turn]?.[nextLane];
          if (nextCompiled) {
            const oldCenter = armGeom?.inLaneCenters[oldLane] ?? getGlobalLat(oldLane, 0, lw);
            const newCenter = armGeom?.inLaneCenters[nextLane] ?? getGlobalLat(nextLane, 0, lw);
            const candGlobal = oldCenter + v.lateralOffset;
            const nearbyCut = nearbyA;
            if (isLateralMoveSafeAgainstNeighbors(v, newCenter, candGlobal, lw, armGeom?.inLaneCenters, nearbyCut, dt, 0.25)) {
              v.laneIndex = nextLane;
              v.destLaneIndex = nextCompiled.destLane;
              v.pathKey = nextCompiled.key;
              v.compiledPath = nextCompiled;
              v.path = makeVehiclePathWrapper(nextCompiled);
              v.stopLineDist = nextCompiled.stopLineDist;
              v.exitLineDist = nextCompiled.exitLineDist;
              v.totalPathLength = nextCompiled.totalPathLength;
              v.lateralOffset += oldCenter - newCenter;
              v.targetLateralOffset = 0;
              v.laneChangeDir = nextLane > oldLane ? 'left' : 'right';
              v.turnSignalActive = v.laneChangeDir;
            }
          }
        }
      }

      // #9 Pak Ogah obedience (Flash mode or heavy congestion)
      if (this.pakOgah.active && !v.isEmergency && !v.isSlipLane && !v.isUTurn && v.distanceAlongPath < v.stopLineDist && !alreadyInBox) {
        const myAxis: 'NS' | 'EW' = v.originArm === 'north' || v.originArm === 'south' ? 'NS' : 'EW';
        const obeyProb = 0.62 + 0.30 * discipline.discipline;
        const obeysPakOgah = ((v.id * 37) % 100) / 100 < obeyProb;
        if (obeysPakOgah && (this.pakOgah.switching || this.pakOgah.allowAxis !== myAxis) && distToStop > -0.2 && distToStop < 16.0) {
          if (distToStop < nearestGap) {
            nearestGap = Math.max(0.15, distToStop);
            leadSpeed = 0;
            stoppingForSignal = true;
            this.arbitrator.proposeValues('yield', 'Pak Ogah Tahan', nearestGap, 0, 0, undefined, true);
          }
        }
      }

      // #11 Dual Hazard Lights + early trailing caution for UNEXPECTED hazards only
      // (avoid throttling green-light launches behind normal cars stopped in heavy rain!)
      v.hazardActive =
        Boolean(v.isReversing) ||
        v.overtakeState === 'abort' ||
        v.dropOffState === 'stopped' ||
        v.startlePhase === 2 ||
        (weather.rainIntensity >= 0.6 && v.speed < 1.2 && !v.isEmergency && light !== 'red' && v.distanceAlongPath < v.stopLineDist - 4.0);
      const leaderIsUnexpectedHazard =
        blockingLeader !== null &&
        (blockingLeader.dropOffState === 'stopped' ||
          blockingLeader.inIncidentId !== undefined ||
          blockingLeader.startlePhase === 2 ||
          Boolean(blockingLeader.isReversing));
      if (leaderIsUnexpectedHazard && Number.isFinite(nearestGap) && nearestGap < 16.0) {
        desiredV = Math.min(desiredV, 5.5);
      }

      // #3 Asymmetric Avoidance S-Curve spring-damper for hazard/side-friction dodge
      {
        const rawTargetAvoid = v.hazardAvoidOffset ?? 0;
        const curAvoid = v.avoidSpringOffset ?? 0;
        const curAvoidVel = v.avoidSpringVel ?? 0;
        const omega = vTraits.archetype === 'hurried' || vTraits.archetype === 'courier' ? 6.2 : v.vClass === 'heavy' ? 2.6 : 4.2;
        const zeta = vTraits.archetype === 'hurried' || vTraits.archetype === 'courier' ? 0.68 : 0.92;
        const accAvoid = omega * omega * (rawTargetAvoid - curAvoid) - 2 * zeta * omega * curAvoidVel;
        const nextAvoidVel = curAvoidVel + accAvoid * dt;
        const nextAvoid = curAvoid + nextAvoidVel * dt;
        v.avoidSpringOffset = Math.abs(nextAvoid) < 0.005 && Math.abs(rawTargetAvoid) < 0.005 ? 0 : nextAvoid;
        v.avoidSpringVel = nextAvoidVel;
        v.hazardAvoidOffset = v.avoidSpringOffset;
      }

      // #4 Apply startle over-brake / hesitation phase (smooth gradual cap instead of sudden cliff drop)
      if (v.startlePhase === 2) {
        desiredV = Math.min(desiredV, Math.max(2.2, v.speed * 0.78));
      } else if (v.startlePhase === 3) {
        desiredV *= 0.84;
      }

      // 6b. GLOSA Green-End Anticipation, Platoon Start-up Discharge, Multi-Leader Shockwave & Zipper Give-Way
      let glosaHeadwayMult = 1.0;
      let glosaLaunchBoostScale = 1.0;
      let isGlosaCoasting = false;
      if (!v.isReversing && (!v.overtakeState || v.overtakeState === 'none')) {
        const glosa = evaluateGlosaAndPlatoonDischarge(
          v,
          light,
          this.phaseRemaining,
          distToStop,
          blockingLeader,
          physicalGap,
          canLTOR,
          stopForYellowFlag,
          weather,
          desiredV
        );
        if (glosa.desiredSpeedCap < desiredV) {
          desiredV = glosa.desiredSpeedCap;
          if (glosa.isGlosaCoasting) {
            this.arbitrator.proposeValues('glosa', '', Infinity, glosa.desiredSpeedCap, glosa.desiredSpeedCap);
          }
        }
        glosaHeadwayMult = glosa.headwayMult;
        glosaLaunchBoostScale = glosa.launchBoostScale;
        isGlosaCoasting = glosa.isGlosaCoasting;

        // Cooperative Zipper Merge & Blinker Intent Pocket Opening
        const nearbyZip = nearbyA;
        const zipper = evaluateZipperMergeGiveWay(v, nearbyZip, lw, weather, discipline);
        if (zipper.yieldGap < nearestGap) {
          nearestGap = zipper.yieldGap;
          leadSpeed = Math.min(leadSpeed, zipper.speedCap);
          desiredV = Math.min(desiredV, zipper.speedCap);
          v.isYielding = true;
          this.arbitrator.proposeValues('zipper', '', zipper.yieldGap, zipper.speedCap, zipper.speedCap, zipper.requester?.id, false);
          if (zipper.requester && !zipper.requester.handshakeCounted && zipper.requester.laneChangeDir) {
            zipper.requester.handshakeCounted = true;
            this.archetypeStats[getDriverTraits(zipper.requester).archetype].handshakes += 1;
          }
        }
        const blinkerPocket = evaluateBlinkerIntentPocket(v, nearbyZip, lw, weather);
        if (blinkerPocket.yieldGap < nearestGap) {
          nearestGap = blinkerPocket.yieldGap;
          leadSpeed = Math.min(leadSpeed, blinkerPocket.speedCap);
          desiredV = Math.min(desiredV, blinkerPocket.speedCap);
          v.isYielding = true;
          this.arbitrator.proposeValues('blinker-pocket', '', blinkerPocket.yieldGap, blinkerPocket.speedCap, blinkerPocket.speedCap, blinkerPocket.requester?.id, false);
          if (
            blinkerPocket.requester &&
            !blinkerPocket.requester.handshakeCounted &&
            blinkerPocket.requester.laneChangeDir
          ) {
            blinkerPocket.requester.handshakeCounted = true;
            this.archetypeStats[getDriverTraits(blinkerPocket.requester).archetype].handshakes += 1;
          }
        }
      }

      // Edge-triggered yield telemetry & geospatial friction recording
      if (v.isYielding && !wasYielding) {
        this.archetypeStats[vTraits.archetype].yieldsGiven += 1;
        this.frictionGrid.recordEvent(v.x, v.y, vTraits.archetype, 0.55);
      }

      const multiLead = !v.isReversing
        ? computeMultiAnticipativeLeader(
          v,
          nearestGap,
          leadSpeed,
          blockingLeader,
          secondGap,
          secondLeadSpeed,
          secondLeader,
          weather,
          perception
        )
        : { effectiveLeadSpeed: leadSpeed, anticipatedBrakeIntensity: 0, shockwaveCap: Infinity };
      if (multiLead.shockwaveCap < desiredV) {
        desiredV = Math.min(desiredV, multiLead.shockwaveCap);
      }
      // Arbitrate unified constraint pipeline for diagnostics badge & consistent binding limits
      const arb = this.arbitrator.arbitrate();
      v.lockReason = arb.lockReason;
      v.blockerId = arb.blockerId;
      if (arb.nearestGap < nearestGap) {
        nearestGap = arb.nearestGap;
        leadSpeed = Math.min(leadSpeed, arb.leadSpeed);
      }
      if (arb.desiredV < desiredV) {
        desiredV = arb.desiredV;
      }
      const effectiveLeadSpeed = Math.min(leadSpeed, multiLead.effectiveLeadSpeed);

      // 7. Pure Pursuit / Stanley Smooth Lateral Controller + Hybrid ORCA Evasion & Pairwise Guard
      const savedBaseTarget = v.targetLateralOffset;
      const hasOrcaDelta = !v.isReversing && Math.abs(orcaEvasiveLatDelta) > 1e-4;
      if (hasOrcaDelta) {
        const minLocalLat = Math.min(savedBaseTarget, minGlobalBound - myCenterLat);
        const maxLocalLat = Math.max(savedBaseTarget, maxGlobalBound - myCenterLat);
        v.targetLateralOffset = computeSafeLateralTarget(
          v,
          savedBaseTarget,
          orcaEvasiveLatDelta,
          minLocalLat,
          maxLocalLat
        );
      }

      let nextLat = v.lateralOffset;
      const steerStep = computePurePursuitLateralStep(v, dt, weather);
      let nextLatVel = steerStep.nextLatVel;
      const nextSteerAngle = steerStep.steerAngle;
      const latDiff = v.targetLateralOffset - v.lateralOffset;

      if (Math.abs(steerStep.stepLat) > 1e-5) {
        const candLat =
          Math.abs(steerStep.stepLat) >= Math.abs(latDiff)
            ? v.targetLateralOffset
            : nextLat + steerStep.stepLat;
        const nearbyLat = nearbyA;
        const guarded = clampCandidateLateralStep(
          v,
          candLat,
          v.lateralOffset,
          lw,
          armGeom?.inLaneCenters,
          nearbyLat,
          dt
        );
        if (guarded.blocked) {
          nextLat = guarded.safeLat;
          nextLatVel = Math.abs(guarded.safeLat - v.lateralOffset) > 1e-5 ? (guarded.safeLat - v.lateralOffset) / dt : 0;
        } else if (Math.abs(steerStep.stepLat) >= Math.abs(latDiff)) {
          nextLat = v.targetLateralOffset;
          nextLatVel = 0;
        } else {
          nextLat = candLat;
        }
      }

      if (hasOrcaDelta) {
        v.targetLateralOffset = savedBaseTarget;
      }

      // 8. Reverse Gear Clearance Scan, Anti-Stuck Reverse Trigger & Improved IDM (IIDM)
      const nearBoxOrWrongLane =
        vInsideBox ||
        v.distanceAlongPath >= v.stopLineDist - 12.0 ||
        Boolean(v.overtakeState && v.overtakeState !== 'none') ||
        Boolean(v.crossingMarking) ||
        Math.abs(v.lateralOffset) > lw * 0.65;
      let nearestRearGap = Infinity;
      const checkReverseCandidate =
        Boolean(v.isReversing) ||
        (nearBoxOrWrongLane &&
          (v.reverseAttempts ?? 0) < 3 &&
          (((v.boxWaitTime ?? 0) >= 2.0 || (v.stuckTimer ?? 0) >= 2.0 || v.overtakeState === 'abort' || v.overtakeState === 'merge_back') &&
            (v.reverseCooldown ?? 0) <= 0 &&
            v.distanceAlongPath > 3.2));

      if (checkReverseCandidate) {
        const myEffW = effClearanceWidth(v);
        const cosH = Math.cos(v.heading);
        const sinH = Math.sin(v.heading);
        const nearbyRear = nearbyA;
        for (let i = 0; i < nearbyRear.length; i++) {
          const other = nearbyRear[i];
          if (other.id === v.id) continue;
          const dx = other.x - v.x;
          const dy = other.y - v.y;
          const fwd = dx * cosH + dy * sinH;
          if (fwd >= -0.05) continue; // Only check behind us
          const lat = Math.abs(-dx * sinH + dy * cosH);
          const cosO = Math.cos(other.heading);
          const sinO = Math.sin(other.heading);
          const otherEffW = effClearanceWidth(other);
          const otherProjLen = Math.abs(cosO * cosH + sinO * sinH) * (other.length * 0.5) + Math.abs(-sinO * cosH + cosO * sinH) * (otherEffW * 0.5);
          const otherProjLat = Math.abs(-cosO * sinH + sinO * cosH) * (other.length * 0.5) + Math.abs(sinO * sinH + cosO * cosH) * (otherEffW * 0.5);
          if (lat < myEffW * 0.5 + otherProjLat + 0.35) {
            const rearGap = -fwd - (v.length * 0.5 + otherProjLen);
            if (rearGap < nearestRearGap) {
              nearestRearGap = rearGap;
            }
          }
        }
      }

      const isQueuedBehindRed =
        v.distanceAlongPath < v.stopLineDist &&
        light === 'red' &&
        blockingLeader !== null &&
        blockingLeader.originArm === v.originArm &&
        (!blockingLeader.overtakeState || blockingLeader.overtakeState === 'none') &&
        !blockingLeader.crossingMarking;

      if (!v.isReversing && checkReverseCandidate) {
        const minRearSpace = v.vClass === 'motor' ? 1.45 : 2.5;
        const trappedOncomingAbort =
          ((v.overtakeState === 'abort' || v.overtakeState === 'merge_back' || Boolean(v.crossingMarking)) &&
            v.lateralOffset < -0.5 &&
            (v.speed < 0.75 || physicalGap < 1.3) &&
            blockingLeader !== null &&
            blockingLeader.destArm === v.originArm);
        const deadlockedInBoxOrHeadOn =
          ((v.boxWaitTime ?? 0) >= 2.6 || (v.stuckTimer ?? 0) >= 2.6) &&
          physicalGap < 0.85 &&
          blockingLeader !== null &&
          !blockingLeader.isReversing &&
          (vInsideBox ||
            blockingLeader.originArm !== v.originArm ||
            Boolean(blockingLeader.overtakeState && blockingLeader.overtakeState !== 'none')) &&
          negotiateDeadlockPriority(v, blockingLeader) === 'yield';
        const generalFreezeRecovery =
          (v.stuckTimer ?? 0) >= 3.8 &&
          !isQueuedBehindRed &&
          !(stoppingForSignal && (light === 'red' || light === 'yellow')) &&
          !(v.holdingYellowBox && (v.stuckTimer ?? 0) < 5.0) &&
          physicalGap < 0.55 &&
          blockingLeader !== null &&
          !blockingLeader.isReversing;

        if ((trappedOncomingAbort || deadlockedInBoxOrHeadOn || generalFreezeRecovery) && nearestRearGap >= minRearSpace) {
          v.isReversing = true;
          v.reverseTimer = trappedOncomingAbort ? 1.5 : 1.15;
          v.lastRevStartDist = v.distanceAlongPath;
          v.reverseAttempts = (v.reverseAttempts ?? 0) + 1;
          v.prevAccel = 0;
          this.reverseRecoveryCount += 1;
          if (!v.overtakeState || v.overtakeState === 'none') {
            if (Math.abs(v.lateralOffset) > lw * 0.35) {
              // Steer back toward legal lane center instead of pushing further off-lane
              v.targetLateralOffset = 0;
            } else {
              const dirNudge = v.turn === 'right' ? -0.32 : 0.32;
              const maxLaneDrift = Math.max(0.25, lw * 0.32);
              v.targetLateralOffset = Math.max(-maxLaneDrift, Math.min(maxLaneDrift, v.lateralOffset + dirNudge));
            }
          }
        }
      }

      let nextSpeed = v.speed;
      if (v.isReversing) {
        v.reverseTimer = (v.reverseTimer ?? 0) - dt;
        const clearedForward =
          (!v.overtakeState || v.overtakeState === 'none') &&
          physicalGap > 2.6 &&
          (v.reverseTimer ?? 0) < 0.65;
        if ((v.reverseTimer ?? 0) <= 0 || v.distanceAlongPath <= 1.2 || nearestRearGap <= 0.45 || clearedForward) {
          const backedUpDist = (v.lastRevStartDist ?? v.distanceAlongPath) - v.distanceAlongPath;
          v.isReversing = false;
          v.reverseTimer = 0;
          v.reverseCooldown = 3.6;
          nextSpeed = 0;
          v.prevAccel = 0;
          v.brakingHard = false;
          // Preserve stall timers when reverse failed to gain meaningful clearance so escalation fires
          if (clearedForward || backedUpDist >= 0.7) {
            v.stuckTimer = 0;
            v.boxWaitTime = 0;
          }
        } else {
          const maxRev = (v.vClass === 'motor' ? 1.45 : v.vClass === 'car' ? 1.85 : 1.3) * weather.speedMult[v.vClass];
          const safeRev = Number.isFinite(nearestRearGap) ? Math.max(0.35, (nearestRearGap - 0.35) * 1.8) : maxRev;
          nextSpeed = Math.min(maxRev, safeRev);
          v.prevAccel = 0;
          v.brakingHard = false;
        }
      } else if (v.reactionTimer > 0 && light === 'green' && v.speed < 0.05) {
        nextSpeed = 0;
        v.prevAccel = 0;
        v.brakingHard = false;
      } else {
        if (v.speed < 0.15) v.prevAccel = Math.max(0, v.prevAccel ?? 0);
        const traits = vTraits;
        // Local herd effect: steady commuters adapt headway slightly to leader archetype
        let herdHeadwayMult = 1.0;
        if (
          traits.archetype === 'commuter' &&
          blockingLeader !== null &&
          blockingLeader.originArm === v.originArm &&
          Number.isFinite(nearestGap) &&
          nearestGap < 18.0
        ) {
          const leadArch = getDriverTraits(blockingLeader).archetype;
          if ((leadArch === 'hurried' || leadArch === 'courier') && blockingLeader.speed > 2.5) {
            herdHeadwayMult = 0.94;
          } else if (leadArch === 'defensive' || leadArch === 'transit') {
            herdHeadwayMult = 1.07;
          }
        }
        const effAccel = v.maxAccel * v.accelFactor * weather.accelMult;
        const effComfortDecel = Math.max(
          0.8,
          v.comfortDecel * traits.comfortDecelMult * weather.comfortDecelMult
        );
        const minGap =
          (v.vClass === 'motor' && v.speed < 4.5 ? 0.65 : v.minGap) *
          traits.minGapMult *
          weather.minGapMult;
        const cautionHeadwayMult =
          (v.cautionTimer ?? 0) > 0 &&
          (traits.archetype === 'defensive' ||
            traits.archetype === 'transit' ||
            traits.archetype === 'logistics' ||
            traits.archetype === 'commuter')
            ? 1.15
            : 1.0;
        const frustNow = v.frustration ?? 0;
        const frustHeadwayMult =
          frustNow > 0.2 && traits.frustrationMobilSensitivity >= 0.5
            ? Math.max(0.88, 1 - 0.12 * frustNow * traits.frustrationMobilSensitivity)
            : 1.0;
        const headway =
          (v.vClass === 'motor' && v.speed < 4.5 ? 0.5 : v.timeHeadway) *
          traits.headwayMult *
          ctxBehavior.headwayCautionBoost *
          herdHeadwayMult *
          cautionHeadwayMult *
          frustHeadwayMult *
          widthHeadwayFactor *
          weather.headwayMult *
          glosaHeadwayMult *
          perception.caccHeadwayMult;
        const rawAccel = computeIidmAcceleration({
          speed: v.speed,
          desiredSpeed: desiredV,
          gap: nearestGap,
          leadSpeed: effectiveLeadSpeed,
          maxAccel: effAccel,
          comfortDecel: effComfortDecel,
          minGap,
          timeHeadway: headway,
          delta: traits.iidmDelta,
        });

        const canLaunch =
          v.speed < 2.5 &&
          nearestGap >= minGap * 0.9 &&
          (light === 'green' || alreadyInBox || canLTOR || v.isSlipLane) &&
          (effectiveLeadSpeed > 0.05 || nearestGap > minGap * 1.2) &&
          (rawAccel > 0 || nearestGap > minGap * 2.5);
        const launchBoost = canLaunch
          ? effAccel * (0.58 * glosaLaunchBoostScale * (1 - v.speed / 2.8))
          : -Infinity;
        const closeT = Number.isFinite(nearestGap) ? Math.max(0, Math.min(1, (20 - nearestGap) / 16)) : 0;
        const maxEmergencyDecel = (v.vClass === 'motor' ? 6.8 : 5.2) * weather.emergencyDecelMult;
        const brakeLimit = -(effComfortDecel + (maxEmergencyDecel - effComfortDecel) * closeT);
        const hardBrakeLimit =
          nearestGap < minGap * 0.65 && effectiveLeadSpeed < v.speed - 0.5
            ? -Math.max(maxEmergencyDecel * 1.4, 8.8 * weather.emergencyDecelMult)
            : brakeLimit;
        const targetAccel = Math.max(launchBoost, Math.max(hardBrakeLimit, Math.min(effAccel, rawAccel)));

        // #1 Class-calibrated jerk + subtle brake-pump approach feel
        const classJerkScale = v.vClass === 'motor' ? 1.25 : v.vClass === 'heavy' ? 0.45 : 0.85;
        const prevA = v.prevAccel ?? 0;
        let adjTargetAccel = targetAccel;
        if (
          v.speed > 1.0 &&
          v.speed < 5.5 &&
          Number.isFinite(nearestGap) &&
          nearestGap > 2.5 &&
          nearestGap < 8.5 &&
          effectiveLeadSpeed < 0.6 &&
          targetAccel < -0.5
        ) {
          v.brakePumpPhase = (v.brakePumpPhase ?? 0) + dt * 7.5;
          adjTargetAccel *= 0.88 + 0.14 * Math.sin(v.brakePumpPhase);
        }
        const smoothedAccel = smoothLongitudinalAccel(
          prevA,
          adjTargetAccel,
          nearestGap,
          minGap,
          stoppingForSignal,
          dt,
          traits.jerkMult * classJerkScale
        );
        v.prevAccel = smoothedAccel;
        v.brakingHard = smoothedAccel < -effComfortDecel * 0.65;

        const candidateSpeed = Math.max(0, v.speed + smoothedAccel * dt);
        nextSpeed =
          candidateSpeed > desiredV * 1.05
            ? Math.min(candidateSpeed, Math.max(desiredV * 1.05, v.speed - effComfortDecel * dt))
            : candidateSpeed;
        if (physicalGap <= 0.1 && nextSpeed > physicalLeadSpeed) {
          nextSpeed = Math.max(0, physicalLeadSpeed);
        }
      }

      // Auto-recenter exiting vehicles toward legal lane center so they never hug the centerline
      if (
        v.hasExitedIntersection &&
        !v.isReversing &&
        !v.isPlayerControlled &&
        (!v.overtakeState || v.overtakeState === 'none') &&
        Math.abs(v.targetLateralOffset) > 0.01
      ) {
        v.targetLateralOffset = 0;
      }

      // Tier 3b In-Box Cooperative Creep & Deadlock Breaker: prevent permanent 0 m/s freeze inside the box
      const stalledExitWrongLane =
        v.hasExitedIntersection &&
        !v.isReversing &&
        (Math.abs(v.lateralOffset) > lw * 0.35 || blockingLeader?.originArm === v.destArm) &&
        (v.stuckTimer ?? 0) >= 2.0;
      if (stalledExitWrongLane) {
        v.targetLateralOffset = 0;
        if (nextSpeed < 0.8 && (physicalGap > 0.2 || (v.stuckTimer ?? 0) >= 5.0)) {
          nextSpeed = 1.1;
        }
      }
      if (
        !v.isReversing &&
        alreadyInBox &&
        vInsideBox &&
        (v.boxWaitTime ?? 0) >= 3.2 &&
        nextSpeed < 0.6
      ) {
        const isDeadlockCycleBreaker =
          (v.boxWaitTime ?? 0) >= 5.0 &&
          (blockingLeader === null || blockingLeader.speed < 0.35) &&
          ((v.reverseAttempts ?? 0) >= 2 || nearestRearGap < (v.vClass === 'motor' ? 1.45 : 2.5));
        if (isDeadlockCycleBreaker) {
          v.targetLateralOffset = 0;
          nextSpeed = 1.15;
        } else if (
          !stoppingForSignal &&
          physicalGap > 0.15 &&
          (!blockingLeader || blockingLeader.originArm !== v.originArm)
        ) {
          nextSpeed = 1.05;
        }
      }

      // Post-incident cognitive memory (Ide #3): hard braking, abort overtake, or fresh reverse
      const freshHardBrake = Boolean(v.brakingHard) && !wasBrakingHard && v.speed > 2.5;
      const freshAbort = v.overtakeState === 'abort' && !wasAbortOvertake;
      const freshReverse = Boolean(v.isReversing) && !wasReversing;
      if (freshHardBrake || freshAbort || freshReverse) {
        v.cautionTimer = Math.max(v.cautionTimer ?? 0, vTraits.postIncidentCautionSec);
        v.frustration = Math.min(1, (v.frustration ?? 0) + vTraits.postIncidentFrustSpike);
      }
      if (v.brakingHard && !v.hardBrakeCounted && v.speed > 2.0) {
        this.archetypeStats[vTraits.archetype].hardBrakes += 1;
        this.frictionGrid.recordEvent(v.x, v.y, vTraits.archetype, 0.9);
        v.hardBrakeCounted = true;
      } else if (!v.brakingHard) {
        v.hardBrakeCounted = false;
      }

      // Dynamic driver frustration escalation & mid-road stuck tracking (archetype-calibrated)
      const frustTraits = vTraits;
      if (!v.isReversing && v.speed < 0.9 && !vInsideBox) {
        const baseRate = stoppingForSignal || v.isYielding || v.holdingYellowBox ? 0.035 : 0.14;
        const heavyPenaltyMult =
          blockingLeader?.vClass === 'heavy' && v.vClass !== 'heavy' && frustTraits.archetype !== 'defensive'
            ? 1.25
            : 1.0;
        v.frustration = Math.min(1, (v.frustration ?? 0) + dt * baseRate * frustTraits.frustrationGrowMult * heavyPenaltyMult);
      } else if (v.speed >= 3.0) {
        v.frustration = Math.max(0, (v.frustration ?? 0) - dt * 0.18 * frustTraits.frustrationDecayMult);
      }

      // Ide #7: Active autonomous horn / high-beam flash stimuli (wakes drifted leaders / urges slow blockers)
      if (
        !v.isPlayerControlled &&
        (v.hornCooldown ?? 0) <= 0 &&
        blockingLeader !== null &&
        blockingLeader.originArm === v.originArm &&
        physicalGap < 9.0
      ) {
        if (light === 'green' && blockingLeader.speed < 0.4 && (blockingLeader.reactionTimer > 0.12 || blockingLeader.dropOffState === 'stopped') && vTraits.hornUseTendency > 0.25) {
          this.emitHornStimulus(v);
          v.hornCooldown = 4.5 + (1 - vTraits.hornUseTendency) * 3.0;
        } else if (
          (v.frustration ?? 0) > 0.78 &&
          blockingLeader.speed < 1.2 &&
          this.rng() < Math.min(0.15, 0.12 * dt * vTraits.hornUseTendency)
        ) {
          this.emitHornStimulus(v);
          v.hornCooldown = 6.5 + (1 - vTraits.hornUseTendency) * 4.0;
        } else if (v.overtakeState === 'pull_out' && (v.flashActiveTimer ?? 0) <= 0 && vTraits.hornUseTendency >= 0.35) {
          this.emitFlashStimulus(v);
        }
      }

      // Ide #8: Tactical telemetry intentTag classification
      let intentTag: VehicleIntentTag = 'cruise';
      if (v.isReversing) {
        intentTag = 'reverse';
      } else if (v.earlyStartActive) {
        intentTag = 'early_creep';
      } else if (v.inchingActive) {
        intentTag = 'inching';
      } else if (hazardEff.activeKind !== null) {
        intentTag = 'hazard_dodge';
      } else if (v.overtakeState && v.overtakeState !== 'none') {
        intentTag = 'overtake';
      } else if (v.holdingYellowBox) {
        intentTag = 'yellow_box';
      } else if (v.handshakePartnerId !== undefined && (v.pendingLaneChangeDir || v.laneChangeDir)) {
        intentTag = 'handshake';
      } else if (
        didTailgateYield ||
        (v.laneChangeDir === 'left' && (v.tailgatePressure ?? 0) > 0.45 && vTraits.tailgateYieldSens >= 0.75)
      ) {
        intentTag = 'tailgate_yield';
      } else if (v.isYielding) {
        intentTag = 'yield';
      } else if (v.occlusionPeekActive) {
        intentTag = 'peek';
      } else if (light === 'yellow' && v.yellowCommitted && v.distanceAlongPath < v.stopLineDist) {
        intentTag = 'dilemma_commit';
      } else if (isGlosaCoasting) {
        intentTag = 'glosa';
      } else if (isRhkPacking || v.rhkAnticipating) {
        intentTag = 'rhk_pack';
      } else if ((v.cautionTimer ?? 0) > 0) {
        intentTag = 'caution';
      }
      v.intentTag = intentTag;

      // Ide #15: Running per-archetype frustration & speed telemetry accumulators
      const archStat = this.archetypeStats[vTraits.archetype];
      archStat.frustrationSum += v.frustration ?? 0;
      archStat.frustrationSamples += 1;
      archStat.speedSum += nextSpeed;
      archStat.speedSamples += 1;

      const realSignalStop =
        isQueuedBehindRed ||
        (light === 'red' && v.distanceAlongPath < v.stopLineDist && !vInsideBox) ||
        (stoppingForSignal && (light === 'red' || light === 'yellow'));
      if (!v.isReversing && v.speed < 0.5 && !realSignalStop) {
        v.stuckTimer = (v.stuckTimer ?? 0) + dt;
      } else if (v.speed >= 1.2 || realSignalStop || v.isReversing) {
        v.stuckTimer = 0;
        const madeRealProgress =
          v.lastRevStartDist === undefined
            ? v.speed >= 2.0
            : v.distanceAlongPath - v.lastRevStartDist >= 3.0;
        if (madeRealProgress) {
          v.reverseAttempts = 0;
          v.lastRevStartDist = undefined;
        }
      }

      const clampToStopLine =
        !v.isReversing &&
        stoppingForSignal &&
        !alreadyInBox &&
        !v.yellowCommitted &&
        !canLTOR &&
        !v.isEmergency &&
        !v.isSlipLane &&
        !v.isUTurn &&
        light === 'red' &&
        frontBumper <= v.stopLineDist + 0.15;

      decisions.push({
        v,
        nextSpeed,
        nextLat,
        nextLatVel,
        nextSteerAngle,
        physicalGap,
        physicalLeadSpeed,
        hasBlockingLeader,
        sameArmBlocked: blockingLeader?.originArm === v.originArm,
        nearestRearGap,
        nextCrossingMarking: false,
        clampToStopLine,
        stopLineClampDist: effectiveStopDist,
      });
    }

    // Post-decision pairwise lateral guard prevents simultaneous converging steps into OBB overlap
    resolvePairwiseLateralGuard(decisions, lwDefault, this.compiledTopology.armsById, dt, 0.14);

    const toRemove = new Set<number>();
    const articulationEnabled = this.config.articulationEnabled !== false;
    const use2DBicycle = this.config.physicsMode !== 'legacy-rail';
    const mu = weather.friction;
    for (const {
      v,
      nextSpeed,
      nextLat,
      nextLatVel,
      nextSteerAngle,
      physicalGap,
      physicalLeadSpeed,
      hasBlockingLeader,
      sameArmBlocked,
      nearestRearGap,
      clampToStopLine,
      stopLineClampDist,
    } of decisions) {
      if (v.inIncidentId !== undefined) {
        // IncidentSystem drives post-collision slide; here only sync trailer & motorcycle lean
        if ((v.impactTimer ?? 0) > 0) {
          updateArticulatedTrailer(v, articulationEnabled, dt);
          updateMotorcycleLean(v, dt);
        }
        continue;
      }

      // Manual player test-drive mode (WASD / Arrows): true 2D bicycle physics driven directly by player input
      if (v.isPlayerControlled && this.playerInput) {
        const inp = this.playerInput;
        const maxSteer = v.vClass === 'motor' ? 0.52 : v.vClass === 'car' ? 0.44 : 0.34;
        const targetSteer = Math.max(-1, Math.min(1, inp.steer)) * maxSteer;
        const brakeVal = inp.handbrake ? 1.0 : Math.max(0, Math.min(1, inp.brake));
        const throttleVal = Math.max(0, Math.min(1, inp.throttle));
        const ptRes = stepPowertrain(v, throttleVal, brakeVal, dt, mu);
        const kinRes = stepBicycle2D(v, targetSteer, ptRes.ax, dt, mu);
        if (inp.horn && (v.hornCooldown ?? 0) <= 0) {
          this.emitHornStimulus(v);
          v.hornCooldown = 0.65;
        }
        if ((kinRes.isSliding || kinRes.slipRatio > 0.35) && v.speed > 3.5 && this.simTime - this.lastScreechEmitTime > 0.45) {
          this.lastScreechEmitTime = this.simTime;
          this.eventQueue.emit('brake_screech', v.x, v.y, Math.min(1, kinRes.slipRatio + 0.25), undefined, kinRes.slipRatio, v.id);
        }
        const proj = projectPoseToPathProgress(v, v.path, v.distanceAlongPath);
        v.distanceAlongPath = proj.distanceAlongPath;
        v.lateralOffset = proj.lateralOffset;
        v.lockReason = 'Kendali Manual (WASD)';
        v.blockerId = undefined;
        updateArticulatedTrailer(v, articulationEnabled, dt);
        updateMotorcycleLean(v, dt);

        if (!v.hasExitedIntersection && v.distanceAlongPath >= v.exitLineDist) {
          v.hasExitedIntersection = true;
          this.boxReservation.releaseVehicle(v.id);
        }
        // Keep player inside map bounds cleanly
        const bound = Math.max(55, this.config.roadLength + 25);
        if (Math.abs(v.x) > bound || Math.abs(v.y) > bound) {
          v.x = Math.max(-bound, Math.min(bound, v.x));
          v.y = Math.max(-bound, Math.min(bound, v.y));
          v.speed *= 0.4;
          v.vx = (v.vx ?? 0) * 0.4;
          v.vy = (v.vy ?? 0) * 0.4;
        }
        continue;
      }

      const armGeom = this.compiledTopology.armsById[v.originArm];
      const lw = armGeom?.def.inLaneWidths[v.laneIndex] ?? lwDefault;
      const nextGlobalLat = getGlobalLat(v.laneIndex, nextLat, lw, armGeom?.inLaneCenters);
      const inOncomingPass = Boolean(v.overtakeState && v.overtakeState !== 'none');
      const isCrossCenterAnywhere = armGeom ? nextGlobalLat < armGeom.halfMedian + 0.16 : nextGlobalLat < 0.16;
      const isOnShoulderApproach =
        v.distanceAlongPath < v.stopLineDist - 1.5 &&
        (armGeom ? nextGlobalLat > armGeom.halfMedian + armGeom.inWidth - 0.16 : false);
      const nextCrossingMarking = inOncomingPass || isCrossCenterAnywhere || isOnShoulderApproach;
      if (nextCrossingMarking && !v.markedCrossCounted) {
        this.markingCrossCount += 1;
        const crossArch = getDriverTraits(v).archetype;
        this.archetypeStats[crossArch].markingCrosses += 1;
        this.frictionGrid.recordEvent(v.x, v.y, crossArch, 0.65);
        v.markedCrossCounted = true;
      } else if (!nextCrossingMarking) {
        v.markedCrossCounted = false;
      }

      // Stop-go event tracking: moving (>= 2.0 m/s) -> stopped (< 0.5 m/s)
      if (nextSpeed >= 2.0) {
        this.movingVehicleIds.add(v.id);
      } else if (nextSpeed < 0.5 && this.movingVehicleIds.has(v.id)) {
        this.movingVehicleIds.delete(v.id);
        this.stopGoEvents += 1;
      }

      const prevSpeed = v.speed;
      v.speed = nextSpeed;
      v.lateralOffset = nextLat;
      v.lateralVelocity = nextLatVel;
      v.steerAngle = nextSteerAngle;
      if (!use2DBicycle) {
        v.wheelAngle = nextSteerAngle;
      }
      v.crossingMarking = nextCrossingMarking;

      const minBuffer = 0.05;
      if (v.isReversing) {
        const rawBack = Math.min(
          v.speed * dt,
          Number.isFinite(nearestRearGap) ? Math.max(0, nearestRearGap - 0.25) : v.speed * dt,
          Math.max(0, v.distanceAlongPath - 0.5)
        );
        v.distanceAlongPath -= rawBack;
      } else {
        const rawAdvance = v.speed * dt;
        const inBoxCreepOverride =
          (v.distanceAlongPath + v.length * 0.5 > v.stopLineDist + 0.05 &&
            !v.hasExitedIntersection &&
            (((v.boxWaitTime ?? 0) >= 3.5 && physicalGap > 0.15 && !sameArmBlocked) ||
              (v.boxWaitTime ?? 0) >= 5.0)) ||
          (v.hasExitedIntersection && Math.abs(v.lateralOffset) > lw * 0.35 && (v.stuckTimer ?? 0) >= 5.0);
        let maxAdvance =
          hasBlockingLeader && Number.isFinite(physicalGap) && !inBoxCreepOverride
            ? Math.max(0, physicalGap + Math.max(0, physicalLeadSpeed) * dt - minBuffer)
            : rawAdvance;
        if (clampToStopLine) {
          const stopCap = Math.max(0, stopLineClampDist - (v.distanceAlongPath + v.length * 0.5));
          if (stopCap < maxAdvance) {
            maxAdvance = stopCap;
            if (stopCap <= 0.02) {
              v.speed = 0;
            }
          }
        }
        v.distanceAlongPath += Math.min(rawAdvance, maxAdvance);
      }

      if (v.speed < QUEUE_SPEED_THRESHOLD && v.distanceAlongPath < v.stopLineDist) v.waitingTime += dt;
      // Match alreadyInBox threshold (+0.25m) so vehicles halted slightly over stop line on red aren't flagged stuck
      if (v.distanceAlongPath + v.length * 0.5 > v.stopLineDist + 0.25 && !v.hasExitedIntersection) {
        if (!v.isReversing && v.speed < 0.5) {
          v.boxWaitTime = (v.boxWaitTime ?? 0) + dt;
        } else if (v.speed >= 1.5 || v.isReversing) {
          v.boxWaitTime = 0;
        }
      } else {
        v.boxWaitTime = 0;
      }

      // Tier C: absolute deadlock safety net (only after Tier A/B + reverse escalation exhausted)
      const hardBoxStall =
        !v.isPlayerControlled &&
        v.inIncidentId === undefined &&
        !v.hasExitedIntersection &&
        v.distanceAlongPath + v.length * 0.5 > v.stopLineDist + 0.25 &&
        (v.boxWaitTime ?? 0) >= 15.0;
      const hardExitWrongLaneStall =
        !v.isPlayerControlled &&
        v.inIncidentId === undefined &&
        v.hasExitedIntersection &&
        (Math.abs(v.lateralOffset) > lw * 0.35 || sameArmBlocked === false) &&
        (v.stuckTimer ?? 0) >= 12.0;
      const myGlobalLatPost = getGlobalLat(v.laneIndex, v.lateralOffset, lw, armGeom?.inLaneCenters);
      const approachOffCurb =
        !v.isPlayerControlled &&
        v.inIncidentId === undefined &&
        !v.hasExitedIntersection &&
        armGeom !== undefined &&
        myGlobalLatPost > armGeom.halfMedian + armGeom.inWidth + 0.25;
      if (approachOffCurb) {
        v.targetLateralOffset = Math.min(v.targetLateralOffset, 0);
      }
      const approachWrongLane =
        !v.isPlayerControlled &&
        v.inIncidentId === undefined &&
        !v.hasExitedIntersection &&
        (!v.overtakeState || v.overtakeState === 'none') &&
        myGlobalLatPost < (armGeom?.halfMedian ?? 0) - 0.15;
      if (approachWrongLane && (v.stuckTimer ?? 0) >= 6.0) {
        v.targetLateralOffset = 0;
      }
      const hardApproachWrongLaneStall = approachWrongLane && (v.stuckTimer ?? 0) >= 10.0;
      if (hardBoxStall || hardExitWrongLaneStall || hardApproachWrongLaneStall) {
        const baseDist = hardApproachWrongLaneStall
          ? Math.max(1.5, Math.min(v.stopLineDist - 2.0, v.distanceAlongPath + 1.0))
          : Math.max(v.distanceAlongPath + 2.0, v.exitLineDist + 1.5);
        const maxSafeDist = v.totalPathLength - 0.5;
        let chosenDist: number | null = null;
        let chosenPt: { x: number; y: number; heading: number } | null = null;
        for (let off = 0; off <= 7.5; off += 2.5) {
          const candDist = Math.min(maxSafeDist, baseDist + off);
          const candPt = v.path.sample(candDist);
          const near = this.spatialHash.queryRadius(candPt.x, candPt.y, 7.0, this.queryBufB);
          let blocked = false;
          for (let k = 0; k < near.length; k++) {
            const o = near[k];
            if (o.id === v.id) continue;
            const minSep = (v.length + o.length) * 0.45 + 0.4;
            if (Math.hypot(o.x - candPt.x, o.y - candPt.y) < minSep) {
              blocked = true;
              break;
            }
          }
          if (!blocked) {
            chosenDist = candDist;
            chosenPt = candPt;
            break;
          }
          if (candDist >= maxSafeDist) break;
        }
        if (chosenDist !== null && chosenPt !== null) {
          v.distanceAlongPath = chosenDist;
          v.lateralOffset = 0;
          v.targetLateralOffset = 0;
          v.x = chosenPt.x;
          v.y = chosenPt.y;
          v.heading = chosenPt.heading;
          v.vx = Math.cos(chosenPt.heading) * 2.2;
          v.vy = Math.sin(chosenPt.heading) * 2.2;
          v.speed = Math.max(v.speed, 2.2);
          this.boxReservation.releaseVehicle(v.id);
          this.deadlockResolvedCount += 1;
        }
        v.stuckTimer = 0;
        v.boxWaitTime = 0;
        v.reverseAttempts = 0;
        v.lastRevStartDist = undefined;
      }

      if (!v.hasExitedIntersection && v.distanceAlongPath >= v.exitLineDist) {
        v.hasExitedIntersection = true;
        if (v.blinkerBehavior === 'sticky' && v.turn !== 'straight') {
          v.stickyBlinkerTimer = 3.2 + this.rng() * 1.6;
        }
        this.boxReservation.releaseVehicle(v.id);
        if (v.isEmergency && !this.emergencyServedIds.has(v.id)) {
          this.emergencyServedIds.add(v.id);
          this.emergencyServedCount += 1;
          const sc = this.eventDirector.recordScoreEvent(150, true);
          this.eventQueue.emit(
            'emergency_cleared',
            v.x,
            v.y,
            0.9,
            `+${sc.delta} ${v.emergencyKind === 'fire' ? 'Pemadam' : 'Ambulans'} Lolos!`,
            sc.delta,
            v.id
          );
          if (sc.leveledUp) {
            this.eventQueue.emit('combo_up', v.x, v.y - 1.5, 0.85, `COMBO x${sc.comboMultiplier.toFixed(1)}`, sc.comboCount);
          }
        }
        this.totalExitedAllTime += 1;
        this.totalExitedWaitTime += v.waitingTime;
        this.exitedWaitCount += 1;
        const exitArch = getDriverTraits(v).archetype;
        this.archetypeStats[exitArch].exited += 1;
        this.archetypeStats[exitArch].totalWait += v.waitingTime;
        this.rollingExits.push({ t: this.simTime, wait: v.waitingTime });
        if (v.waitingTime > this.maxWaitTimeObserved) this.maxWaitTimeObserved = v.waitingTime;
        this.currentPhaseExited[v.vClass] += 1;
        this.currentPhaseExited.total += 1;
        this.currentCycleExited[v.vClass] += 1;
        this.currentCycleExited.total += 1;
      }

      if (v.distanceAlongPath >= v.totalPathLength) {
        toRemove.add(v.id);
        this.boxReservation.releaseVehicle(v.id);
        this.movingVehicleIds.delete(v.id);
        if (this.playerVehicleId === v.id) {
          this.playerVehicleId = null;
          this.playerInput = null;
        }
      } else if (use2DBicycle) {
        // Unified Single-Source 2D Bicycle Physics (forward AND reverse!)
        const effMu = mu * (v.hazardGripMult ?? 1.0);
        const rawAx = dt > 1e-4 ? (v.speed - prevSpeed) / dt : 0;
        const throttleReq = rawAx > 0.05 ? Math.min(1, rawAx / Math.max(0.5, v.maxAccel)) : 0;
        const brakeReq = rawAx < -0.05 ? Math.min(1, -rawAx / Math.max(0.8, v.comfortDecel * 1.4)) : 0;
        const ptRes = stepPowertrain(v, throttleReq, brakeReq, dt, effMu);

        // Trailer tail-swing hazard awareness from nearby turning articulated heavy vehicles
        let extraLatBuf = 0;
        if (v.vClass !== 'heavy' && !v.isReversing) {
          this.spatialHash.queryRadius(v.x, v.y, 12.0, this.queryBufB);
          const swing = computeTrailerTailSwingHazard(v, this.queryBufB);
          if (swing.latBuffer > 0.01) {
            extraLatBuf = swing.latBuffer * 0.25;
          }
          if (swing.speedCap < v.speed) {
            v.speed = Math.max(0, Math.min(v.speed, swing.speedCap + (v.speed - swing.speedCap) * 0.85));
          }
        }

        const pp = computePurePursuit2DSteer(v, v.path, nextLat + extraLatBuf, dt, weather);
        const aiTargetSpeed = v.speed;
        v.speed = prevSpeed;
        // Let powertrain drive positive acceleration physically (clutch bite, gears, loadFactor);
        // keep direct braking responsiveness when stopping urgently or near hazards
        const physAx = rawAx >= 0 ? ptRes.ax : Math.min(ptRes.ax, rawAx * 0.85);
        const kinRes = stepBicycle2D(v, pp.steerAngle, physAx, dt, effMu);
        // Derive real lateral velocity from 2D world velocity so motorcycle lean & yaw match true motion
        if (v.vx !== undefined && v.vy !== undefined) {
          v.lateralVelocity = -v.vx * Math.sin(v.heading) + v.vy * Math.cos(v.heading);
        }

        // Smooth stop-line & emergency braking damper (settle cleanly only in final creep band)
        if (clampToStopLine && aiTargetSpeed <= 0.08 && v.speed < 0.35) {
          v.speed = Math.max(0, v.speed - Math.max(2.2, v.comfortDecel * 1.1) * dt);
          if (v.speed < 0.05) {
            v.speed = 0;
            v.vx = 0;
            v.vy = 0;
          }
        } else if (v.speed > aiTargetSpeed + 0.35) {
          const decelClamp = Math.max(v.comfortDecel * 1.6, (v.speed - aiTargetSpeed) * 4.5);
          v.speed = Math.max(aiTargetSpeed, v.speed - decelClamp * dt);
          const sSign = v.isReversing ? -1 : 1;
          v.vx = Math.cos(v.heading) * v.speed * sSign;
          v.vy = Math.sin(v.heading) * v.speed * sSign;
        }

        // Apply subtle angled staging heading when stationary in red-light motor fan-out
        if (v.vClass === 'motor' && v.speed < 0.35 && !v.isReversing && v.stagingAngle) {
          const targetStagedHeading = v.path.sample(v.distanceAlongPath).heading + v.stagingAngle;
          let dH = targetStagedHeading - v.heading;
          while (dH > Math.PI) dH -= Math.PI * 2;
          while (dH < -Math.PI) dH += Math.PI * 2;
          v.heading += dH * Math.min(1, 5.0 * dt);
        }

        if ((kinRes.isSliding || kinRes.slipRatio > 0.38) && v.speed > 4.0 && this.simTime - this.lastScreechEmitTime > 0.5) {
          this.lastScreechEmitTime = this.simTime;
          this.eventQueue.emit('brake_screech', v.x, v.y, Math.min(1, kinRes.slipRatio + 0.2), undefined, kinRes.slipRatio, v.id);
        }

        // Read-only progress projection (sync backward too if OBB separation pushed vehicle back)
        const proj = projectPoseToPathProgress(v, v.path, v.distanceAlongPath);
        if (Math.abs(proj.distanceAlongPath - v.distanceAlongPath) < 6.0) {
          const clampedProjDist = Math.max(1.0, proj.distanceAlongPath);
          if (v.isReversing) {
            v.distanceAlongPath = Math.max(1.0, Math.min(v.distanceAlongPath, clampedProjDist));
          } else if (v.distanceAlongPath - clampedProjDist > 0.35) {
            v.distanceAlongPath = clampedProjDist;
          } else {
            v.distanceAlongPath = Math.max(v.distanceAlongPath, clampedProjDist);
          }
          if (!v.isPlayerControlled && !v.isReversing && Math.abs(proj.lateralOffset - v.lateralOffset) < 2.2) {
            v.lateralOffset = proj.lateralOffset;
          }
        }
        // Keep approach steering target inside the outer curb so motors never ride onto sidewalks
        if (
          armGeom &&
          !v.isPlayerControlled &&
          !v.hasExitedIntersection &&
          !v.isSlipLane &&
          !v.isUTurn &&
          v.distanceAlongPath < v.stopLineDist - 1.5 &&
          (!v.overtakeState || v.overtakeState === 'none')
        ) {
          const curGL = getGlobalLat(v.laneIndex, v.lateralOffset, lw, armGeom.inLaneCenters);
          const maxGL = armGeom.halfMedian + armGeom.inWidth + (v.shoulderSneakActive ? 0.3 : 0.1) - Math.min(0.1, v.width * 0.15);
          if (curGL > maxGL) {
            v.targetLateralOffset -= curGL - maxGL;
            const pushIn = Math.min(0.12, curGL - maxGL);
            v.lateralOffset -= pushIn;
            v.x -= Math.sin(v.heading) * pushIn;
            v.y += Math.cos(v.heading) * pushIn;
          }
        }
        updateArticulatedTrailer(v, articulationEnabled, dt);
        updateMotorcycleLean(v, dt);
      } else {
        const pt = sampleWithLateralOffset(
          v.path,
          v.distanceAlongPath,
          v.lateralOffset,
          v.isReversing ? -v.lateralVelocity : v.lateralVelocity,
          v.speed,
          WHEELBASE_BY_CLASS[v.vClass],
          v.vClass
        );
        v.x = pt.x;
        v.y = pt.y;
        v.heading = pt.heading;
        v.vx = Math.cos(pt.heading) * v.speed;
        v.vy = Math.sin(pt.heading) * v.speed;
        updateArticulatedTrailer(v, articulationEnabled, dt);
        updateMotorcycleLean(v, dt);
      }
    }
    if (toRemove.size > 0) {
      this.vehicles = this.vehicles.filter((v) => !toRemove.has(v.id));
    }
    enforceParallelLateralSeparation(
      this.vehicles,
      lwDefault,
      this.compiledTopology.armsById,
      this.spatialHash,
      this.queryBufB,
      0.1,
      this.config.physicsMode === 'legacy-rail'
    );
    // True 2D OBB/SAT separation across ALL zones (intersection box, exit legs, slip lanes, U-turns & trailer OBBs)
    resolveAllZoneOBBSeparation(
      this.vehicles,
      this.spatialHash,
      this.queryBufB,
      0.14,
      this.compiledTopology.armsById
    );
  }

  private countQueue(): number {
    return this.vehicles.filter((v) => v.distanceAlongPath < v.stopLineDist && v.speed < QUEUE_SPEED_THRESHOLD).length;
  }

  private countQueueForArm(armId: string): number {
    return this.vehicles.filter(
      (v) => v.originArm === armId && v.distanceAlongPath < v.stopLineDist && v.speed < QUEUE_SPEED_THRESHOLD
    ).length;
  }

  public getActiveQueueCount(): number {
    return this.countQueue();
  }

  /**
   * Zero-allocation pose sync for 60fps canvas rendering between throttled full snapshots.
   * Returns false if the vehicle roster changed and a full getSnapshot() is needed.
   */
  public syncRenderSnapshot(snap: SimSnapshot): boolean {
    const src = this.vehicles;
    const dst = snap.vehicles;
    if (src.length !== dst.length) return false;
    for (let i = 0; i < src.length; i++) {
      if (src[i].id !== dst[i].id) return false;
    }
    for (let i = 0; i < src.length; i++) {
      const s = src[i];
      const d = dst[i];
      d.x = s.x;
      d.y = s.y;
      d.heading = s.heading;
      d.prevX = s.prevX ?? s.x;
      d.prevY = s.prevY ?? s.y;
      d.prevHeading = s.prevHeading ?? s.heading;
      d.speed = s.speed;
      d.wheelAngle = s.wheelAngle ?? 0;
      d.leanAngle = s.leanAngle ?? 0;
      d.brakingHard = s.brakingHard;
      d.brake = s.brake !== undefined ? +s.brake.toFixed(2) : undefined;
      d.turnSignal = s.turnSignal;
      d.hazardActive = Boolean(s.hazardActive);
      d.trailerX = s.trailerX;
      d.trailerY = s.trailerY;
      d.trailerHeading = s.trailerHeading;
      d.inIncidentId = s.inIncidentId;
    }
    snap.stats.simTime = this.simTime;
    snap.stats.physicsAlpha = this.getPhysicsAlpha();
    if (snap.pakOgah && this.pakOgah.active) {
      snap.pakOgah.wavePhase = this.pakOgah.wavePhase;
    }
    return true;
  }

  public getSnapshot(): SimSnapshot {
    return buildSimSnapshot({
      config: this.config,
      compiledTopology: this.compiledTopology,
      phases: this.phases,
      activePhaseIndex: this.activePhaseIndex,
      activeColor: this.activeColor,
      phaseRemaining: this.phaseRemaining,
      phaseElapsed: this.phaseElapsed,
      cycleNumber: this.cycleNumber,
      signalMode: this.signalMode,
      holdArmId: this.holdArmId,
      vehicles: this.vehicles,
      simTime: this.simTime,
      currentPhaseExited: this.currentPhaseExited,
      currentCycleExited: this.currentCycleExited,
      totalExitedAllTime: this.totalExitedAllTime,
      totalExitedWaitTime: this.totalExitedWaitTime,
      exitedWaitCount: this.exitedWaitCount,
      maxWaitTimeObserved: this.maxWaitTimeObserved,
      rollingExits: this.rollingExits,
      carOvertakeCount: this.carOvertakeCount,
      oncomingOvertakeCount: this.oncomingOvertakeCount,
      yieldConflictCount: this.yieldConflictCount,
      yellowBoxHoldCount: this.yellowBoxHoldCount,
      reverseRecoveryCount: this.reverseRecoveryCount,
      deadlockResolvedCount: this.deadlockResolvedCount,
      markingCrossCount: this.markingCrossCount,
      emergencyServedCount: this.emergencyServedCount,
      emergencyPreemption: this.emergencyPreemption,
      stopGoEvents: this.stopGoEvents,
      activeChallenge: this.activeChallenge,
      challengeElapsed: this.challengeElapsed,
      interventionCooldownSec: this.interventionCooldownSec,
      playerVehicleId: this.playerVehicleId,
      physicsAlpha: this.getPhysicsAlpha(),
      archetypeStats: this.archetypeStats,
      envState: this.envState,
      frictionGrid: this.frictionGrid,
      pedestrians: this.pedestrians,
      sideFriction: this.sideFriction,
      microHazards: this.config.microHazardsEnabled !== false ? this.microHazards.getHazards() : [],
      incidents: this.incidents,
      eventDirector: this.eventDirector,
      pakOgah: this.pakOgah.active ? { ...this.pakOgah } : null,
      phaseHistory: this.phaseHistory,
      cycleHistory: this.cycleHistory,
      getArmDisplayColor: (armId) => this.getArmDisplayColor(armId),
      getArmRightArrowColor: (armId) => this.getArmRightArrowColor(armId),
    });
  }
}
