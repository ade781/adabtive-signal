import { TrafficSimulation } from '../simulation';
import { IncidentSystem } from '../incidentSystem';
import { SpatialHashGrid } from '../spatialHash';
import { SideFrictionSystem } from '../sideFrictionSystem';
import { compileTopology, simConfigToTopology } from '../topologyBuilder';
import { DEFAULT_CONFIG } from '../constants';
import { stepBicycle2D, updateMotorcycleLean } from '../vehicleKinematics';
import { stepPowertrain } from '../tirePhysics';

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

console.log('--- Running Gameplay & Indonesian Physics Suite ---');

// 1. Single-source 2D bicycle reverse & forward continuity + car weight-transfer lag
{
  const v = {
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    heading: 0,
    speed: 4.0,
    vClass: 'car' as const,
    isReversing: false,
    lateralVelocity: 0,
    steerAngle: 0,
    wheelAngle: 0,
    yawLagVel: 0,
  };
  const rFwd = stepBicycle2D(v, 0.25, 1.0, 0.05, 0.9);
  assert(v.x > 0 && v.heading > 0 && Number.isFinite(rFwd.gLat), 'Forward 2D bicycle step must advance pose smoothly');

  const xBeforeRev = v.x;
  v.isReversing = true;
  v.speed = 1.6;
  v.vx = -1.6 * Math.cos(v.heading);
  v.vy = -1.6 * Math.sin(v.heading);
  stepBicycle2D(v, 0.2, 0, 0.05, 0.9);
  assert(v.x < xBeforeRev, 'Reverse 2D bicycle step must move backward along heading');
  console.log('[PASS] 1. Single-source 2D bicycle forward & reverse continuity');
}

// 2. Clutch ramp & heavy loadFactor heterogeneity
{
  const emptyTruck = { vClass: 'heavy' as const, speed: 0.2, maxSpeed: 10, maxAccel: 1.5, comfortDecel: 2.2, loadFactor: 0.85, clutchProgress: 0 };
  const loadedTruck = { vClass: 'heavy' as const, speed: 0.2, maxSpeed: 10, maxAccel: 1.5, comfortDecel: 2.2, loadFactor: 1.45, clutchProgress: 0 };
  const resEmpty = stepPowertrain(emptyTruck, 1.0, 0, 0.05, 0.9);
  const resLoaded = stepPowertrain(loadedTruck, 1.0, 0, 0.05, 0.9);
  assert(resEmpty.ax > resLoaded.ax, `Empty truck ax (${resEmpty.ax.toFixed(2)}) must exceed heavily loaded truck (${resLoaded.ax.toFixed(2)})`);
  assert((loadedTruck.clutchProgress ?? 1) < 0.2, 'Clutch must engage progressively from standstill');
  console.log('[PASS] 2. Clutch-bite ramp & heavy loadFactor inertia differentiation');
}

// 3. Low-speed motorcycle wobble & fan-out lean tilt
{
  const bike = { vClass: 'motor' as const, speed: 1.4, lateralVelocity: 0, steerAngle: 0, leanAngle: 0, wobblePhase: 0.4, stagingAngle: 0.14 };
  let leanChanged = false;
  for (let i = 0; i < 10; i++) {
    const prev = bike.leanAngle;
    updateMotorcycleLean(bike, 0.05);
    if (Math.abs(bike.leanAngle - prev) > 1e-4) leanChanged = true;
  }
  assert(leanChanged && Math.abs(bike.leanAngle) <= 0.43, 'Creeping motorcycle must show subtle dynamic balance wobble');
  console.log('[PASS] 3. Low-speed motorcycle balance wobble & staging lean');
}

