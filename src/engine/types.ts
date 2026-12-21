import {
  ActiveSignalSnapshot,
  EnvironmentConfig,
  IntersectionTopology,
  MovementKind,
  SignalPhasePreset,
  TimeOfDayMode,
  WeatherCondition,
} from './topologyTypes';

export type ArmId = 'north' | 'east' | 'south' | 'west';
export type TurnIntent = 'left' | 'straight' | 'right';
export type VehicleClass = 'motor' | 'car' | 'heavy';
export type SignalColor = 'green' | 'yellow' | 'red';
export type DriverArchetype =
  | 'defensive'
  | 'commuter'
  | 'hurried'
  | 'courier'
  | 'transit'
  | 'logistics';

export type VehicleIntentTag =
  | 'cruise'
  | 'glosa'
  | 'rhk_pack'
  | 'peek'
  | 'yield'
  | 'yellow_box'
  | 'overtake'
  | 'handshake'
  | 'tailgate_yield'
  | 'caution'
  | 'dilemma_commit'
  | 'reverse'
  | 'inching'
  | 'early_creep'
  | 'lane_dive'
  | 'hazard_dodge';

export interface MapOverlayLayers {
  /** Under-chassis archetype accent + zoom-adaptive screen-space badge pills */
  identity: boolean;
  /** Event-driven overtake arcs, yield chevrons, yellow-box hold ticks, peek cones, wide-swing arcs, V2V radar */
  tacticalCues: boolean;
  /** Pairwise social interaction vectors: tailgate pressure, cooperative handshake, flanking cushion */
  socialVectors: boolean;
  /** Salient-only frustration (>0.5) & post-incident caution recovery bars */
  emotionBars: boolean;
  /** Geospatial driver-behavior friction heatmap overlay on asphalt */
  frictionHeatmap: boolean;
}

export interface FrictionHeatmapSnapshot {
  gridSize: number;
  extentMeters: number;
  maxVal: number;
  /** Total intensity across all archetypes (length = gridSize * gridSize) */
  total: number[];
  /** Per-archetype intensity grids (length = gridSize * gridSize each) */
  byArchetype: Record<DriverArchetype, number[]>;
}

export interface DriverProfileMix {
  cautiousPct: number;
  normalPct: number;
  aggressivePct: number;
  courierShare?: number;
  preset?: 'balanced' | 'orderly' | 'rush-hour' | 'courier-dense' | 'night-logistics' | 'custom';
}

export interface SimConfig {
  // Road Geometry (unified: roadWidthPerDirection = lanesPerDirection * laneWidth)
  laneWidth: number;             // meters per lane (2.8 - 4.2m)
  roadWidthPerDirection: number; // derived meters (lanesPerDirection * laneWidth)
  roadLength: number;            // meters approach length (40 - 200m)
  lanesPerDirection: number;     // 1 - 4 lanes

  // Traffic Mix (total arrival rate across all arms in vehicles/min)
  motorRate: number;             // vehicles/min total across all arms
  carRate: number;
  heavyRate: number;

  // Turn probabilities (must sum to 100)
  turnLeftPct: number;
  turnStraightPct: number;
  turnRightPct: number;
  uTurnPct?: number;             // optional U-turn percentage when U-turn bays are present

  // Signal Timing (seconds)
  greenDuration: number;         // seconds (base or max green)
  armGreenDurations?: Record<ArmId, number>; // optional per-arm green duration (seconds)
  yellowDuration: number;        // seconds
  allRedDuration: number;        // seconds
  adaptiveSignal: boolean;       // enable dynamic green extension
  armWeights?: Record<ArmId, number>; // relative demand weight per arm
  signalPhasePreset?: SignalPhasePreset; // 4-phase-split | 2-phase-simultaneous | 3-phase | 4-phase-protected-right | custom

  // Indonesian Traffic & Road Metadata
  leftTurnOnRed: boolean;        // Belok Kiri Langsung (LTOR)
  motorSwarmMode: boolean;       // 3-4 column motorcycle packing & tighter seepage
  motorBoxEnabled: boolean;      // Kotak Khusus Sepeda Motor / RHK visual & stop-line pocket
  hasMedian: boolean;            // whether approach arms have a physical center median
  armNames?: Record<ArmId, string>; // optional real street names per arm

