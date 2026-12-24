import fs from 'node:fs';
import { TrafficSimulation, DEFAULT_CONFIG } from '../../src/engine/simulation';
import type { ArmId, SimConfig, SimSnapshot } from '../../src/engine/types';

interface ModelLayer {
  weight: number[][];
  bias: number[];
}

interface ExportedModel {
  schema: string;
  stateNames: string[];
  mean: number[];
  std: number[];
  layers: ModelLayer[];
  meta: Record<string, unknown>;
}

const modelPath = process.argv[2] || 'scripts/hasil training/trained_signal_ai_gpu.json';
const model = JSON.parse(fs.readFileSync(modelPath, 'utf8')) as ExportedModel;

function predictAction(obs: number[]): 0 | 1 {
  let x = new Float64Array(obs.length);
  for (let i = 0; i < obs.length; i++) {
    x[i] = (obs[i] - model.mean[i]) / (model.std[i] || 1);
  }
  for (let li = 0; li < model.layers.length; li++) {
    const { weight, bias } = model.layers[li];
    const out = new Float64Array(bias.length);
    const isLast = li === model.layers.length - 1;
    for (let r = 0; r < weight.length; r++) {
      let sum = bias[r];
      const row = weight[r];
      for (let c = 0; c < row.length; c++) {
        sum += row[c] * x[c];
      }
      out[r] = isLast ? sum : sum > 0 ? sum : 0;
    }
    x = out;
  }
  return x[1] > x[0] ? 1 : 0;
}

function extractObs(snap: SimSnapshot): number[] {
  const q = snap.stats.queueByArm;
  const maxW: Record<ArmId, number> = { north: 0, east: 0, south: 0, west: 0 };
  const hvy: Record<ArmId, number> = { north: 0, east: 0, south: 0, west: 0 };
  for (let i = 0; i < snap.vehicles.length; i++) {
    const v = snap.vehicles[i];
    if (v.distanceAlongPath < v.stopLineDist && v.speed < 1.2) {
      const a = v.originArm as ArmId;
      if (a in maxW) {
        if (v.waitingTime > maxW[a]) maxW[a] = v.waitingTime;
        if (v.vClass === 'heavy') hvy[a] += 1;
      }
    }
  }
  const loops = snap.signal.detectorLoops ?? {};
  const act = snap.signal.activeArm;
  const rain = snap.stats.environment?.rainIntensity ?? 0;
  return [
    q.north ?? 0, q.east ?? 0, q.south ?? 0, q.west ?? 0,
    maxW.north, maxW.east, maxW.south, maxW.west,
    loops.north?.occupancy ?? 0, loops.east?.occupancy ?? 0,
    loops.south?.occupancy ?? 0, loops.west?.occupancy ?? 0,
    hvy.north, hvy.east, hvy.south, hvy.west,
    act === 'north' ? 1 : 0, act === 'east' ? 1 : 0, act === 'south' ? 1 : 0, act === 'west' ? 1 : 0,
    snap.signal.phaseElapsed,
    rain,
  ];
}

function runController(
  mode: 'fixed' | 'adaptive' | 'gpu-dqn',
  seed: number,
  seconds: number,
  patch: Partial<SimConfig>
) {
  const sim = new TrafficSimulation({
    ...DEFAULT_CONFIG,
    ...patch,
    fixedTimestepHz: 20,
    signalPhasePreset: '4-phase-split',
    adaptiveSignal: mode === 'adaptive',
    greenDuration: mode === 'gpu-dqn' ? 35 : 15,
    yellowDuration: 3,
    allRedDuration: 1.5,
    incidentsEnabled: false,
    microHazardsEnabled: false,
  });
  sim.setSeed(seed);
  for (let w = 0; w < 150; w++) sim.step(0.1);

  let qSum = 0;
  let samples = 0;
  let switches = 0;

  for (let s = 0; s < seconds; s++) {
    if (mode === 'gpu-dqn') {
      const snap = sim.getSnapshot();
      if (snap.signal.activeColor === 'green') {
        const elapsed = snap.signal.phaseElapsed;
        const shouldSwitch =
          elapsed >= 30 || (elapsed >= 5 && predictAction(extractObs(snap)) === 1);
        if (shouldSwitch) {
          sim.forceAdvancePhase();
          switches++;
        }
      }
    }
    for (let k = 0; k < 10; k++) sim.step(0.1);
    const snap = sim.getSnapshot();
    qSum += snap.stats.activeQueueCount;
    samples++;
  }

  const fin = sim.getSnapshot();
  return {
    exited: fin.stats.totalExitedAllTime,
    avgWait: fin.stats.avgWaitTime,
    maxWait: fin.stats.maxWaitTime,
    avgQueue: qSum / Math.max(1, samples),
    switches,
  };
}

const SEEDS = [101, 202, 303, 404];
const SECONDS = 240;
const scenarios: { name: string; patch: Partial<SimConfig> }[] = [
  { name: 'balanced', patch: { motorRate: 20, carRate: 14, heavyRate: 3 } },
  {
    name: 'asym_ns',
    patch: {
      motorRate: 22,
      carRate: 15,
      heavyRate: 3,
      armWeights: { north: 1.8, east: 0.5, south: 1.6, west: 0.5 },
    },
  },
];

for (const sc of scenarios) {
  console.log(`\n=== REAL SIMULATOR BENCHMARK: ${sc.name} (${SEEDS.length} seeds x ${SECONDS}s) ===`);
  for (const mode of ['fixed', 'adaptive', 'gpu-dqn'] as const) {
    let sumExit = 0;
    let sumAvgW = 0;
    let sumMaxW = 0;
    let sumAvgQ = 0;
    let sumSw = 0;
    for (const seed of SEEDS) {
      const r = runController(mode, seed, SECONDS, sc.patch);
      sumExit += r.exited;
      sumAvgW += r.avgWait;
      sumMaxW += r.maxWait;
      sumAvgQ += r.avgQueue;
      sumSw += r.switches;
    }
    const n = SEEDS.length;
    console.log(
      `  ${mode.padEnd(10)} | exited=${(sumExit / n).toFixed(1).padStart(5)} | avgQueue=${(sumAvgQ / n).toFixed(1).padStart(5)} | avgWait=${(sumAvgW / n).toFixed(1).padStart(5)}s | maxWait=${(sumMaxW / n).toFixed(1).padStart(5)}s${mode === 'gpu-dqn' ? ` | switches=${(sumSw / n).toFixed(1)}` : ''}`
    );
  }
}
