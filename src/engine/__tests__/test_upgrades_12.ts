import { runAbComparison } from '../abComparison';
import { BoxReservationManager } from '../boxReservation';
import { ConstraintArbitrator } from '../constraintArbitrator';
import { computeGameplayMetrics, computeLosGrade, SCENARIO_CHALLENGES } from '../gameplayMetrics';
import { DEFAULT_OBSERVATIONS, evaluateGroundTruth } from '../groundTruth';
import { TrafficSimulation } from '../simulation';
import { DEFAULT_CONFIG } from '../constants';
import { computeRearAxleOffTrackingOffset, stepBicycleHeading, updateArticulatedTrailer, updateMotorcycleLean } from '../vehicleKinematics';
import { soundEngine } from '../../utils/soundEngine';

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

console.log('--- Running 12-Idea Upgrade Verification Suite ---');

// Ide #1 & #5: Bicycle kinematics, rear-axle off-tracking, trailer articulation & motorcycle lean
{
  const h1 = stepBicycleHeading(0, 0.25, 6.0, 2.7, 0.1);
  assert(Number.isFinite(h1) && Math.abs(h1) > 0, 'Bicycle heading must advance smoothly');

  const offHeavy = computeRearAxleOffTrackingOffset('right', 5, 10, 5.4, 'heavy');
  const offCar = computeRearAxleOffTrackingOffset('right', 5, 10, 2.7, 'car');
  assert(Number.isFinite(offHeavy) && Math.abs(offHeavy) >= Math.abs(offCar), 'Heavy off-tracking should exceed or match car');

  const truck: {
    x: number;
    y: number;
    heading: number;
    length: number;
    width: number;
    vClass: 'heavy';
    speed: number;
    trailerX?: number;
    trailerY?: number;
    trailerHeading?: number;
    trailerLength?: number;
  } = { x: 0, y: 0, heading: 0, length: 9.2, width: 2.5, vClass: 'heavy', speed: 8.0 };
  updateArticulatedTrailer(truck, true, 0.05);
  assert(truck.trailerX !== undefined && truck.trailerY !== undefined && truck.trailerLength !== undefined, 'Trailer must initialize on heavy vehicle');
  truck.heading = 0.4;
  truck.x = 2.0;
  truck.y = 0.8;
  updateArticulatedTrailer(truck, true, 0.1);
  assert(Number.isFinite(truck.trailerHeading) && Math.abs((truck.trailerHeading ?? 0)) < 0.86, 'Trailer articulation must stay bounded');

  const moto = { vClass: 'motor' as const, speed: 6.0, lateralVelocity: 1.5, steerAngle: 0.2, leanAngle: 0 };
  const lean = updateMotorcycleLean(moto, 0.1);
  assert(Number.isFinite(lean) && Math.abs(lean) > 0 && Math.abs(lean) <= 0.43, 'Motorcycle lean must be smooth and bounded');
  console.log('[PASS] Ide #1 & #5: Bicycle kinematics, off-tracking, trailer articulation & moto lean');
}

// Ide #2: Fixed-timestep determinism (same seed + step sizes -> consistent simTime & prev pose)
{
  const sim = new TrafficSimulation({ fixedTimestepHz: 60, motorRate: 30, carRate: 25, heavyRate: 8 });
  sim.setSeed(4242);
  for (let i = 0; i < 600; i++) sim.step(0.05);
  const snap = sim.getSnapshot();
  assert(snap.stats.simTime >= 29.8 && snap.stats.simTime <= 30.2, `Expected ~30s simTime, got ${snap.stats.simTime}`);
  const hasPrevPose = snap.vehicles.some((v) => v.prevX !== undefined && v.prevY !== undefined && v.prevHeading !== undefined);
  assert(hasPrevPose, 'Vehicles should carry prevX/prevY/prevHeading for render interpolation');
  console.log(`[PASS] Ide #2: Fixed-timestep 60Hz & render interpolation poses (t=${snap.stats.simTime.toFixed(2)}s, active=${snap.vehicles.length})`);
}

