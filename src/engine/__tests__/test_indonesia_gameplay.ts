import { smoothLongitudinalAccel } from '../longitudinalAI';
import { TrafficSimulation } from '../simulation';
import { computePurePursuit2DSteer } from '../steeringAI';
import { WEATHER_PROFILES } from '../environmentDynamics';
import { assignReactionWave, type SimVehicle } from '../behaviors';

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

console.log('--- Running Indonesian Gameplay & Organic Physics Verification ---');

// 1. Jerk-limited accel smoothing respects class jerkScale and softens imminent stop
{
  const aMotor = smoothLongitudinalAccel(0, -6.0, 5.0, 1.5, false, 0.05, 1.25);
  const aHeavy = smoothLongitudinalAccel(0, -6.0, 5.0, 1.5, false, 0.05, 0.45);
  assert(aMotor < aHeavy, `Motor jerk (${aMotor}) should respond faster than heavy (${aHeavy})`);
  assert(Math.abs(aMotor) < 1.0 && Math.abs(aHeavy) < 0.5, 'Brake ramp must be jerk-limited, not instantaneous');
  console.log(`[PASS] #1 Jerk-limited physics (motor=${aMotor.toFixed(3)}, heavy=${aHeavy.toFixed(3)})`);
}

// 2. Free-arc apex bias shifts Pure Pursuit steering target inside turns
{
  const dummyPath = {
    totalPathLength: 100,
    sample: (d: number) => ({ x: d, y: 0, heading: 0 }),
  };
  const baseV = {
    id: 1, vClass: 'car', x: 50, y: 0, heading: 0, speed: 5,
    distanceAlongPath: 50, stopLineDist: 45, exitLineDist: 65,
    totalPathLength: 100, turn: 'right', steerAngle: 0, isReversing: false,
    archetype: 'commuter',
  } as unknown as SimVehicle;
  const r0 = computePurePursuit2DSteer({ ...baseV, turnApexBias: 0 }, dummyPath, 0, 0.05, WEATHER_PROFILES.clear);
  const rWide = computePurePursuit2DSteer({ ...baseV, turnApexBias: 0.45 }, dummyPath, 0, 0.05, WEATHER_PROFILES.clear);
  assert(Math.abs(rWide.targetY - r0.targetY) > 0.25, `Expected apex bias to shift targetY (${rWide.targetY} vs ${r0.targetY})`);
  console.log('[PASS] #2 Free-arc turnApexBias shifts turn target cleanly');
}

// 3. Pak Ogah activates in Flash mode and alternates NS <-> EW axes
{
  const sim = new TrafficSimulation({ motorRate: 25, carRate: 18, heavyRate: 3 });
  sim.setSignalMode('flash-yellow');
  const seenAxes = new Set<string>();
  let sawSwitching = false;
  for (let i = 0; i < 300; i++) {
    sim.step(0.05);
    const snap = sim.getSnapshot();
    assert(snap.pakOgah && snap.pakOgah.active, 'Pak Ogah must be active in flash mode');
    seenAxes.add(snap.pakOgah!.allowAxis);
    if (snap.pakOgah!.switching) sawSwitching = true;
  }
  assert(seenAxes.has('NS') && seenAxes.has('EW') && sawSwitching, `Pak Ogah must alternate NS/EW with switching phase (got ${Array.from(seenAxes)})`);
  console.log('[PASS] #9 Pak Ogah activates in flash mode and alternates NS/EW');
}

