import { GroundTruthObservation, GroundTruthResult, PhaseRecord } from './types';

const MAX_PHASE_WINDOW = 12;

export const DEFAULT_OBSERVATIONS: ReadonlyArray<GroundTruthObservation> = [
  {
    label: 'Simpang 4 Urban Sedang',
    perPhaseMotor: 16,
    perPhaseCar: 7,
    perPhaseHeavy: 2,
    avgWaitSec: 18,
  },
  {
    label: 'Koridor Puncak Pagi (Padat Motor)',
    perPhaseMotor: 28,
    perPhaseCar: 9,
    perPhaseHeavy: 2,
    avgWaitSec: 26,
  },
  {
    label: 'Arteri Campuran & Angkutan Berat',
    perPhaseMotor: 14,
    perPhaseCar: 10,
    perPhaseHeavy: 4,
    avgWaitSec: 22,
  },
];

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function classifyAccuracy(accuracyPct: number): GroundTruthResult['rating'] {
  if (accuracyPct >= 90) return 'Excellent';
  if (accuracyPct >= 75) return 'Good';
  if (accuracyPct >= 60) return 'Fair';
  return 'Needs Calibration';
}

/**
 * Evaluates simulated per-phase discharge counts against a field ground-truth observation.
 * Uses the most recent up to 12 completed phases (`phaseHistory` is newest-first).
 */
export function evaluateGroundTruth(
  phaseHistory: readonly PhaseRecord[],
  observation: GroundTruthObservation
): GroundTruthResult {
  const obsMotor = Math.max(0, Number.isFinite(observation.perPhaseMotor) ? observation.perPhaseMotor : 0);
  const obsCar = Math.max(0, Number.isFinite(observation.perPhaseCar) ? observation.perPhaseCar : 0);
  const obsHeavy = Math.max(0, Number.isFinite(observation.perPhaseHeavy) ? observation.perPhaseHeavy : 0);
  const obsTotal = obsMotor + obsCar + obsHeavy;

  const sample = phaseHistory.slice(0, MAX_PHASE_WINDOW);
  const n = sample.length;

  if (n === 0) {
    return {
      simAvgMotor: 0,
      simAvgCar: 0,
      simAvgHeavy: 0,
      simAvgTotal: 0,
      obsTotal: +obsTotal.toFixed(2),
      maeTotal: +obsTotal.toFixed(2),
      mapePct: obsTotal > 0 ? 100 : 0,
      rmseTotal: +obsTotal.toFixed(2),
      accuracyPct: 0,
      rating: 'Needs Calibration',
    };
  }

  let sumMotor = 0;
  let sumCar = 0;
  let sumHeavy = 0;
  let sumTotal = 0;
  let absErrSum = 0;
  let sqErrSum = 0;
  let pctErrSum = 0;

  for (const p of sample) {
    const motor = Math.max(0, p.exitedMotor);
    const car = Math.max(0, p.exitedCar);
    const heavy = Math.max(0, p.exitedHeavy);
    const total = Number.isFinite(p.exitedTotal) ? Math.max(0, p.exitedTotal) : motor + car + heavy;

    sumMotor += motor;
    sumCar += car;
    sumHeavy += heavy;
    sumTotal += total;

    const err = Math.abs(total - obsTotal);
    absErrSum += err;
    sqErrSum += err * err;

    if (obsTotal > 0) {
      pctErrSum += (err / obsTotal) * 100;
    } else {
      pctErrSum += total === 0 ? 0 : 100;
    }
  }

  const simAvgMotor = +(sumMotor / n).toFixed(2);
  const simAvgCar = +(sumCar / n).toFixed(2);
  const simAvgHeavy = +(sumHeavy / n).toFixed(2);
  const simAvgTotal = +(sumTotal / n).toFixed(2);
  const maeTotal = +(absErrSum / n).toFixed(2);
  const rmseTotal = +Math.sqrt(sqErrSum / n).toFixed(2);
  const mapePct = +(pctErrSum / n).toFixed(1);
  const accuracyPct = +clamp(100 - mapePct, 0, 100).toFixed(1);

  return {
    simAvgMotor,
    simAvgCar,
    simAvgHeavy,
    simAvgTotal,
    obsTotal: +obsTotal.toFixed(2),
    maeTotal,
    mapePct,
    rmseTotal,
    accuracyPct,
    rating: classifyAccuracy(accuracyPct),
  };
}
