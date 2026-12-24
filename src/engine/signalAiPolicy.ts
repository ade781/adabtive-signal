import type { ArmId, SimSnapshot } from './types';

export interface SignalAiLayer {
  weight: number[][];
  bias: number[];
}

export interface SignalAiModel {
  schema: string;
  stateNames: readonly string[];
  actions?: readonly string[];
  activation?: string;
  mean: readonly number[];
  std: readonly number[];
  layers: readonly SignalAiLayer[];
  meta?: Record<string, unknown>;
}

export interface SignalAiGuardOptions {
  minGreenSec?: number;
  maxGreenSec?: number;
  starvationWaitSec?: number;
}

const ARMS: readonly ArmId[] = ['north', 'east', 'south', 'west'];

/**
 * Extracts the exact 22-feature vector shared with scripts/ml/gpu_rl_trainer*.py:
 *   0..3  : queue count (N, E, S, W)
 *   4..7  : max waiting time in seconds (N, E, S, W)
 *   8..11 : detector loop occupancy 0..1 (N, E, S, W)
 *   12..15: queued heavy vehicle count (N, E, S, W)
 *   16..19: active green arm one-hot (N, E, S, W)
 *   20    : phaseElapsed (seconds)
 *   21    : rainIntensity (0..1)
 */
export function extractSignalAiFeatures(
  snapshot: SimSnapshot,
  out: Float32Array = new Float32Array(22)
): Float32Array {
  const q = snapshot.stats.queueByArm;
  let wN = 0, wE = 0, wS = 0, wW = 0;
  let hN = 0, hE = 0, hS = 0, hW = 0;

  const vehs = snapshot.vehicles;
  for (let i = 0; i < vehs.length; i++) {
    const v = vehs[i];
    if (v.distanceAlongPath >= v.stopLineDist || v.speed >= 1.2) continue;
    const isHeavy = v.vClass === 'heavy';
    switch (v.originArm) {
      case 'north':
        if (v.waitingTime > wN) wN = v.waitingTime;
        if (isHeavy) hN += 1;
        break;
      case 'east':
        if (v.waitingTime > wE) wE = v.waitingTime;
        if (isHeavy) hE += 1;
        break;
      case 'south':
        if (v.waitingTime > wS) wS = v.waitingTime;
        if (isHeavy) hS += 1;
        break;
      case 'west':
        if (v.waitingTime > wW) wW = v.waitingTime;
        if (isHeavy) hW += 1;
        break;
    }
  }

  const loops = snapshot.signal.detectorLoops;
  const act = snapshot.signal.activeArm;

  out[0] = q.north ?? 0;
  out[1] = q.east ?? 0;
  out[2] = q.south ?? 0;
  out[3] = q.west ?? 0;
  out[4] = wN;
  out[5] = wE;
  out[6] = wS;
  out[7] = wW;
  out[8] = loops?.north?.occupancy ?? 0;
  out[9] = loops?.east?.occupancy ?? 0;
  out[10] = loops?.south?.occupancy ?? 0;
  out[11] = loops?.west?.occupancy ?? 0;
  out[12] = hN;
  out[13] = hE;
  out[14] = hS;
  out[15] = hW;
  out[16] = act === 'north' ? 1 : 0;
  out[17] = act === 'east' ? 1 : 0;
  out[18] = act === 'south' ? 1 : 0;
  out[19] = act === 'west' ? 1 : 0;
  out[20] = snapshot.signal.phaseElapsed;
  out[21] = snapshot.stats.environment?.rainIntensity ?? 0;
  return out;
}

/**
 * Creates a zero-GC neural signal policy function returning:
 *   0 = hold green phase
 *   1 = switch to next phase
 * Includes safety guards (minGreen, maxGreen, and anti-starvation override).
 */
export function createSignalAiPolicy(
  model: SignalAiModel,
  guards: SignalAiGuardOptions = {}
): (snapshot: SimSnapshot) => 0 | 1 {
  const minGreen = guards.minGreenSec ?? 6;
  const maxGreen = guards.maxGreenSec ?? 28;
  const starvSec = guards.starvationWaitSec ?? 48;

  const inDim = model.mean.length;
  const featBuf = new Float32Array(inDim);
  const layerBufs = model.layers.map((l) => new Float32Array(l.bias.length));
  const normBuf = new Float32Array(inDim);

  return (snapshot: SimSnapshot): 0 | 1 => {
    if (snapshot.signal.activeColor !== 'green') return 0;
    const elapsed = snapshot.signal.phaseElapsed;
    if (elapsed < minGreen) return 0;
    if (elapsed >= maxGreen) return 1;

    extractSignalAiFeatures(snapshot, featBuf);

    // Anti-starvation safety override on waiting red arms
    const actArm = snapshot.signal.activeArm;
    let maxRedWait = 0;
    let actWait = 0;
    for (let i = 0; i < 4; i++) {
      const w = featBuf[4 + i];
      if (ARMS[i] === actArm) actWait = w;
      else if (w > maxRedWait) maxRedWait = w;
    }
    if (maxRedWait >= starvSec && maxRedWait > actWait + 6) {
      return 1;
    }

    // Normalize input
    for (let i = 0; i < inDim; i++) {
      const denom = model.std[i] || 1;
      normBuf[i] = (featBuf[i] - model.mean[i]) / denom;
    }

    // Forward pass (ReLU MLP) reusing preallocated Float32Arrays
    let prev = normBuf;
    for (let li = 0; li < model.layers.length; li++) {
      const layer = model.layers[li];
      const out = layerBufs[li];
      const isLast = li === model.layers.length - 1;
      const wMat = layer.weight;
      const bVec = layer.bias;
      for (let r = 0; r < bVec.length; r++) {
        let sum = bVec[r];
        const row = wMat[r];
        for (let c = 0; c < row.length; c++) {
          sum += row[c] * prev[c];
        }
        out[r] = isLast ? sum : sum > 0 ? sum : 0;
      }
      prev = out;
    }

    if (!Number.isFinite(prev[0]) || !Number.isFinite(prev[1])) return 0;
    return prev[1] > prev[0] ? 1 : 0;
  };
}