// 4. SideFrictionSystem MUST NEVER auto-spawn angkot-stop
{
  const topo = compileTopology(simConfigToTopology(DEFAULT_CONFIG));
  const sf = new SideFrictionSystem();
  let rngState = 42;
  const rng = () => {
    rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
    return rngState / 4294967296;
  };
  let seenParked = false;
  for (let i = 0; i < 2000; i++) {
    sf.step(0.1, topo, true, rng);
    const zones = sf.getZones();
    for (const z of zones) {
      assert(z.kind !== 'angkot-stop', `Auto side friction must NOT spawn angkot-stop, got id=${z.id}`);
      if (z.kind === 'parked') seenParked = true;
    }
  }
  assert(seenParked, 'Auto side friction should still spawn region-universal parked vehicles');
  console.log('[PASS] 4. Zero auto-spawn angkot-stop (universal parked friction only)');
}

// 5. Micro-hazards generation, toggle off, and simulation stability
{
  const simOn = new TrafficSimulation({
    motorRate: 36,
    carRate: 24,
    heavyRate: 6,
    microHazardsEnabled: true,
    driverDiscipline: 0.45,
    sideFrictionEnabled: true,
  });
  simOn.setSeed(777);
  const snapInit = simOn.getSnapshot();
  assert((snapInit.microHazards?.length ?? 0) > 0, 'Micro-hazards must be generated when enabled');

  const simOff = new TrafficSimulation({ microHazardsEnabled: false });
  assert((simOff.getSnapshot().microHazards?.length ?? 0) === 0, 'Micro-hazards must be empty when disabled');

  for (let i = 0; i < 600; i++) {
    simOn.step(0.05);
  }
  const snapEnd = simOn.getSnapshot();
  assert(snapEnd.vehicles.every((v) => Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.speed)), 'All poses must remain finite');
  assert(!(snapEnd.sideFrictionZones?.some((z) => z.kind === 'angkot-stop')), 'Live simulation must never spawn angkot-stop');
  console.log(`[PASS] 5. Micro-hazards (${snapInit.microHazards?.length} active), low-discipline creep & 30s sim stability (exited=${snapEnd.stats.totalExitedAllTime})`);
}

// 6. IncidentSystem anti-recollision loop guard (pair cooldown + post-release immunity)
{
  const incSys = new IncidentSystem();
  const sh = new SpatialHashGrid(10);
  const qBuf: any[] = [];
  let collisions = 0;
  let releasedCount = 0;
  const makeVeh = (id: number, x: number, heading: number, vx: number): any => ({
    id,
    vClass: id === 1 ? 'heavy' : 'motor',
    originArm: id === 1 ? 'east' : 'south',
    destArm: id === 1 ? 'north' : 'east',
    laneIndex: 0,
    lateralOffset: 0,
    targetLateralOffset: 0,
    lateralVelocity: 0,
    length: id === 1 ? 8.0 : 2.1,
    width: id === 1 ? 2.4 : 0.85,
    x,
    y: 0,
    heading,
    speed: Math.abs(vx),
    vx,
    vy: 0,
    distanceAlongPath: 40,
    stopLineDist: 75,
    exitLineDist: 93,
    totalPathLength: 168,
    hasExitedIntersection: false,
    isEmergency: false,
  });
  const a = makeVeh(1, -2.0, 0, 5.0);
  const b = makeVeh(2, 2.0, Math.PI, -5.0);
  const vehs = [a, b];

  for (let i = 0; i < 600; i++) {
    // Re-position head-on after release to simulate the real #607 vs #652 trap
    if (a.inIncidentId === undefined && b.inIncidentId === undefined && collisions > 0) {
      a.x = 0;
      b.x = 0.5;
      a.vx = 4.5;
      b.vx = -4.5;
      a.speed = 4.5;
      b.speed = 4.5;
    }
    sh.rebuild(vehs);
    incSys.step(
      0.1,
      vehs,
      sh,
      0.7,
      true,
      qBuf,
      () => {
        collisions++;
      },
      undefined,
      () => {
        releasedCount++;
      }
    );
  }
  assert(collisions === 1, `Expected exactly 1 collision for same pair over 60s, got ${collisions}`);
  assert(releasedCount === 2, `Expected both vehicles released, got ${releasedCount}`);
  console.log('[PASS] 6. IncidentSystem anti-recollision loop guard (1 collision max + clean release)');
}

console.log('--- ALL GAMEPLAY & PHYSICS TESTS PASSED ---');
