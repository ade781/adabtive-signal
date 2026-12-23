import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { TrafficSimulation, DEFAULT_CONFIG } from '../../src/engine/simulation';
import { FlightRecorder } from '../../src/engine/flightRecorder';
import { encodeColdPacket, encodeHotPacket } from '../../src/engine/liveCodec';
import type { SimEvent } from '../../src/engine/simEvents';
import type { SimConfig } from '../../src/engine/types';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4006);
const STATE_FILE = process.env.STATE_FILE || '/var/lib/adaptive-signal-live/state.json';
const DEPLOY_SHA_FILE = process.env.DEPLOY_SHA_FILE || '/var/lib/adaptive-signal-autopull/deployed_sha';

const SERVER_FIXED_HZ = 30; // ~50% less CPU than 60 Hz while preserving smooth kinematics
const STEP_MS = 50; // 20 Hz outer physics tick
const BROADCAST_MS = 200; // 5 Hz compact hot SSE broadcast (client interpolates smoothly at 60 FPS)
const HEATMAP_COLD_MS = 10000; // Heatmap refreshed at most every 10s when history unchanged
const CHECKPOINT_MS = 15000;
const MAX_ACTION_BYTES = 128 * 1024;

fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });

interface PersistedState {
  startedAtMs: number;
  seed: number;
  running: boolean;
  speed: number;
  config: Partial<SimConfig>;
}

function loadPersistedState(): PersistedState | null {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      startedAtMs:
        typeof raw.startedAtMs === 'number' && Number.isFinite(raw.startedAtMs)
          ? raw.startedAtMs
          : Date.now(),
      seed: typeof raw.seed === 'number' && Number.isFinite(raw.seed) ? raw.seed >>> 0 : 1337,
      running: typeof raw.running === 'boolean' ? raw.running : true,
      speed: raw.speed === 1 || raw.speed === 2 || raw.speed === 5 ? raw.speed : 1,
      config: raw.config && typeof raw.config === 'object' ? raw.config : {},
    };
  } catch {
    return null;
  }
}

const persisted = loadPersistedState();
let startedAtMs = persisted?.startedAtMs ?? Date.now();
let running = persisted?.running ?? true;
let speed = persisted?.speed ?? 1;
let lastKnownSha = '';
try {
  if (fs.existsSync(DEPLOY_SHA_FILE)) {
    lastKnownSha = fs.readFileSync(DEPLOY_SHA_FILE, 'utf8').trim();
  }
} catch {
  lastKnownSha = '';
}

const initialConfig: Partial<SimConfig> = {
  ...DEFAULT_CONFIG,
  ...(persisted?.config ?? {}),
  pedestriansEnabled: false,
  fixedTimestepHz: SERVER_FIXED_HZ,
};

const sim = new TrafficSimulation(initialConfig);
sim.setSeed(persisted?.seed ?? 1337);
if (!persisted) {
  for (let i = 0; i < 60; i++) sim.step(0.05);
}

const serverRecorder = new FlightRecorder();
const processStartedAtMs = Date.now();
let lastRatioWallMs = processStartedAtMs;
let lastRatioSimTime = sim.getSnapshot().stats.simTime;
let simRatioRecent = 1;
let lastColdHistorySig = '';

let seq = 0;
let lastHotBytes = 0;
let lastColdBytes = 0;
let lastStepWallMs = Date.now();
let lastColdSentMs = 0;
let lastVehCount = 0;
let lastSimTime = 0;
const pendingEvents: SimEvent[] = [];
const drainBuf: SimEvent[] = [];
const clients = new Set<http.ServerResponse>();

function saveCheckpoint(): void {
  try {
    const snap = sim.getSnapshot();
    const data: PersistedState = {
      startedAtMs,
      seed: sim.getSeed(),
      running,
      speed,
      config: { ...snap.config, pedestriansEnabled: false, fixedTimestepHz: SERVER_FIXED_HZ },
    };
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) {
    console.error('[live] checkpoint failed:', err);
  }
}

