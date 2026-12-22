import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { TrafficSimulation, DEFAULT_CONFIG } from '../../src/engine/simulation';
import type { SimEvent } from '../../src/engine/simEvents';
import type { FrictionHeatmapSnapshot, SimConfig, SimSnapshot } from '../../src/engine/types';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4006);
const STATE_FILE = process.env.STATE_FILE || '/var/lib/adaptive-signal-live/state.json';
const DEPLOY_SHA_FILE = process.env.DEPLOY_SHA_FILE || '/var/lib/adaptive-signal-autopull/deployed_sha';
const STEP_MS = 50; // 20 Hz outer step (internal 60 Hz substeps inside TrafficSimulation)
const BROADCAST_MS = 100; // 10 Hz SSE broadcast to viewers
const CHECKPOINT_MS = 15000;
const HEATMAP_INTERVAL_MS = 2000;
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
      startedAtMs: typeof raw.startedAtMs === 'number' && Number.isFinite(raw.startedAtMs) ? raw.startedAtMs : Date.now(),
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
};

const sim = new TrafficSimulation(initialConfig);
sim.setSeed(persisted?.seed ?? 1337);
// Pre-warm slightly on fresh boot so first visitor immediately sees moving traffic
if (!persisted) {
  for (let i = 0; i < 80; i++) sim.step(0.05);
}

let seq = 0;
let lastHeatmapMs = 0;
let cachedHeatmap: FrictionHeatmapSnapshot | undefined;
let latestPayloadJson = '';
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
      config: { ...snap.config, pedestriansEnabled: false },
    };
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) {
    console.error('[live] checkpoint failed:', err);
  }
}

function buildCompactSnapshot(): SimSnapshot {
  const snap = sim.getSnapshot();
  const now = Date.now();
  if (!cachedHeatmap || now - lastHeatmapMs >= HEATMAP_INTERVAL_MS) {
    cachedHeatmap = snap.frictionGrid;
    lastHeatmapMs = now;
  }
  return {
    ...snap,
    pedestrians: [],
    frictionGrid: cachedHeatmap,
  };
}

function buildPayloadJson(includeEvents: boolean): string {
  seq += 1;
  const now = Date.now();
  const events = includeEvents && pendingEvents.length > 0 ? pendingEvents.splice(0, pendingEvents.length) : [];
  const payload = {
    type: 'state' as const,
    seq,
    serverTimeMs: now,
    startedAtMs,
    uptimeSec: Math.max(0, Math.floor((now - startedAtMs) / 1000)),
    viewers: clients.size,
    running,
    speed,
    seed: sim.getSeed(),
    snapshot: buildCompactSnapshot(),
    events,
  };
  return JSON.stringify(payload);
}

function broadcastNow(): void {
  latestPayloadJson = buildPayloadJson(true);
  if (clients.size === 0) return;
  const frame = `data: ${latestPayloadJson}\n\n`;
  for (const res of clients) {
    try {
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

// Authoritative simulation tick loop (20 Hz outer step -> 60 Hz internal substeps)
const simTimer = setInterval(() => {
  if (!running) return;
  const simDt = (STEP_MS / 1000) * speed;
  const subCalls = Math.max(1, Math.ceil(simDt / 0.05));
  const eachDt = simDt / subCalls;
  for (let i = 0; i < subCalls; i++) {
    sim.step(eachDt);
    const evs = sim.drainEvents(drainBuf);
    for (let j = 0; j < evs.length; j++) {
      pendingEvents.push(evs[j]);
    }
  }
  if (pendingEvents.length > 128) {
    pendingEvents.splice(0, pendingEvents.length - 128);
  }
}, STEP_MS);

// Broadcast loop (10 Hz)
const broadcastTimer = setInterval(broadcastNow, BROADCAST_MS);

// Heartbeat comment every 15s + state checkpoint + auto-restart check on new autopull commit
const maintTimer = setInterval(() => {
  saveCheckpoint();
  for (const res of clients) {
    try {
      res.write(': ping\n\n');
    } catch {
      clients.delete(res);
    }
  }
  // Self-restart cleanly when autopull publishes a new commit SHA (systemd Restart=always brings up fresh code)
  try {
    if (lastKnownSha && fs.existsSync(DEPLOY_SHA_FILE)) {
      const nextSha = fs.readFileSync(DEPLOY_SHA_FILE, 'utf8').trim();
      if (nextSha && nextSha !== lastKnownSha) {
        console.log(`[live] detected new deploy ${lastKnownSha} -> ${nextSha}, restarting cleanly...`);
        saveCheckpoint();
        process.exit(0);
      }
    }
  } catch {
    // ignore transient read error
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
  switch (type) {
    case 'toggleRun':
      running = !running;
      break;
    case 'setRunning':
      running = Boolean(action.running);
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
      startedAtMs = Date.now();
      cachedHeatmap = undefined;
      pendingEvents.length = 0;
      saveCheckpoint();
      break;
    case 'updateConfig':
      if (action.patch && typeof action.patch === 'object') {
        sim.updateConfig({ ...(action.patch as Partial<SimConfig>), pedestriansEnabled: false });
        saveCheckpoint();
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
      startedAtMs = Date.now();
      saveCheckpoint();
      break;
    case 'setPlayerVehicle':
      sim.setPlayerVehicle(typeof action.id === 'number' ? action.id : null);
      break;
    case 'setPlayerInput':
      sim.setPlayerInput(
        action.input && typeof action.input === 'object'
          ? (action.input as { throttle: number; brake: number; steer: number; handbrake?: boolean; horn?: boolean })
          : null
      );
      break;
    default:
      return { ok: false, error: `Unknown action: ${type}` };
  }
  broadcastNow();
  return { ok: true };
}

latestPayloadJson = buildPayloadJson(false);

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/api/live/health') {
    const now = Date.now();
    return sendJson(res, 200, {
      ok: true,
      running,
      speed,
      viewers: clients.size,
      startedAtMs,
      uptimeSec: Math.max(0, Math.floor((now - startedAtMs) / 1000)),
      simTime: Math.round(sim.getSnapshot().stats.simTime * 10) / 10,
      seq,
    });
  }

  if (req.method === 'GET' && urlPath === '/api/live/state') {
    if (!latestPayloadJson) latestPayloadJson = buildPayloadJson(false);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(latestPayloadJson),
      'Cache-Control': 'no-store',
    });
    res.end(latestPayloadJson);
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
    // Send immediate current frame on connect so page refreshes sync instantaneously
    res.write(`data: ${buildPayloadJson(false)}\n\n`);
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
  console.log(`[adaptive-signal-live] listening on http://${HOST}:${PORT}, state=${STATE_FILE}, startedAt=${new Date(startedAtMs).toISOString()}`);
});