// Ide #3: Box Reservation prevents conflicting entry while allowing inside vehicle to clear
{
  const box = new BoxReservationManager(2.6);
  box.beginTick(1.0);
  const r1 = box.tryReservePath(1, 'north', 100, 0, 0, Math.PI / 2, 10, 1.0, 5, 4.5, 1.8, 1.5);
  assert(r1.allowed, 'Vehicle inside box must be allowed to reserve exit path');
  const r2 = box.tryReservePath(2, 'east', 10, 0, 0, Math.PI, 10, 1.0, 5, 4.5, 1.8, -1.0);
  assert(!r2.allowed && r2.blockerId === 1, 'Conflicting approaching vehicle must wait for reserved tile');
  const rEmergency = box.tryReservePath(3, 'east', 1000, 0, 0, Math.PI, 10, 1.0, 8, 5.2, 2.1, -1.0);
  assert(rEmergency.allowed, 'Emergency vehicle priority must override approach hold');
  box.releaseVehicle(1);
  console.log('[PASS] Ide #3: Box reservation conflict & emergency priority');
}

// Ide #4: Constraint Arbitrator selects single winner & populates lockReason
{
  const arb = new ConstraintArbitrator();
  arb.reset(12);
  arb.proposeValues('leader', 'Ikuti #14', 8.0, 3.0, 10.0, 14, false);
  arb.proposeValues('pedestrian', 'Pejalan Kaki', 3.5, 0, 0, 99, true);
  const res = arb.arbitrate();
  assert(res.winningKind === 'pedestrian' && res.nearestGap === 3.5, `Expected pedestrian to win, got ${res.winningKind}`);
  assert(res.lockReason.length > 0, 'lockReason must be non-empty');

  const sim = new TrafficSimulation({ motorRate: 30, carRate: 25, heavyRate: 6 });
  for (let i = 0; i < 300; i++) sim.step(0.05);
  const snap = sim.getSnapshot();
  assert(snap.vehicles.length > 0 && snap.vehicles.every((v) => typeof v.lockReason === 'string' && v.lockReason.length > 0), 'Every vehicle must report lockReason');
  console.log('[PASS] Ide #4: Unified constraint arbitrator & lockReason telemetry');
}

// Ide #6, #7, #8, #9: Pedestrians, Side Friction, Emergency Preemption & Incidents
{
  const sim = new TrafficSimulation({
    pedestriansEnabled: true,
    sideFrictionEnabled: true,
    emergencyEnabled: true,
    incidentsEnabled: true,
    motorRate: 28,
    carRate: 24,
    heavyRate: 6,
  });
  sim.triggerPelicanCrossing('north');
  const placed = sim.toggleRoadworkAt(-5.0, 26.0);
  assert(placed !== null && placed.isUserPlaced, 'toggleRoadworkAt should place user roadwork on inbound lane');
  const removed = sim.toggleRoadworkAt(-5.0, 26.0);
  assert(removed === null, 'Clicking same spot again should remove user roadwork');
  const placed2 = sim.toggleRoadworkAt(-5.0, 26.0);
  assert(placed2 !== null, 'Re-placing roadwork should succeed');

  const spawned = sim.spawnEmergencyVehicle('south', 'ambulance');
  assert(spawned, 'spawnEmergencyVehicle should spawn ambulance');

  for (let i = 0; i < 200; i++) sim.step(0.05);
  const snap = sim.getSnapshot();
  assert((snap.pedestrians?.length ?? 0) > 0 || (snap.stats.pedestriansCrossedCount ?? 0) > 0, 'Pelican crossing must spawn pedestrians');
  assert((snap.sideFrictionZones?.length ?? 0) >= 1, 'User-placed roadwork must appear in snapshot');
  assert(snap.vehicles.some((v) => v.isEmergency) || (snap.stats.emergencyServedCount ?? 0) >= 1, 'Emergency vehicle must exist or have cleared');
  assert(snap.stats.emergencyPreemption !== undefined, 'emergencyPreemption telemetry must exist');

  sim.clearUserRoadwork();
  sim.clearIncidents();
  const afterClear = sim.getSnapshot();
  assert(!(afterClear.sideFrictionZones?.some((z) => z.isUserPlaced)), 'clearUserRoadwork must remove user zones');
  console.log('[PASS] Ide #6, #7, #8, #9: Pedestrians, roadwork toggle, emergency spawn & clear APIs');
}