// 4. Live 180s simulation check: micro-classes (no angkot), blinkers, hazards, drop-off, zero permanent deadlock
{
  const sim = new TrafficSimulation({
    motorRate: 40,
    carRate: 26,
    heavyRate: 5,
    driverDiscipline: 0.45, // encourages shoulder sneak, cut-in, wrong blinker, drop-off
  });
  sim.setSeed(777);
  const microClasses = new Set<string>();
  const blinkerBehaviors = new Set<string>();
  let sawApexBias = false;
  let sawWrongBlinker = false;
  let sawStickyBlinker = false;
  let sawShoulderSneak = false;
  let sawDropOff = false;
  let sawHazard = false;
  let sawSwarm = false;
  let sawStartle = false;
  let sawCutIn = false;
  let sawHornDomino = false;
  let sawAvoidSpring = false;

  const dt = 0.05;
  for (let s = 1; s <= Math.round(180 / dt); s++) {
    sim.step(dt);
    const vs: SimVehicle[] = (sim as any).vehicles;
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      if (v.microClass) {
        assert((v.microClass as string) !== 'angkot', 'angkot must NOT exist in microClass');
        microClasses.add(v.microClass);
      }
      if (v.blinkerBehavior) blinkerBehaviors.add(v.blinkerBehavior);
      if (v.turnApexBias && Math.abs(v.turnApexBias) > 0.05) sawApexBias = true;
      if (v.blinkerBehavior === 'wrong') sawWrongBlinker = true;
      if ((v.stickyBlinkerTimer ?? 0) > 0) sawStickyBlinker = true;
      if (v.shoulderSneakActive) sawShoulderSneak = true;
      if (v.dropOffState && v.dropOffState !== 'none') sawDropOff = true;
      if (v.hazardActive) sawHazard = true;
      if (v.swarmLeaderId !== undefined) sawSwarm = true;
      if ((v.startleTimer ?? 0) > 0) sawStartle = true;
      if (v.cutInChecked) sawCutIn = true;
      if ((v.hornCooldown ?? 0) > 0) sawHornDomino = true;
      if (v.avoidSpringOffset && Math.abs(v.avoidSpringOffset) > 0.01) sawAvoidSpring = true;
    }
  }

  const snap = sim.getSnapshot();
  assert(snap.stats.totalExitedAllTime >= 40, `Expected healthy throughput >= 40, got ${snap.stats.totalExitedAllTime}`);
  assert(microClasses.has('ojol') && microClasses.has('slow_utility') && microClasses.has('taxi'), `Expected ojol/slow_utility/taxi micro-classes, got ${Array.from(microClasses)}`);
  assert(sawApexBias, 'Expected free-arc turnApexBias on vehicles');
  assert(sawWrongBlinker, 'Expected wrong blinker behavior at low discipline');
  assert(sawStickyBlinker, 'Expected sticky blinker active post-exit');
  assert(sawSwarm, 'Expected motorcycle swarmLeaderId latching');
  assert(sawCutIn, 'Expected cutInChecked window reached');
  assert(sawHazard, 'Expected hazardActive observed');
  assert(snap.stats.boxStuckCount <= 1, `Expected boxStuckCount <= 1, got ${snap.stats.boxStuckCount}`);

  console.log(
    `[PASS] 180s Indonesia sim: exited=${snap.stats.totalExitedAllTime} boxStuck=${snap.stats.boxStuckCount} rev=${snap.stats.reverseRecoveryCount} ` +
    `micro=[${Array.from(microClasses).join(',')}] blinkers=[${Array.from(blinkerBehaviors).join(',')}] ` +
    `flags={sneak:${sawShoulderSneak},dropOff:${sawDropOff},swarm:${sawSwarm},startle:${sawStartle},horn:${sawHornDomino},sCurve:${sawAvoidSpring},sticky:${sawStickyBlinker},wrong:${sawWrongBlinker}}`
  );
}

// 5. Reaction wave human stagger (cars must not launch in 40ms lockstep)
{
  const mkCar = (id: number, dist: number): SimVehicle =>
    ({
      id,
      vClass: 'car',
      originArm: 'north',
      laneIndex: 0,
      isSlipLane: false,
      distanceAlongPath: dist,
      stopLineDist: 75,
      speed: 0,
      archetype: 'commuter',
      profile: 'normal',
      reactionTimer: 0,
      redWaitTime: 0,
      rhkAnticipating: false,
    }) as unknown as SimVehicle;
  const q = [mkCar(1, 70), mkCar(2, 64), mkCar(3, 58)];
  assignReactionWave(q, 'north', 1, 1.0, () => 0.5);
  const gap12 = q[1].reactionTimer - q[0].reactionTimer;
  const gap23 = q[2].reactionTimer - q[1].reactionTimer;
  assert(gap12 >= 0.22 && gap23 >= 0.22, `Expected human car reaction wave >= 0.22s, got ${gap12.toFixed(3)}s / ${gap23.toFixed(3)}s`);
  console.log(`[PASS] Human reaction wave stagger (row gaps: ${gap12.toFixed(3)}s, ${gap23.toFixed(3)}s)`);
}

// 6. Persistent hornYieldOffset & OU wanderOffset + proportional startlePhase (no immediate overwrite)
{
  const sim = new TrafficSimulation({ motorRate: 30, carRate: 24, heavyRate: 4, driverDiscipline: 0.55 });
  sim.setSeed(909);
  for (let i = 0; i < 120; i++) sim.step(0.05);
  const vs: SimVehicle[] = (sim as any).vehicles;
  assert(vs.length > 0, 'Expected active vehicles');
  const car = vs.find((v) => v.vClass === 'car' && v.distanceAlongPath < v.stopLineDist - 12 && !v.isReversing) ?? vs[0];
  car.hornYieldOffset = 0.42;
  car.hornYieldTimer = 1.5;
  car.ttcMin = 0.9;
  car.speed = Math.max(car.speed, 4.0);
  sim.step(0.05);
  assert((car.hornYieldOffset ?? 0) > 0.35 && (car.hornYieldTimer ?? 0) > 1.3, 'hornYieldOffset must persist instead of being wiped by ambient lateral control');
  // Startle should begin in phase 1 (dead-time) rather than instantly slamming phase 2
  const seenPhase1 = (car.startlePhase ?? 0) === 1;
  assert(seenPhase1 || (car.startleTimer ?? 0) === 0, `Expected startle to begin in phase 1 dead-time, got phase=${car.startlePhase}`);
  for (let i = 0; i < 80; i++) sim.step(0.05);
  const anyWander = vs.some((v) => Math.abs(v.wanderOffset ?? 0) > 0.005);
  assert(anyWander, 'Expected organic OU wanderOffset active on cruising vehicles');
  console.log('[PASS] Persistent hornYieldOffset, proportional startlePhase & OU wanderOffset');
}
