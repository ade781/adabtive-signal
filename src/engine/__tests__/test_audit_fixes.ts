import { isValidTopologyPayload } from '../../draw/drawStore';
import { SimVehicle } from '../behaviors';
import { IncidentSystem } from '../incidentSystem';
import { SpatialHashGrid } from '../spatialHash';
import { TrafficSimulation } from '../simulation';

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

// 1. SpatialHashGrid NaN & negative radius guard (#17)
{
  const grid = new SpatialHashGrid(22);
  const out: SimVehicle[] = [];
  assert(grid.queryRadius(NaN, 0, 10, out).length === 0, 'NaN x must return empty');
  assert(grid.queryRadius(0, 0, -5, out).length === 0, 'Negative radius must return empty');
}

// 2. isValidTopologyPayload strict validation (#5)
{
  const validArm = (id: string, angleDeg: number) => ({
    id,
    label: id,
    angleDeg,
    length: 60,
    inLanes: 1,
    outLanes: 1,
    inLaneWidths: [3.5],
    outLaneWidths: [3.5],
    hasMedian: false,
    medianWidth: 0,
    hasMotorBox: false,
    allowLtor: false,
    baseGreenDuration: 15,
    weight: 1,
  });
  const good3 = { id: 't1', name: 'Test 3', arms: [validArm('a', 0), validArm('b', 120), validArm('c', 240)], phases: [] };
  assert(isValidTopologyPayload(good3) === true, 'Valid 3-arm topology must pass');
  assert(isValidTopologyPayload({ ...good3, arms: [{ ...validArm('a', 0), length: -5 }, validArm('b', 120), validArm('c', 240)] }) === false, 'Negative length must fail');
  assert(isValidTopologyPayload({ ...good3, arms: [{ ...validArm('a', 0), inLaneWidths: [0] }, validArm('b', 120), validArm('c', 240)] }) === false, 'Zero lane width must fail');
  assert(isValidTopologyPayload({ ...good3, arms: [{ ...validArm('a', 0), inLaneWidths: [3.5, 3.5] }, validArm('b', 120), validArm('c', 240)] }) === false, 'Mismatched width count must fail');
  assert(isValidTopologyPayload({ ...good3, arms: [validArm('dup', 0), validArm('dup', 120), validArm('c', 240)] }) === false, 'Duplicate arm ID must fail');
}

// 3. IncidentSystem: post-collision slide, release callback, triggerBreakdown, clearIncidents (#1, #2, #4, #11)
{
  const incSys = new IncidentSystem();
  const grid = new SpatialHashGrid(22);
  const qBuf: SimVehicle[] = [];
  const makeVeh = (id: number, cls: 'car' | 'heavy', x: number, y: number, heading: number, speed: number): SimVehicle =>
    ({
      id,
      vClass: cls,
      originArm: 'north',
      destArm: 'south',
      turn: 'straight',
      laneIndex: 0,
      destLaneIndex: 0,
      x,
      y,
      heading,
      speed,
      vx: Math.cos(heading) * speed,
      vy: Math.sin(heading) * speed,
      lateralVelocity: 0,
      length: cls === 'heavy' ? 8.0 : 4.2,
      width: cls === 'heavy' ? 2.4 : 1.8,
      distanceAlongPath: 25,
      stopLineDist: 60,
      exitLineDist: 75,
      totalPathLength: 130,
      minGap: 1.5,
      maxAccel: 2.5,
      comfortDecel: 3.0,
      desiredSpeed: 10,
      waitingTime: 0,
      lateralOffset: 0,
      targetLateralOffset: 0,
      steerAngle: 0,
      speedFactor: 1,
      accelFactor: 1,
      reactionTimer: 0,
      prevAccel: 0,
      isEmergency: false,
      hasExitedIntersection: false,
      brakingHard: false,
    }) as unknown as SimVehicle;

  // Breakdown trigger
  const truck = makeVeh(1, 'heavy', 0, 0, 0, 2.0);
  assert(incSys.triggerBreakdown([makeVeh(2, 'car', 0, 0, 0, 2.0)]) === null, 'Non-heavy should not trigger truck breakdown');
  const bd = incSys.triggerBreakdown([truck]);
  assert(Boolean(bd && bd.severity === 'breakdown' && truck.inIncidentId === bd.id && truck.speed === 0), 'Expected breakdown incident on truck');
  incSys.clearIncidents();
  assert(incSys.getIncidents().length === 0, 'clearIncidents should clear active list');

  // Release callback fires when incident cleared
  const releasedIds: number[] = [];
  grid.rebuild([truck]);
  incSys.step(0.05, [truck], grid, 0.5, true, qBuf, undefined, undefined, (v) => releasedIds.push(v.id));
  assert(releasedIds.length === 1 && releasedIds[0] === truck.id, 'onIncidentReleased should fire once cleared');

  // Slide + cooldown clear
  const a = makeVeh(10, 'car', 0, 0, 0, 6.0);
  const b = makeVeh(11, 'car', 0.2, 0.1, Math.PI * 0.5, 6.0);
  grid.rebuild([a, b]);
  incSys.step(0.05, [a, b], grid, 0.5, true, qBuf);
  assert(a.inIncidentId !== undefined && b.inIncidentId !== undefined, 'Expected collision incident');
  const speedAfterHit = a.speed;
  assert(speedAfterHit > 0 || (a.impactTimer ?? 0) > 0, 'Impacted vehicle should enter slide state');

  // Reset vehicles to collide again immediately after clearIncidents (proves pairCollisionCooldown cleared)
  incSys.clearIncidents();
  a.inIncidentId = undefined;
  b.inIncidentId = undefined;
  a.x = 0; a.y = 0; a.heading = 0; a.speed = 6.0; a.vx = 6.0; a.vy = 0;
  b.x = 0.2; b.y = 0.1; b.heading = Math.PI * 0.5; b.speed = 6.0; b.vx = 0; b.vy = 6.0;
  grid.rebuild([a, b]);
  incSys.step(0.05, [a, b], grid, 0.5, true, qBuf);
  assert(a.inIncidentId !== undefined && b.inIncidentId !== undefined, 'pairCollisionCooldown should clear on clearIncidents()');
}

// 4. syncRenderSnapshot & getActiveQueueCount (#6, #7)
{
  const sim = new TrafficSimulation();
  sim.setSeed(42);
  for (let i = 0; i < 60; i++) sim.step(0.05);
  const snap = sim.getSnapshot();
  assert(sim.getActiveQueueCount() === snap.stats.activeQueueCount, 'getActiveQueueCount must match snapshot');
  const t0 = snap.stats.simTime;
  sim.step(0.05);
  const synced = sim.syncRenderSnapshot(snap);
  assert(typeof synced === 'boolean', 'syncRenderSnapshot must return boolean');
  if (synced) {
    assert(snap.stats.simTime > t0, 'syncRenderSnapshot should advance simTime');
  }
}

console.log('[PASS] test_audit_fixes.ts: all audit fix smoke assertions passed');
