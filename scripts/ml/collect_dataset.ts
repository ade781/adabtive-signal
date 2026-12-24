import fs from 'node:fs';
import path from 'node:path';
import { TrafficSimulation, DEFAULT_CONFIG } from '../../src/engine/simulation';
import type { ArmId, SimConfig, SimSnapshot } from '../../src/engine/types';

/**
 * Offline RL dataset collector for training an AI Traffic Signal Controller
 * (PyTorch Double-DQN + CQL on Google Colab GPU T4).
 *
 * Usage:
 *   npx tsx scripts/ml/collect_dataset.ts --episodes=16 --seconds=600 --out=./ml_data/signal_dataset.csv
 */

const ARMS: readonly ArmId[] = ['north', 'east', 'south', 'west'];
const MIN_GREEN_SEC = 5;
const MAX_GREEN_SEC = 30;

interface ScenarioDef {
  name: string;
  patch: Partial<SimConfig>;
}

const SCENARIOS: readonly ScenarioDef[] = [
  {
    name: 'balanced',
    patch: { motorRate: 20, carRate: 14, heavyRate: 3, driverDiscipline: 0.72 },
  },
  {
    name: 'busy_balanced',
    patch: { motorRate: 28, carRate: 18, heavyRate: 4, driverDiscipline: 0.65 },
  },
  {
    name: 'asym_ns',
    patch: {
      motorRate: 24,
      carRate: 16,
      heavyRate: 3,
      armWeights: { north: 1.6, east: 0.6, south: 1.5, west: 0.6 },
    },
  },
  {
    name: 'asym_ew',
    patch: {
      motorRate: 24,
      carRate: 16,
      heavyRate: 3,
      armWeights: { north: 0.6, east: 1.6, south: 0.6, west: 1.5 },
    },
  },
  {
    name: 'heavy_corridor',
    patch: { motorRate: 16, carRate: 14, heavyRate: 8, driverDiscipline: 0.75 },
  },
  {
    name: 'low_discipline',
    patch: { motorRate: 26, carRate: 16, heavyRate: 3, driverDiscipline: 0.45 },
  },
];

function getArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function extractState(snap: SimSnapshot): number[] {
  const qByArm = snap.stats.queueByArm;
  const maxWaitByArm: Record<ArmId, number> = { north: 0, east: 0, south: 0, west: 0 };

  for (let i = 0; i < snap.vehicles.length; i++) {
    const v = snap.vehicles[i];
    if (v.distanceAlongPath < v.stopLineDist && v.speed < 1.2) {
      const a = v.originArm as ArmId;
      if (a in maxWaitByArm && v.waitingTime > maxWaitByArm[a]) {
        maxWaitByArm[a] = v.waitingTime;
      }
    }
  }

  const loops = snap.signal.detectorLoops ?? {};
  const activeArm = snap.signal.activeArm;
  const rain = snap.stats.environment?.rainIntensity ?? 0;

  return [
    qByArm.north ?? 0,
    qByArm.east ?? 0,
    qByArm.south ?? 0,
    qByArm.west ?? 0,
    Math.round(maxWaitByArm.north * 10) / 10,
    Math.round(maxWaitByArm.east * 10) / 10,
    Math.round(maxWaitByArm.south * 10) / 10,
    Math.round(maxWaitByArm.west * 10) / 10,
    Math.round((loops.north?.occupancy ?? 0) * 1000) / 1000,
    Math.round((loops.east?.occupancy ?? 0) * 1000) / 1000,
    Math.round((loops.south?.occupancy ?? 0) * 1000) / 1000,
    Math.round((loops.west?.occupancy ?? 0) * 1000) / 1000,
    activeArm === 'north' ? 1 : 0,
    activeArm === 'east' ? 1 : 0,
    activeArm === 'south' ? 1 : 0,
    activeArm === 'west' ? 1 : 0,
    Math.round(snap.signal.phaseElapsed * 10) / 10,
    Math.round(rain * 100) / 100,
  ];
}

const STATE_NAMES = [
  'q_n', 'q_e', 'q_s', 'q_w',
  'w_n', 'w_e', 'w_s', 'w_w',
  'occ_n', 'occ_e', 'occ_s', 'occ_w',
  'act_n', 'act_e', 'act_s', 'act_w',
  'phase_elapsed', 'rain',
] as const;

function maxWaitFromState(s: number[]): number {
  return Math.max(s[4], s[5], s[6], s[7]);
}

function queueSumFromState(s: number[]): number {
  return s[0] + s[1] + s[2] + s[3];
}