function sendFrameToAll(jsonStr: string): void {
  if (clients.size === 0) return;
  const frame = `data: ${jsonStr}\n\n`;
  for (const res of clients) {
    try {
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

function broadcastHot(forceBuild = false): string {
  const snap = sim.getSnapshot();
  lastVehCount = snap.vehicles.length;
  lastSimTime = snap.stats.simTime;
  if (clients.size === 0 && !forceBuild) {
    pendingEvents.length = 0;
    return '';
  }
  seq += 1;
  const now = Date.now();
  const events = pendingEvents.length > 0 ? pendingEvents.splice(0, pendingEvents.length) : [];
  const pkt = encodeHotPacket({
    seq,
    serverTimeMs: now,
    startedAtMs,
    uptimeSec: Math.max(0, Math.floor((now - startedAtMs) / 1000)),
    viewers: clients.size,
    running,
    speed,
    seed: sim.getSeed(),
    snapshot: snap,
    events,
  });
  const jsonStr = JSON.stringify(pkt);
  lastHotBytes = Buffer.byteLength(jsonStr);
  sendFrameToAll(jsonStr);
  return jsonStr;
}

function broadcastCold(includeConfig: boolean): void {
  if (clients.size === 0) return;
  const snap = sim.getSnapshot();
  const pkt = encodeColdPacket(snap, includeConfig);
  const jsonStr = JSON.stringify(pkt);
  lastColdBytes = Buffer.byteLength(jsonStr);
  lastColdSentMs = Date.now();
  lastColdHistorySig = `${snap.stats.phaseHistory.length}:${snap.stats.phaseHistory[0]?.phaseNumber ?? 0}:${snap.stats.cycleHistory.length}:${snap.stats.cycleHistory[0]?.cycleNumber ?? 0}`;
  sendFrameToAll(jsonStr);
}

// Adaptive wall-clock catch-up loop keeping simTime glued to 1.0x real-time
const simTimer = setInterval(() => {
  const now = Date.now();
  const elapsedSec = Math.min(0.1, Math.max(0.005, (now - lastStepWallMs) / 1000));
  lastStepWallMs = now;
  if (!running) return;

  const simDt = elapsedSec * speed;
  const subCalls = Math.min(4, Math.max(1, Math.ceil(simDt / 0.05)));
  const eachDt = simDt / subCalls;
  for (let i = 0; i < subCalls; i++) {
    sim.step(eachDt);
    const evs = sim.drainEvents(drainBuf);
    for (let j = 0; j < evs.length; j++) {
      pendingEvents.push(evs[j]);
    }
    if (evs.length > 0) {
      serverRecorder.recordEvents(evs, sim.getSnapshot().stats.simTime);
    }
  }
  if (pendingEvents.length > 96) {
    pendingEvents.splice(0, pendingEvents.length - 96);
  }
  // Authoritative FlightRecorder sampling (internally throttled to 4 Hz)
  const snap = sim.getSnapshot();
  serverRecorder.recordFrame(snap);
  // Rolling 10s real-time ratio measurement
  if (now - lastRatioWallMs >= 10000) {
    const dWall = (now - lastRatioWallMs) / 1000;
    const dSim = Math.max(0, snap.stats.simTime - lastRatioSimTime);
    const expected = Math.max(0.1, dWall * speed);
    simRatioRecent = Math.round((dSim / expected) * 100) / 100;
    lastRatioWallMs = now;
    lastRatioSimTime = snap.stats.simTime;
  }
}, STEP_MS);

// 5 Hz compact hot broadcast (zero serialization overhead when 0 viewers!)
const broadcastTimer = setInterval(() => {
  if (clients.size === 0) {
    pendingEvents.length = 0;
    return;
  }
  broadcastHot(false);
  const snap = sim.getSnapshot();
  const histSig = `${snap.stats.phaseHistory.length}:${snap.stats.phaseHistory[0]?.phaseNumber ?? 0}:${snap.stats.cycleHistory.length}:${snap.stats.cycleHistory[0]?.cycleNumber ?? 0}`;
  if (histSig !== lastColdHistorySig || Date.now() - lastColdSentMs >= HEATMAP_COLD_MS) {
    broadcastCold(false);
  }
}, BROADCAST_MS);

// Heartbeat, checkpoint, and clean auto-restart on new autopull deploy
const maintTimer = setInterval(() => {
  saveCheckpoint();
  for (const res of clients) {
    try {
      res.write(': ping\n\n');
    } catch {
      clients.delete(res);
    }
  }
  try {
    if (lastKnownSha && fs.existsSync(DEPLOY_SHA_FILE)) {
      const nextSha = fs.readFileSync(DEPLOY_SHA_FILE, 'utf8').trim();
      if (nextSha && nextSha !== lastKnownSha) {
        console.log(`[live] detected new deploy ${lastKnownSha} -> ${nextSha}, restarting...`);
        saveCheckpoint();
        process.exit(0);
      }
    }
  } catch {
    // ignore transient read
  }
}, CHECKPOINT_MS);

function sendJson(res: http.ServerResponse, code: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function handleAction(action: Record<string, unknown>): { ok: boolean; error?: string } {
  const type = String(action.type || '');
  let sendColdConfig = false;
  switch (type) {
    case 'toggleRun':
      running = !running;
      lastStepWallMs = Date.now();
      break;
    case 'setRunning':
      running = Boolean(action.running);
      lastStepWallMs = Date.now();
      break;
    case 'setSpeed': {
      const s = Number(action.speed);
      if (s === 1 || s === 2 || s === 5) speed = s;
      else return { ok: false, error: 'Invalid speed' };
      break;
    }
    case 'reset':
      sim.setPlayerVehicle(null);
      sim.reset();
      serverRecorder.reset();
      startedAtMs = Date.now();
      lastStepWallMs = Date.now();
      lastRatioWallMs = lastStepWallMs;
      lastRatioSimTime = 0;
      simRatioRecent = 1;
      pendingEvents.length = 0;
      saveCheckpoint();
      sendColdConfig = true;
      break;
    case 'updateConfig':
      if (action.patch && typeof action.patch === 'object') {
        sim.updateConfig({
          ...(action.patch as Partial<SimConfig>),
          pedestriansEnabled: false,
          fixedTimestepHz: SERVER_FIXED_HZ,
        });
        saveCheckpoint();
        sendColdConfig = true;
      }
      break;
    case 'setSignalMode':
      sim.setSignalMode(
        action.mode as 'auto' | 'hold' | 'all-red' | 'flash-yellow',
        typeof action.holdArmId === 'string' ? action.holdArmId : null
      );
      break;
    case 'toggleHoldArm':
      if (typeof action.armId === 'string') sim.toggleHoldArm(action.armId);
      break;
    case 'forceAdvancePhase':
      sim.forceAdvancePhase();
      break;
    case 'overrideSignalToArm':
      if (typeof action.armId === 'string') sim.overrideSignalToArm(action.armId);
      break;
    case 'spawnEmergency':
      sim.spawnEmergencyVehicle(
        typeof action.armId === 'string' ? action.armId : undefined,
        action.kind === 'fire' ? 'fire' : action.kind === 'ambulance' ? 'ambulance' : undefined
      );
      break;
    case 'toggleRoadworkAt':
      if (typeof action.x === 'number' && typeof action.y === 'number') {
        sim.toggleRoadworkAt(action.x, action.y);
      }
      break;
    case 'clearHazards':
      sim.clearUserRoadwork();
      sim.clearIncidents();
      break;
    case 'setActiveChallenge':
      sim.setActiveChallenge(typeof action.challengeId === 'string' ? action.challengeId : null);
      serverRecorder.reset();
      startedAtMs = Date.now();
      lastStepWallMs = Date.now();
      lastRatioWallMs = lastStepWallMs;
      lastRatioSimTime = 0;
      simRatioRecent = 1;
      saveCheckpoint();
      sendColdConfig = true;
      break;
    case 'setPlayerVehicle':
      sim.setPlayerVehicle(typeof action.id === 'number' ? action.id : null);
      break;
    case 'setPlayerInput':
      sim.setPlayerInput(
        action.input && typeof action.input === 'object'
          ? (action.input as {
              throttle: number;
              brake: number;
              steer: number;
              handbrake?: boolean;
              horn?: boolean;
            })
          : null
      );
      break;
    default:
      return { ok: false, error: `Unknown action: ${type}` };
  }
  if (sendColdConfig) broadcastCold(true);
  broadcastHot(false);
  return { ok: true };
}

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const urlPath = parsedUrl.pathname;

  if (req.method === 'GET' && urlPath === '/api/live/health') {
    const now = Date.now();
    const uptimeSec = Math.max(0, Math.floor((now - startedAtMs) / 1000));
    const snap = sim.getSnapshot();
    const simTime = Math.round(snap.stats.simTime * 10) / 10;
    const sampleHot = JSON.stringify(
      encodeHotPacket({
        seq,
        serverTimeMs: now,
        startedAtMs,
        uptimeSec,
        viewers: clients.size,
        running,
        speed,
        seed: sim.getSeed(),
        snapshot: snap,
        events: [],
      })
    );
    const hotBytes = Buffer.byteLength(sampleHot);
    lastHotBytes = hotBytes;
    return sendJson(res, 200, {
      ok: true,
      running,
      speed,
      fixedHz: SERVER_FIXED_HZ,
      broadcastHz: Math.round(1000 / BROADCAST_MS),
      viewers: clients.size,
      vehicles: snap.vehicles.length,
      startedAtMs,
      uptimeSec,
      sessionUptimeSec: Math.max(0, Math.floor((now - processStartedAtMs) / 1000)),
      simTime,
      simRatio: uptimeSec > 0 ? Math.round((simTime / uptimeSec) * 100) / 100 : 1,
      simRatioRecent,
      hotBytes,
      coldBytes: lastColdBytes,
      estKbpsPerViewer: Math.round((hotBytes * (1000 / BROADCAST_MS)) / 1024),
      seq,
    });
  }

  if (req.method === 'GET' && urlPath === '/api/live/log') {
    const idRaw = parsedUrl.searchParams.get('id');
    const focusVehicleId = idRaw !== null && Number.isFinite(Number(idRaw)) ? Number(idRaw) : null;
    const note = (parsedUrl.searchParams.get('note') || '').slice(0, 500);
    const snap = sim.getSnapshot();
    const bundle = serverRecorder.buildBundle({
      snapshot: snap,
      seed: sim.getSeed(),
      note,
      focusVehicleId,
    });
    return sendJson(res, 200, bundle);
  }

  if (req.method === 'GET' && urlPath === '/api/live/vehicle') {
    const idParam = Number(parsedUrl.searchParams.get('id'));
    if (!Number.isFinite(idParam)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid vehicle id' });
    }
    const found = sim.getSnapshot().vehicles.find((v) => v.id === idParam) ?? null;
    return sendJson(res, 200, { ok: true, vehicle: found });
  }

  if (req.method === 'GET' && urlPath === '/api/live/state') {
    const jsonStr = broadcastHot(true);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(jsonStr),
      'Cache-Control': 'no-store',
    });
    res.end(jsonStr);
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/live/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    clients.add(res);
    // Immediate cold packet (config + microHazards + history) + hot frame on connect
    const snap = sim.getSnapshot();
    const coldJson = JSON.stringify(encodeColdPacket(snap, true));
    lastColdBytes = Buffer.byteLength(coldJson);
    const hotJson = JSON.stringify(
      encodeHotPacket({
        seq: ++seq,
        serverTimeMs: Date.now(),
        startedAtMs,
        uptimeSec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
        viewers: clients.size,
        running,
        speed,
        seed: sim.getSeed(),
        snapshot: snap,
        events: [],
      })
    );
    lastHotBytes = Buffer.byteLength(hotJson);
    res.write(`data: ${coldJson}\n\n`);
    res.write(`data: ${hotJson}\n\n`);

    req.on('close', () => {
      clients.delete(res);
    });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/live/action') {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_ACTION_BYTES) {
        aborted = true;
        sendJson(res, 413, { ok: false, error: 'Payload too large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object') {
          return sendJson(res, 400, { ok: false, error: 'Invalid JSON' });
        }
        const out = handleAction(parsed as Record<string, unknown>);
        return sendJson(res, out.ok ? 200 : 400, out);
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      }
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
});

process.on('SIGTERM', () => {
  clearInterval(simTimer);
  clearInterval(broadcastTimer);
  clearInterval(maintTimer);
  saveCheckpoint();
  process.exit(0);
});

server.listen(PORT, HOST, () => {
  console.log(
    `[adaptive-signal-live] v2 compact listening on http://${HOST}:${PORT} (hz=${SERVER_FIXED_HZ}, bcast=${Math.round(1000 / BROADCAST_MS)}Hz, veh=${lastVehCount}, simTime=${lastSimTime})`
  );
});
