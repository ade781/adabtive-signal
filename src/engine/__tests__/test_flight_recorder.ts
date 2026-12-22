import { FlightRecorder, MAX_BUNDLE_BYTES, TRAJ_MAX_FRAMES } from '../flightRecorder';
import { TrafficSimulation } from '../simulation';

function assert(cond: unknown, msg: string): void {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

console.log('--- Running Smart Flight Recorder Unit Tests ---');

// 1. Event eviction > 3600s and > 2000 cap
{
  const rec = new FlightRecorder();
  for (let i = 0; i < 2300; i++) {
    rec.recordEvents([{ kind: 'horn', x: 1, y: 2, intensity: 0.6, vehicleId: i % 10 }], i * 0.5);
  }
  const st1 = rec.getStats();
  assert(st1.eventCount <= 2000, `Event count must be capped <= 2000, got ${st1.eventCount}`);

  rec.recordEvents([{ kind: 'collision', x: 0, y: 0, intensity: 1.0, vehicleId: 99 }], 5000);
  const st2 = rec.getStats();
  assert(st2.eventCount === 1, `Events older than 3600s must be evicted, got ${st2.eventCount}`);
  console.log('[PASS] 1. Event cap (<=2000) & 1-hour retention eviction');
}

// 2. Trajectory 4 Hz sampling & 30s ring buffer cap + real simulation bundle check
{
  const sim = new TrafficSimulation({ motorRate: 30, carRate: 24, heavyRate: 6 });
  sim.setSeed(2026);
  const rec = new FlightRecorder();
  const evBuf: ReturnType<TrafficSimulation['drainEvents']> = [];

  for (let i = 0; i < 900; i++) {
    sim.step(0.05); // 45s simTime
    const snap = sim.getSnapshot();
    const evs = sim.drainEvents(evBuf);
    rec.recordEvents(evs, snap.stats.simTime);
    rec.recordFrame(snap);
  }

  const st = rec.getStats();
  assert(st.frameCount <= TRAJ_MAX_FRAMES, `Frame count must be <= ${TRAJ_MAX_FRAMES}, got ${st.frameCount}`);
  assert(st.windowSec <= 30.5, `Trajectory window must be <= 30.5s, got ${st.windowSec}`);

  const snap = sim.getSnapshot();
  const globalBundle = rec.buildBundle({
    snapshot: snap,
    seed: sim.getSeed(),
    note: 'uji global',
    focusVehicleId: null,
  });
  const globalJson = JSON.stringify(globalBundle);
  assert(globalBundle.meta.seed === 2026, 'Seed must be preserved');
  assert(globalBundle.meta.mode === 'global', 'Global mode flag');
  assert(globalJson.length < MAX_BUNDLE_BYTES, `Bundle must stay < ${MAX_BUNDLE_BYTES} bytes, got ${globalJson.length}`);
  assert(Object.keys(globalBundle.trajectories).length > 0, 'Global bundle must include trajectories');

  const firstVehId = snap.vehicles[0]?.id;
  assert(firstVehId !== undefined, 'Simulation must have active vehicles');
  const vehBundle = rec.buildBundle({
    snapshot: snap,
    seed: sim.getSeed(),
    note: 'uji kendaraan',
    focusVehicleId: firstVehId,
  });
  assert(vehBundle.meta.mode === 'vehicle' && vehBundle.targetSummary?.foundActive === true, 'Focus bundle must capture active vehicle');
  assert(vehBundle.trajectories[String(firstVehId)] !== undefined, 'Focus bundle must include target trajectory');

  console.log(`[PASS] 2. 4 Hz ring buffer (${st.frameCount} frames, ${st.windowSec}s), global (${Math.round(globalJson.length / 1024)} KB) & focus bundle`);
}

console.log('--- ALL FLIGHT RECORDER TESTS PASSED ---');
