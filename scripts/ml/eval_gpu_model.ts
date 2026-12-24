import fs from 'node:fs';
import { TrafficSimulation, DEFAULT_CONFIG } from '../../src/engine/simulation';
import { createSignalAiPolicy, SignalAiModel } from '../../src/engine/signalAiPolicy';
import type { SimConfig } from '../../src/engine/types';

const modelPath = process.argv[2] || 'scripts/hasil training/trained_signal_ai_gpu.json';
const model = JSON.parse(fs.readFileSync(modelPath, 'utf8')) as SignalAiModel;
const aiPolicy = createSignalAiPolicy(model, {
  minGreenSec: 6,
  maxGreenSec: 26,
  starvationWaitSec: 45,
});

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
      if (snap.signal.activeColor === 'green' && aiPolicy(snap) === 1) {
        sim.forceAdvancePhase();
        switches++;
      }
    }
    for (let k = 0; k < 10; k++) sim.step(0.1);
    qSum += sim.getSnapshot().stats.activeQueueCount;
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

const SEEDS = [101, 202, 303];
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
  {
    name: 'busy_balanced',
    patch: { motorRate: 26, carRate: 18, heavyRate: 4 },
  },
  {
    name: 'heavy_rain',
    patch: {
      motorRate: 20,
      carRate: 14,
      heavyRate: 3,
      environment: {
        weather: 'heavy-rain',
        dynamicWeather: false,
        timeMode: 'static',
        startHour: 17,
        timeCompression: 0.75,
      },
    },
  },
];

console.log(`Loaded model: ${modelPath} (${model.schema}, layers=${model.layers.length})`);
for (const sc of scenarios) {
  console.log(`\n=== ${sc.name} (${SEEDS.length} seeds x ${SECONDS}s) ===`);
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
      `  ${mode.padEnd(10)} | exited=${(sumExit / n).toFixed(1).padStart(5)} | avgQ=${(sumAvgQ / n).toFixed(1).padStart(5)} | avgW=${(sumAvgW / n).toFixed(1).padStart(5)}s | maxW=${(sumMaxW / n).toFixed(1).padStart(5)}s${mode === 'gpu-dqn' ? ` | sw=${(sumSw / n).toFixed(1)}` : ''}`
    );
  }
}