  // v2 Smart AI, Yellow Box, Environment & Custom Draw Topology
  yellowBoxEnabled?: boolean;    // Yellow Box Junction anti-gridlock enforcement & visual
  driverDiscipline?: number;     // 0.0 (chaotic) .. 1.0 (strictly disciplined), default 0.72
  driverProfileMix?: DriverProfileMix; // Rider/driver type distribution mix & preset
  smartOvertaking?: boolean;     // MOBIL active car/motor overtaking (default true)
  oncomingOvertaking?: boolean;  // Allow overtaking via oncoming lane when no physical median (default true)
  connectedVehicleRatio?: number; // 0.0 .. 1.0 share of V2V/CAV-equipped vehicles (default 0.0)
  environment?: EnvironmentConfig; // Time-of-Day demand curve + Weather physics
  customTopology?: IntersectionTopology; // Optional custom topology created in Draw page or Giwangan blueprint

  // Driver Intelligence v2 extended config toggles for the 12-idea realism & gameplay suite
  pedestriansEnabled?: boolean;  // Zebra cross & pelican crossing pedestrians (default true)
  sideFrictionEnabled?: boolean; // Curbside parked vehicles & roadwork cones (default true)
  microHazardsEnabled?: boolean; // Road surface micro-hazards: potholes, puddles, speed bumps (default true)
  emergencyEnabled?: boolean;    // Occasional ambulance/fire truck with signal preemption (default true)
  incidentsEnabled?: boolean;    // Near-miss TTC & rare fender-bender/breakdown lane blocks (default true)
  articulationEnabled?: boolean; // Articulated trailer hitch physics for heavy vehicles (default true)
  fixedTimestepHz?: number;      // Deterministic physics rate (default 60)
  physicsMode?: '2d-bicycle' | 'legacy-rail'; // True 2D bicycle physics (default '2d-bicycle')
  directorEnabled?: boolean;     // Live random-event director in sandbox (auto-on in challenges)
  cameraShakeEnabled?: boolean;  // Subtle camera micro-shake on collisions (default true)

  // Optional scenario metadata for Excel evaluation report & landmark rendering
  environmentId?: string;
  scenarioName?: string;
  scenarioNotes?: string;
}

export type LosGrade = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';
export type RankGrade = 'S' | 'A' | 'B' | 'C' | 'D' | 'F';
export type SignalControlMode = 'auto' | 'hold' | 'all-red' | 'flash-yellow';

export interface ManualInputState {
  throttle: number; // 0..1
  brake: number;    // 0..1
  steer: number;    // -1 (left) .. +1 (right)
  handbrake?: boolean;
  horn?: boolean;
}

export interface DetectorLoopState {
  near: boolean;      // 0..8m upstream of stop line
  far: boolean;       // 25..40m upstream of stop line
  occupancy: number;  // 0..1
}

export interface ActiveDirectorEvent {
  id: string;
  kind: 'sudden_downpour' | 'school_crossing' | 'emergency_convoy' | 'truck_breakdown' | 'sensor_blackout';
  label: string;
  desc: string;
  remainingSec: number;
  durationSec: number;
}

export interface Pedestrian {
  id: number;
  armId: string;
  x: number;
  y: number;
  heading: number;
  speed: number;
  crossingSide: 'in' | 'out';
  state: 'waiting' | 'crossing' | 'done';
  isJaywalking?: boolean;
  waitTime: number;
  vx?: number;
  vy?: number;
  panicLevel?: number; // 0..1
  groupKind?: 'normal' | 'school' | 'market';
}

export interface SideFrictionZone {
  id: number;
  armId: string;
  laneIndex: number;
  distanceAlongPath: number;
  x: number;
  y: number;
  heading: number;
  width: number;
  length: number;
  kind: 'angkot-stop' | 'roadwork' | 'parked';
  remainingSec: number;
  isUserPlaced?: boolean;
  label?: string;
  phase?: 'approaching' | 'stopped' | 'boarding' | 'departing' | 'static';
  hazardBlink?: boolean;
  taperLength?: number;
  flagmanState?: 'go' | 'stop';
}

export interface RoadMicroHazard {
  id: number;
  armId: string;
  laneIndex: number;
  distanceAlongPath: number;
  x: number;
  y: number;
  heading: number;
  radius: number;
  kind: 'pothole' | 'puddle' | 'speed-bump';
  severity: number; // 0.3 .. 1.0
}

export interface IncidentEvent {
  id: number;
  x: number;
  y: number;
  heading: number;
  armId: string;
  vehicleIds: number[];
  severity: 'fender-bender' | 'breakdown';
  remainingSec: number;
  radius: number;
  resolved: boolean;
}

export interface EmergencyPreemptionState {
  active: boolean;
  armId: string | null;
  vehicleId: number | null;
  kind?: 'ambulance' | 'fire';
  etaSec?: number;
}