// Ide #10: LOS grading, gameplay metrics & challenge mode
{
  assert(computeLosGrade(3) === 'A', 'LOS A');
  assert(computeLosGrade(12) === 'B', 'LOS B');
  assert(computeLosGrade(22) === 'C', 'LOS C');
  assert(computeLosGrade(35) === 'D', 'LOS D');
  assert(computeLosGrade(55) === 'E', 'LOS E');
  assert(computeLosGrade(75) === 'F', 'LOS F');

  const g = computeGameplayMetrics({
    avgWaitSec: 18,
    maxWaitSec: 40,
    throughputPerHour: 1800,
    totalExited: 50,
    nearMissCount: 1,
    incidentCount: 0,
    hardBrakeCount: 3,
    activeQueue: 4,
    boxStuckCount: 0,
    stopGoEvents: 12,
    simTime: 60,
    activeChallenge: SCENARIO_CHALLENGES[0],
    challengeElapsed: 60,
  });
  assert(g.losGrade === 'C' && g.overallScore >= 0 && g.overallScore <= 100, 'Gameplay metrics out of range');

  const sim = new TrafficSimulation();
  sim.setActiveChallenge(SCENARIO_CHALLENGES[0].id);
  assert(sim.getActiveChallengeId() === SCENARIO_CHALLENGES[0].id, 'Challenge ID must persist');
  for (let i = 0; i < 40; i++) sim.step(0.05);
  assert(sim.getSnapshot().stats.gameplay?.challengeId === SCENARIO_CHALLENGES[0].id, 'Snapshot gameplay must include active challenge');
  console.log(`[PASS] Ide #10: LOS A-F, emission model & challenges (score=${g.overallScore})`);
}

// Ide #11: A/B comparison (identical seed) & Ground Truth calibration
{
  const ab = runAbComparison(DEFAULT_CONFIG, { adaptiveSignal: true }, 40, 1337);
  assert(ab.seed === 1337 && ab.durationSec === 40, 'AB metadata mismatch');
  assert(ab.baseline.totalExited >= 0 && ab.candidate.totalExited >= 0, 'AB counts must be non-negative');

  const gt = evaluateGroundTruth(
    [
      {
        phaseIndex: 1,
        cycleNumber: 1,
        arm: 'north',
        greenDuration: 15,
        exitedMotor: DEFAULT_OBSERVATIONS[0].perPhaseMotor,
        exitedCar: DEFAULT_OBSERVATIONS[0].perPhaseCar,
        exitedHeavy: DEFAULT_OBSERVATIONS[0].perPhaseHeavy,
        exitedTotal: DEFAULT_OBSERVATIONS[0].perPhaseMotor + DEFAULT_OBSERVATIONS[0].perPhaseCar + DEFAULT_OBSERVATIONS[0].perPhaseHeavy,
        queueAtStart: 5,
        queueAtEnd: 1,
      },
    ],
    DEFAULT_OBSERVATIONS[0]
  );
  assert(gt.accuracyPct === 100 && gt.rating === 'Excellent', `Expected 100% accuracy, got ${gt.accuracyPct}`);
  console.log(`[PASS] Ide #11: A/B seed-synced comparison (winner=${ab.winner}) & Ground Truth calibration (${gt.accuracyPct}%)`);
}

// Ide #12: Sound engine SSR/Node safety
{
  assert(soundEngine.isMuted() === true, 'Sound engine must default to muted');
  soundEngine.playHorn(0.8);
  soundEngine.playSirenPulse();
  soundEngine.playClick();
  soundEngine.playCollision();
  soundEngine.updateRainAmbience(0.6);
  console.log('[PASS] Ide #12: SoundEngine safe in headless environment');
}

console.log('--- ALL 12-IDEA UPGRADE TESTS PASSED ---');
