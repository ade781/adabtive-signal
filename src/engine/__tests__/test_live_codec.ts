import {
  applyColdPacket,
  applyHotPacket,
  createLiveDecoderState,
  encodeColdPacket,
  encodeHotPacket,
  encodeVehicleTuple,
  LIVE_COLD_MAX_CYCLES,
  LIVE_COLD_MAX_PHASES,
} from '../liveCodec';
import { TrafficSimulation } from '../simulation';

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

console.log('--- Running Live Compact Wire Codec Tests ---');

const sim = new TrafficSimulation({ motorRate: 40, carRate: 28, heavyRate: 8 });
sim.setSeed(1337);
for (let i = 0; i < 400; i++) sim.step(0.05);

const snap1 = sim.getSnapshot();
const rawVehBytes = snap1.vehicles.length > 0 ? JSON.stringify(snap1.vehicles[0]).length : 0;
const tupleBytes = snap1.vehicles.length > 0 ? JSON.stringify(encodeVehicleTuple(snap1.vehicles[0])).length : 0;
assert(snap1.vehicles.length > 0, 'Must have active vehicles');
assert(tupleBytes < 140, `Expected tuple < 140 bytes/vehicle, got ${tupleBytes}`);

const hot1 = encodeHotPacket({
  seq: 1,
  serverTimeMs: 1000,
  startedAtMs: 0,
  uptimeSec: 20,
  viewers: 1,
  running: true,
  speed: 1,
  seed: sim.getSeed(),
  snapshot: snap1,
  events: [],
});
const cold1 = encodeColdPacket(snap1, true);
const decState = createLiveDecoderState(snap1.config);
applyColdPacket(decState, cold1);
const decoded1 = applyHotPacket(decState, hot1);
assert(decoded1.vehicles.length === snap1.vehicles.length, 'Vehicle count must match after decode');
assert(
  Math.abs(decoded1.vehicles[0].x - snap1.vehicles[0].x) <= 0.02 &&
    Math.abs(decoded1.vehicles[0].y - snap1.vehicles[0].y) <= 0.02,
  'Decoded coordinates must stay within 0.02m'
);
assert(decoded1.vehicles[0].spriteKey === snap1.vehicles[0].spriteKey, 'Sprite dictionary lookup must match');
assert(
  decoded1.vehicles.every((dv, idx) => dv.destArm === snap1.vehicles[idx].destArm),
  'Decoded destArm must match original destArm via 2-bit sigCode'
);
assert(
  (cold1.ph?.length ?? 0) <= LIVE_COLD_MAX_PHASES &&
    (cold1.cy?.length ?? 0) <= LIVE_COLD_MAX_CYCLES,
  'Cold packet history must be capped to keep SSE lean'
);

// Advance simulation and verify automatic prevX/prevY/prevHeading for smooth client interpolation
for (let i = 0; i < 4; i++) sim.step(0.05);
const snap2 = sim.getSnapshot();
const hot2 = encodeHotPacket({
  seq: 2,
  serverTimeMs: 1200,
  startedAtMs: 0,
  uptimeSec: 20,
  viewers: 1,
  running: true,
  speed: 1,
  seed: sim.getSeed(),
  snapshot: snap2,
  events: [],
});
const decoded2 = applyHotPacket(decState, hot2);
const v0After = decoded2.vehicles.find((v) => v.id === decoded1.vehicles[0].id);
assert(v0After !== undefined, 'Tracked vehicle must still exist');
assert(
  Math.abs((v0After!.prevX ?? 0) - decoded1.vehicles[0].x) <= 0.02,
  'Decoder must populate prevX from previous frame for 60fps interpolation'
);

const hotJsonBytes = JSON.stringify(hot2).length;
const fullJsonBytes = JSON.stringify(snap2).length;
const savingsPct = Math.round((1 - hotJsonBytes / fullJsonBytes) * 100);
console.log(
  `[PASS] Codec fidelity + interpolation OK | veh: ${rawVehBytes}B -> ${tupleBytes}B | frame: ${(fullJsonBytes / 1024).toFixed(1)}KB -> ${(hotJsonBytes / 1024).toFixed(1)}KB (${savingsPct}% smaller)`
);