export interface GameplayMetrics {
  losGrade: LosGrade;
  safetyScore: number;      // 0..100
  efficiencyScore: number;  // 0..100
  ecoScore: number;         // 0..100
  overallScore: number;     // 0..100
  fuelLitersEst: number;
  co2KgEst: number;
  stopGoEvents: number;
  challengeId?: string | null;
  challengeLabel?: string;
  challengeTimeLeft?: number;
  challengeCompleted?: boolean;
  challengePassed?: boolean;
  challengeSummary?: string;
  comboCount?: number;
  comboMultiplier?: number;
  maxCombo?: number;
  scoreTotal?: number;
  stars?: 0 | 1 | 2 | 3;
  rank?: RankGrade;
  activeEventLabel?: string;
  activeEventRemaining?: number;
  interventionCooldownSec?: number;
}

export interface GroundTruthObservation {
  label: string;
  perPhaseMotor: number;
  perPhaseCar: number;
  perPhaseHeavy: number;
  avgWaitSec?: number;
}

export interface GroundTruthResult {
  simAvgMotor: number;
  simAvgCar: number;
  simAvgHeavy: number;
  simAvgTotal: number;
  obsTotal: number;
  maeTotal: number;
  mapePct: number;
  rmseTotal: number;
  accuracyPct: number;
  rating: 'Excellent' | 'Good' | 'Fair' | 'Needs Calibration';
}

export interface Point2D {
  x: number;
  y: number;
}

export type MicroVehicleClass = 'standard' | 'ojol' | 'slow_utility' | 'taxi';

export interface PakOgahState {
  active: boolean;
  x: number;
  y: number;
  allowAxis: 'NS' | 'EW';
  switching: boolean;
  phaseTimer: number;
  wavePhase: number;
}

export interface Vehicle {
  id: number;
  vClass: VehicleClass;
  spriteKey: string;             // path under /assets/vehicles/
  originArm: string;             // 'north'|'east'|'south'|'west' or custom arm id
  destArm: string;
  turn: MovementKind;
  laneIndex: number;             // 0 = innermost (near median), L-1 = outermost (near curb)
  destLaneIndex?: number;
  lateralOffset: number;         // meters offset inside lane (+ = left/curb, - = right/median/oncoming)
  length: number;                // meters
  width: number;                 // meters
  maxSpeed: number;              // m/s
  maxAccel: number;              // m/s^2
  comfortDecel: number;          // m/s^2
  minGap: number;                // m
  timeHeadway: number;           // s
  speed: number;                 // m/s
  distanceAlongPath: number;     // meters from spawn
  totalPathLength: number;       // meters
  stopLineDist: number;          // meters from spawn to stop line
  exitLineDist: number;          // meters from spawn to intersection exit
  x: number;                     // world meters (+X East, +Y South)
  y: number;                     // world meters
  heading: number;               // radians (0 = East/+X, -PI/2 = North/-Y)
  hasExitedIntersection: boolean;
  waitingTime: number;           // seconds spent v < QUEUE_SPEED_THRESHOLD (1.2 m/s)
  laneChangeDir?: 'left' | 'right' | null;
  turnSignal?: 'left' | 'right' | null;
  profile?: 'cautious' | 'normal' | 'aggressive';
  archetype?: DriverArchetype;
  frustration?: number;
  isConnected?: boolean;
  isSlipLane?: boolean;
  isUTurn?: boolean;
  overtakeState?: 'none' | 'pull_out' | 'passing' | 'merge_back' | 'abort';
  isYielding?: boolean;
  holdingYellowBox?: boolean;
  brakingHard?: boolean;
  isReversing?: boolean;
  crossingMarking?: boolean;
  // Driver Intelligence v2 tactical & social telemetry (primitives only)
  occlusionPeekActive?: boolean;
  wideSwingState?: 'none' | 'pre_swing' | 'turning';
  tailgatePressure?: number;
  cautionTimer?: number;
  pendingLaneChangeDir?: 'left' | 'right' | null;
  overtakeTargetId?: number;
  yieldTargetId?: number;
  leaderId?: number;
  handshakePartnerId?: number;
  flankingHazard?: number;
  rhkAnticipating?: boolean;
  svoAngle?: number;
  intentTag?: VehicleIntentTag;
  // 12-idea physics, articulation, emergency, & constraint diagnostics
  prevX?: number;
  prevY?: number;
  prevHeading?: number;
  wheelAngle?: number;
  leanAngle?: number;
  trailerX?: number;
  trailerY?: number;
  trailerHeading?: number;
  trailerLength?: number;
  trailerWidth?: number;
  isEmergency?: boolean;
  emergencyKind?: 'ambulance' | 'fire';
  lockReason?: string;
  blockerId?: number;
  ttcMin?: number;
  inIncidentId?: number;
  // 2D bicycle, friction-circle, powertrain & manual-drive telemetry
  vx?: number;
  vy?: number;
  angularVel?: number;
  slipAngle?: number;
  slipRatio?: number;
  gLat?: number;
  gLon?: number;
  throttle?: number;
  brake?: number;
  gear?: number;
  rpmRatio?: number;
  loadFactor?: number;
  isPlayerControlled?: boolean;
  damage?: number;
  impactTimer?: number;
  microClass?: MicroVehicleClass;
  hazardActive?: boolean;
  shoulderSneakActive?: boolean;
  dropOffState?: 'none' | 'pull_in' | 'stopped' | 'pull_out';
}