function chooseBehaviorAction(
  snap: SimSnapshot,
  policy: 'adaptive' | 'fixed' | 'explore',
  rng: () => number
): 0 | 1 {
  const elapsed = snap.signal.phaseElapsed;
  if (elapsed < MIN_GREEN_SEC) return 0;
  if (elapsed >= MAX_GREEN_SEC) return 1;

  if (policy === 'fixed') {
    return elapsed >= 15 ? 1 : 0;
  }

  const activeArm = snap.signal.activeArm;
  const activeQ = snap.stats.queueByArm[activeArm] ?? 0;
  let maxOtherQ = 0;
  for (const a of ARMS) {
    if (a !== activeArm) {
      const q = snap.stats.queueByArm[a] ?? 0;
      if (q > maxOtherQ) maxOtherQ = q;
    }
  }

  if (policy === 'explore') {
    const switchProb = activeQ === 0 && maxOtherQ > 0 ? 0.65 : elapsed > 18 ? 0.35 : 0.14;
    return rng() < switchProb ? 1 : 0;
  }

  // Heuristic adaptive teacher with mild exploration noise
  if (activeQ === 0 && maxOtherQ > 0) return 1;
  if (maxOtherQ >= activeQ + 6 && elapsed >= 8) return 1;
  if (rng() < 0.08) return 1;
  return 0;
}

function main(): void {
  const episodes = Math.max(1, Number(getArg('episodes', '12')));
  const seconds = Math.max(20, Number(getArg('seconds', '600')));
  const decisionSec = Math.max(0.5, Number(getArg('step', '1.0')));
  const outPath = path.resolve(getArg('out', './ml_data/signal_dataset.csv'));
  const baseSeed = Number(getArg('seed', '1000'));

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const header = [
    'episode',
    'scenario',
    'policy',
    'seed',
    'sim_time',
    ...STATE_NAMES,
    'action',
    'reward',
    ...STATE_NAMES.map((n) => `ns_${n}`),
    'done',
  ].join(',');

  const stream = fs.createWriteStream(outPath, { encoding: 'utf8' });
  stream.write(`${header}\n`);

  const policies: readonly ('adaptive' | 'fixed' | 'explore')[] = ['adaptive', 'explore', 'fixed'];
  let totalRows = 0;
  const tStart = Date.now();

  for (let ep = 0; ep < episodes; ep++) {
    const scenario = SCENARIOS[ep % SCENARIOS.length];
    const policy = policies[ep % policies.length];
    const seed = baseSeed + ep * 37;
    const rng = mulberry32(seed ^ 0x9e3779b9);

    const sim = new TrafficSimulation({
      ...DEFAULT_CONFIG,
      ...scenario.patch,
      adaptiveSignal: false, // Controlled explicitly by our behavior policy below
      signalPhasePreset: '4-phase-split',
      fixedTimestepHz: 30,
      greenDuration: MAX_GREEN_SEC + 5, // Prevent timer auto-cut before decision
      yellowDuration: 3,
      allRedDuration: 1.5,
      incidentsEnabled: true,
      microHazardsEnabled: true,
    });
    sim.setSeed(seed);

    // Warm up 20s so queues exist right away
    for (let w = 0; w < 400; w++) sim.step(0.05);

    const outerDt = 0.05;
    const stepsPerDecision = Math.max(1, Math.round(decisionSec / outerDt));
    const totalDecisions = Math.floor(seconds / decisionSec);
    let epRows = 0;

    for (let d = 0; d < totalDecisions; d++) {
      const snapBefore = sim.getSnapshot();
      const isGreen = snapBefore.signal.activeColor === 'green';

      if (!isGreen) {
        for (let k = 0; k < stepsPerDecision; k++) sim.step(outerDt);
        continue;
      }

      const s = extractState(snapBefore);
      const exitedBefore = snapBefore.stats.totalExitedAllTime;
      const action = chooseBehaviorAction(snapBefore, policy, rng);

      if (action === 1) {
        sim.forceAdvancePhase();
      }

      for (let k = 0; k < stepsPerDecision; k++) {
        sim.step(outerDt);
      }

      const snapAfter = sim.getSnapshot();
      const ns = extractState(snapAfter);
      const deltaExited = Math.max(0, snapAfter.stats.totalExitedAllTime - exitedBefore);
      const qAfter = queueSumFromState(ns);
      const wMaxAfter = maxWaitFromState(ns);
      const reward =
        Math.round((-0.1 * qAfter - 0.01 * wMaxAfter + 1.5 * deltaExited - 0.25 * action) * 1000) /
        1000;
      const done = d === totalDecisions - 1 ? 1 : 0;

      stream.write(
        `${ep},${scenario.name},${policy},${seed},${snapBefore.stats.simTime.toFixed(1)},${s.join(',')},${action},${reward},${ns.join(',')},${done}\n`
      );
      epRows++;
      totalRows++;
    }

    const finalSnap = sim.getSnapshot();
    console.log(
      `[ep ${ep + 1}/${episodes}] ${scenario.name} | ${policy} | rows=${epRows} | exited=${finalSnap.stats.totalExitedAllTime} | avgWait=${finalSnap.stats.avgWaitTime.toFixed(1)}s`
    );
  }

  stream.end(() => {
    const mb = (fs.statSync(outPath).size / (1024 * 1024)).toFixed(2);
    console.log(
      `[DONE] Wrote ${totalRows} transitions (${mb} MB) to ${outPath} in ${((Date.now() - tStart) / 1000).toFixed(1)}s`
    );
  });
}

main();
