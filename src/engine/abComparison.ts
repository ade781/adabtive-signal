import { computeGameplayMetrics, computeLosGrade } from './gameplayMetrics';
import { TrafficSimulation } from './simulation';
import { LosGrade, SimConfig } from './types';

export interface AbMetricsSummary {
  label: string;
  totalExited: number;
  avgWaitTime: number;
  maxWaitTime: number;
  throughputPerHour: number;
  avgQueue: number;
  losGrade: LosGrade;
  nearMissCount: number;
  overallScore: number;
}

export interface AbComparisonResult {
  durationSec: number;
  seed: number;
  baseline: AbMetricsSummary;
  candidate: AbMetricsSummary;
  deltaThroughputPct: number;
  deltaWaitPct: number;
  winner: 'baseline' | 'candidate' | 'tie';
}

interface SeedableSimulation {
  setSeed?: (seed: number) => void;
}

const FIXED_DT = 0.05;

function applyOptionalSeed(sim: TrafficSimulation, seed: number): void {
  const maybeSeedable = sim as SeedableSimulation;
  if (typeof maybeSeedable.setSeed === 'function') {
    maybeSeedable.setSeed(seed);
  }
}

function estimateHardBrakesFromSnapshot(
  driverStats: ReturnType<TrafficSimulation['getSnapshot']>['stats']['driverStats']
): number {
  if (!driverStats) return 0;
  let total = 0;
  for (const key of Object.keys(driverStats) as Array<keyof typeof driverStats>) {
    total += driverStats[key]?.hardBrakes ?? 0;
  }
  return total;
}

function runHeadless(
  label: string,
  config: SimConfig,
  durationSec: number,
  seed: number
): AbMetricsSummary {
  const sim = new TrafficSimulation(config);
  applyOptionalSeed(sim, seed);

  const steps = Math.max(1, Math.round(durationSec / FIXED_DT));
  let queueSum = 0;
  let queueSamples = 0;
  const sampleEverySteps = Math.max(1, Math.round(1 / FIXED_DT));

  for (let i = 1; i <= steps; i += 1) {
    sim.step(FIXED_DT);
    if (i % sampleEverySteps === 0 || i === steps) {
      queueSum += sim.getSnapshot().stats.activeQueueCount;
      queueSamples += 1;
    }
  }

  const snap = sim.getSnapshot();
  const { stats } = snap;
  const avgQueue = queueSamples > 0 ? +(queueSum / queueSamples).toFixed(1) : stats.activeQueueCount;
  const nearMissCount = stats.nearMissCount ?? 0;
  const incidentCount = stats.incidentCount ?? 0;
  const hardBrakeCount = estimateHardBrakesFromSnapshot(stats.driverStats);
  const losGrade = stats.gameplay?.losGrade ?? computeLosGrade(stats.avgWaitTime);

  const computedGameplay =
    stats.gameplay ??
    computeGameplayMetrics({
      avgWaitSec: stats.avgWaitTime,
      maxWaitSec: stats.maxWaitTime,
      throughputPerHour: stats.throughputPerHour,
      totalExited: stats.totalExitedAllTime,
      nearMissCount,
      incidentCount,
      hardBrakeCount,
      activeQueue: stats.activeQueueCount,
      boxStuckCount: stats.boxStuckCount,
      stopGoEvents: Math.round(stats.totalExitedAllTime + stats.activeQueueCount * 0.6),
      simTime: stats.simTime,
    });

  return {
    label,
    totalExited: stats.totalExitedAllTime,
    avgWaitTime: stats.avgWaitTime,
    maxWaitTime: stats.maxWaitTime,
    throughputPerHour: stats.throughputPerHour,
    avgQueue,
    losGrade,
    nearMissCount,
    overallScore: computedGameplay.overallScore,
  };
}

function pctDelta(baselineVal: number, candidateVal: number): number {
  if (baselineVal <= 0) {
    return candidateVal > 0 ? 100 : 0;
  }
  return +(((candidateVal - baselineVal) / baselineVal) * 100).toFixed(1);
}

/**
 * Runs a deterministic head-to-head comparison between fixed-time baseline and candidate
 * signal/traffic configuration using parallel headless TrafficSimulation instances.
 */
export function runAbComparison(
  baseConfig: SimConfig,
  candidatePatch: Partial<SimConfig> = { adaptiveSignal: true },
  durationSec = 90,
  seed = 1337
): AbComparisonResult {
  const safeDuration = Math.max(10, Math.min(600, Number.isFinite(durationSec) ? durationSec : 90));
  const safeSeed = Number.isFinite(seed) ? Math.floor(seed) : 1337;

  const baselineConfig: SimConfig = {
    ...baseConfig,
    adaptiveSignal: false,
  };
  const candidateConfig: SimConfig = {
    ...baseConfig,
    ...candidatePatch,
  };

  const baselineLabel = 'Fixed-Time Baseline';
  const candidateLabel =
    candidateConfig.adaptiveSignal && !candidatePatch.scenarioName
      ? 'Adaptive AI Candidate'
      : candidatePatch.scenarioName || 'Candidate Config';

  const baseline = runHeadless(baselineLabel, baselineConfig, safeDuration, safeSeed);
  const candidate = runHeadless(candidateLabel, candidateConfig, safeDuration, safeSeed);

  const deltaThroughputPct = pctDelta(baseline.throughputPerHour, candidate.throughputPerHour);
  const deltaWaitPct = pctDelta(baseline.avgWaitTime, candidate.avgWaitTime);

  let winner: AbComparisonResult['winner'] = 'tie';
  const scoreDiff = candidate.overallScore - baseline.overallScore;
  if (scoreDiff >= 1) {
    winner = 'candidate';
  } else if (scoreDiff <= -1) {
    winner = 'baseline';
  } else if (candidate.throughputPerHour > baseline.throughputPerHour && candidate.avgWaitTime <= baseline.avgWaitTime) {
    winner = 'candidate';
  } else if (baseline.throughputPerHour > candidate.throughputPerHour && baseline.avgWaitTime <= candidate.avgWaitTime) {
    winner = 'baseline';
  }

  return {
    durationSec: safeDuration,
    seed: safeSeed,
    baseline,
    candidate,
    deltaThroughputPct,
    deltaWaitPct,
    winner,
  };
}