export interface PhaseRecord {
  phaseIndex: number;
  cycleNumber: number;
  arm: ArmId;
  phaseArmIds?: string[];
  phaseLabel?: string;
  greenDuration: number;
  exitedMotor: number;
  exitedCar: number;
  exitedHeavy: number;
  exitedTotal: number;
  queueAtStart: number;
  queueAtEnd: number;
}

export interface CycleRecord {
  cycleNumber: number;
  totalDuration: number;
  totalGreenDuration?: number;
  exitedMotor: number;
  exitedCar: number;
  exitedHeavy: number;
  exitedTotal: number;
  avgQueue: number;
}

export interface SignalState {
  activeArm: ArmId;
  activeColor: SignalColor;
  phaseRemaining: number;        // seconds remaining in current sub-phase
  phaseElapsed: number;
  cycleNumber: number;
  armLights: Record<ArmId, SignalColor>;
  // Multi-phase & arbitrary-arm signal extension
  multiPhase?: ActiveSignalSnapshot;
  mode?: SignalControlMode;
  holdArmId?: string | null;
  detectorLoops?: Record<string, DetectorLoopState>;
}

export interface EnvironmentTelemetry {
  timeMode: TimeOfDayMode;
  clockHour: number;
  clockLabel: string;
  periodLabel: string;
  demandMultiplier: number;
  weather: WeatherCondition;
  weatherLabel: string;
  friction: number;
  rainIntensity: number;
  ambientDarkness: number;
}

export interface ArchetypeStat {
  exited: number;
  totalWait: number;
  avgWait: number;
  overtakes: number;
  markingCrosses: number;
  activeCount: number;
  // Driver Intelligence v2 extended per-archetype counters
  hardBrakes?: number;
  yieldsGiven?: number;
  yellowBoxHolds?: number;
  tailgateYields?: number;
  handshakes?: number;
  avgFrustration?: number;
  avgSpeed?: number;
}

export interface SimStats {
  simTime: number;               // total elapsed sim seconds
  currentPhaseExited: { motor: number; car: number; heavy: number; total: number };
  currentCycleExited: { motor: number; car: number; heavy: number; total: number };
  totalExitedAllTime: number;
  avgWaitTime: number;           // seconds per exited vehicle
  maxWaitTime: number;           // max observed waiting time (seconds)
  throughputPerHour: number;     // projected vehicles/hour
  rollingThroughputPerHour?: number; // rolling 60s window vehicles/hour
  rollingAvgWaitTime?: number;       // rolling 60s window average wait time
  boxStuckCount: number;         // vehicles stalled inside intersection box > 2s
  activeQueueCount: number;
  queueByArm: Record<ArmId, number>;
  queueByArmId?: Record<string, number>; // supports arbitrary N-arm IDs
  carOvertakeCount?: number;
  oncomingOvertakeCount?: number;
  yieldConflictCount?: number;
  yellowBoxHoldCount?: number;
  reverseRecoveryCount?: number;
  deadlockResolvedCount?: number;
  markingCrossCount?: number;
  nearMissCount?: number;
  incidentCount?: number;
  activeIncidentCount?: number;
  pedestriansCrossedCount?: number;
  activePedestrianCount?: number;
  activeSideFrictionCount?: number;
  emergencyServedCount?: number;
  emergencyPreemption?: EmergencyPreemptionState;
  gameplay?: GameplayMetrics;
  activeDirectorEvent?: ActiveDirectorEvent | null;
  playerVehicleId?: number | null;
  physicsAlpha?: number;
  driverStats?: Record<DriverArchetype, ArchetypeStat>;
  environment?: EnvironmentTelemetry;
  phaseHistory: PhaseRecord[];   // newest first
  cycleHistory: CycleRecord[];   // newest first
}

export interface SimSnapshot {
  config: SimConfig;
  signal: SignalState;
  vehicles: Vehicle[];
  stats: SimStats;
  frictionGrid?: FrictionHeatmapSnapshot;
  pedestrians?: Pedestrian[];
  sideFrictionZones?: SideFrictionZone[];
  microHazards?: RoadMicroHazard[];
  incidents?: IncidentEvent[];
  pakOgah?: PakOgahState | null;
}
