import { GameplayMetrics, LosGrade, RankGrade, SimConfig } from './types';

export interface ScenarioChallenge {
  id: string;
  label: string;
  desc: string;
  durationSec: number;
  targetLos: LosGrade;
  maxIncidents: number;
  maxAvgWait: number;
  patch: Partial<SimConfig>;
}

export const SCENARIO_CHALLENGES: ReadonlyArray<ScenarioChallenge> = [
  {
    id: 'rush-giwangan',
    label: 'Puncak Pagi 120s',
    desc: 'Arus jam sibuk padat (motor & mobil tinggi). Pertahankan kelancaran hingga akhir sesi.',
    durationSec: 120,
    targetLos: 'C',
    maxIncidents: 1,
    maxAvgWait: 25,
    patch: {
      motorRate: 48,
      carRate: 24,
      heavyRate: 6,
      adaptiveSignal: true,
      motorSwarmMode: true,
      motorBoxEnabled: true,
      yellowBoxEnabled: true,
      environment: {
        weather: 'clear',
        timeMode: 'morning-rush',
      },
    },
  },
  {
    id: 'heavy-rain-audit',
    label: 'Ujian Hujan Lebat',
    desc: 'Jarak pengereman memanjang akibat hujan lebat. Jaga nol insiden dan antrean terkendali.',
    durationSec: 100,
    targetLos: 'D',
    maxIncidents: 0,
    maxAvgWait: 38,
    patch: {
      motorRate: 30,
      carRate: 20,
      heavyRate: 5,
      adaptiveSignal: true,
      incidentsEnabled: true,
      pedestriansEnabled: true,
      environment: {
        weather: 'heavy-rain',
        timeMode: 'static',
      },
    },
  },
  {
    id: 'low-discipline',
    label: 'Simpang Semrawut',
    desc: 'Disiplin rendah, hambatan samping aktif, dan perilaku menyerobot meningkat.',
    durationSec: 110,
    targetLos: 'D',
    maxIncidents: 2,
    maxAvgWait: 40,
    patch: {
      motorRate: 44,
      carRate: 22,
      heavyRate: 5,
      driverDiscipline: 0.35,
      yellowBoxEnabled: true,
      sideFrictionEnabled: true,
      smartOvertaking: true,
      oncomingOvertaking: true,
      motorSwarmMode: true,
    },
  },
  {
    id: 'emergency-corridor',
    label: 'Koridor Darurat',
    desc: 'Arus padat dengan prioritas kendaraan darurat. Pastikan simpang tetap responsif dan aman.',
    durationSec: 90,
    targetLos: 'C',
    maxIncidents: 0,
    maxAvgWait: 24,
    patch: {
      motorRate: 36,
      carRate: 20,
      heavyRate: 4,
      adaptiveSignal: true,
      emergencyEnabled: true,
      yellowBoxEnabled: true,
      pedestriansEnabled: true,
      incidentsEnabled: true,
    },
  },
];

const LOS_RANK: Record<LosGrade, number> = {
  A: 1,
  B: 2,
  C: 3,
  D: 4,
  E: 5,
  F: 6,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * HCM / PKJI 2023 signalized intersection Level of Service (LOS A-F) thresholds.
 */
export function computeLosGrade(avgWaitSec: number): LosGrade {
  const wait = Number.isFinite(avgWaitSec) ? Math.max(0, avgWaitSec) : 0;
  if (wait <= 5) return 'A';
  if (wait <= 15) return 'B';
  if (wait <= 25) return 'C';
  if (wait <= 40) return 'D';
  if (wait <= 60) return 'E';
  return 'F';
}

export interface GameplayMetricsInput {
  avgWaitSec: number;
  maxWaitSec: number;
  throughputPerHour: number;
  totalExited: number;
  nearMissCount: number;
  incidentCount: number;
  hardBrakeCount: number;
  activeQueue: number;
  boxStuckCount: number;
  stopGoEvents: number;
  simTime: number;
  activeChallenge?: ScenarioChallenge | null;
  challengeElapsed?: number;
  comboCount?: number;
  comboMultiplier?: number;
  maxCombo?: number;
  scoreTotal?: number;
  activeEventLabel?: string;
  activeEventRemaining?: number;
  interventionCooldownSec?: number;
}

function computeRankAndStars(
  overallScore: number,
  incidentCount: number,
  comboMultiplier: number
): { rank: RankGrade; stars: 0 | 1 | 2 | 3 } {
  // Small combo recognition kept strictly below tier boundaries when multiplier is 1x
  const effectiveScore =
    comboMultiplier > 1 ? Math.min(100, overallScore + Math.min(2, (comboMultiplier - 1) * 1.0)) : overallScore;
  if (effectiveScore >= 88 && incidentCount === 0) {
    return { rank: 'S', stars: 3 };
  }
  if (effectiveScore >= 78) {
    return { rank: 'A', stars: 3 };
  }
  if (effectiveScore >= 66) {
    return { rank: 'B', stars: 2 };
  }
  if (effectiveScore >= 52) {
    return { rank: 'C', stars: 1 };
  }
  if (effectiveScore >= 38) {
    return { rank: 'D', stars: 0 };
  }
  return { rank: 'F', stars: 0 };
}

const IDLE_FUEL_LITERS_PER_VEH_SEC = 0.00028;
const STOP_GO_FUEL_LITERS_PER_EVENT = 0.0038;
const CO2_KG_PER_LITER = 2.31;

/**
 * Computes PKJI LOS grade, estimated fuel/CO2 emissions, safety/efficiency/eco scores,
 * weighted overall score, and optional scenario challenge evaluation.
 */
export function computeGameplayMetrics(params: GameplayMetricsInput): GameplayMetrics {
  const avgWaitSec = Math.max(0, Number.isFinite(params.avgWaitSec) ? params.avgWaitSec : 0);
  const maxWaitSec = Math.max(0, Number.isFinite(params.maxWaitSec) ? params.maxWaitSec : 0);
  const throughputPerHour = Math.max(0, Number.isFinite(params.throughputPerHour) ? params.throughputPerHour : 0);
  const totalExited = Math.max(0, Number.isFinite(params.totalExited) ? params.totalExited : 0);
  const nearMissCount = Math.max(0, Number.isFinite(params.nearMissCount) ? params.nearMissCount : 0);
  const incidentCount = Math.max(0, Number.isFinite(params.incidentCount) ? params.incidentCount : 0);
  const hardBrakeCount = Math.max(0, Number.isFinite(params.hardBrakeCount) ? params.hardBrakeCount : 0);
  const activeQueue = Math.max(0, Number.isFinite(params.activeQueue) ? params.activeQueue : 0);
  const boxStuckCount = Math.max(0, Number.isFinite(params.boxStuckCount) ? params.boxStuckCount : 0);
  const stopGoEvents = Math.max(0, Number.isFinite(params.stopGoEvents) ? params.stopGoEvents : 0);
  const simTime = Math.max(0, Number.isFinite(params.simTime) ? params.simTime : 0);

  const losGrade = computeLosGrade(avgWaitSec);

  // Fuel & CO2 estimate from cumulative idle waiting + active queue + stop-go accelerations
  const completedWaitVehSec = totalExited * avgWaitSec;
  const activeQueueWindowSec = Math.min(simTime, Math.max(4, Math.min(18, avgWaitSec > 0 ? avgWaitSec * 0.5 : 6)));
  const activeIdleVehSec = activeQueue * activeQueueWindowSec;
  const totalIdleVehSec = completedWaitVehSec + activeIdleVehSec;
  const fuelLitersEst = +(
    totalIdleVehSec * IDLE_FUEL_LITERS_PER_VEH_SEC +
    stopGoEvents * STOP_GO_FUEL_LITERS_PER_EVENT
  ).toFixed(3);
  const co2KgEst = +(fuelLitersEst * CO2_KG_PER_LITER).toFixed(3);

  // Efficiency score (0..100): delay, max-wait tail, throughput, and box-gridlock
  const waitPenalty = clamp((avgWaitSec / 65) * 65, 0, 75);
  const tailWaitPenalty = clamp(((maxWaitSec - avgWaitSec) / 90) * 12, 0, 15);
  const boxPenalty = clamp(boxStuckCount * 8, 0, 24);
  const throughputBonus = clamp((throughputPerHour / 3200) * 20, 0, 20);
  const efficiencyScore = Math.round(
    clamp(80 - waitPenalty - tailWaitPenalty - boxPenalty + throughputBonus, 0, 100)
  );

  // Safety score (0..100): incidents, near-misses, hard brakes, box stalls
  const incidentPenalty = incidentCount * 22;
  const exposureDenom = Math.max(10, totalExited + activeQueue);
  const nearMissRatePenalty = clamp((nearMissCount / exposureDenom) * 140, 0, 35);
  const hardBrakeRatePenalty = clamp((hardBrakeCount / exposureDenom) * 32, 0, 20);
  const safetyBoxPenalty = clamp(boxStuckCount * 5, 0, 15);
  const safetyScore = Math.round(
    clamp(100 - incidentPenalty - nearMissRatePenalty - hardBrakeRatePenalty - safetyBoxPenalty, 0, 100)
  );

  // Eco score (0..100): fuel intensity per vehicle & stop-go churn
  const fuelPerVehicle = fuelLitersEst / Math.max(1, totalExited + activeQueue * 0.5);
  const stopGoPerVehicle = stopGoEvents / Math.max(1, totalExited + activeQueue);
  const fuelIntensityPenalty = clamp((fuelPerVehicle / 0.035) * 48, 0, 60);
  const stopGoPenalty = clamp(stopGoPerVehicle * 14, 0, 25);
  const queueIdlePenalty = clamp((activeQueue / 40) * 15, 0, 15);
  const ecoScore = Math.round(clamp(100 - fuelIntensityPenalty - stopGoPenalty - queueIdlePenalty, 0, 100));

  // Weighted composite score
  const overallScore = Math.round(clamp(efficiencyScore * 0.4 + safetyScore * 0.35 + ecoScore * 0.25, 0, 100));

  const comboCount =
    params.comboCount !== undefined && Number.isFinite(params.comboCount)
      ? Math.max(0, Math.floor(params.comboCount))
      : 0;
  const comboMultiplier =
    params.comboMultiplier !== undefined && Number.isFinite(params.comboMultiplier)
      ? Math.max(1, params.comboMultiplier)
      : 1;
  const maxCombo =
    params.maxCombo !== undefined && Number.isFinite(params.maxCombo)
      ? Math.max(comboCount, Math.floor(params.maxCombo))
      : comboCount;
  const scoreTotal =
    params.scoreTotal !== undefined && Number.isFinite(params.scoreTotal)
      ? Math.max(0, Math.round(params.scoreTotal))
      : 0;
  const { rank, stars } = computeRankAndStars(overallScore, incidentCount, comboMultiplier);

  const result: GameplayMetrics = {
    losGrade,
    safetyScore,
    efficiencyScore,
    ecoScore,
    overallScore,
    fuelLitersEst,
    co2KgEst,
    stopGoEvents,
    comboCount,
    comboMultiplier,
    maxCombo,
    scoreTotal,
    stars,
    rank,
    activeEventLabel: params.activeEventLabel,
    activeEventRemaining:
      params.activeEventRemaining !== undefined && Number.isFinite(params.activeEventRemaining)
        ? Math.max(0, params.activeEventRemaining)
        : undefined,
    interventionCooldownSec:
      params.interventionCooldownSec !== undefined && Number.isFinite(params.interventionCooldownSec)
        ? Math.max(0, params.interventionCooldownSec)
        : undefined,
  };

  if (params.activeChallenge) {
    const ch = params.activeChallenge;
    const elapsed = Math.max(0, Number.isFinite(params.challengeElapsed) ? params.challengeElapsed! : simTime);
    const timeLeft = Math.max(0, +(ch.durationSec - elapsed).toFixed(1));
    const completed = elapsed >= ch.durationSec;

    const losOk = LOS_RANK[losGrade] <= LOS_RANK[ch.targetLos];
    const incidentsOk = incidentCount <= ch.maxIncidents;
    const waitOk = avgWaitSec <= ch.maxAvgWait;
    const flowOk = totalExited > 0;
    const passed = completed && losOk && incidentsOk && waitOk && flowOk;

    let summary: string;
    if (!completed) {
      const checks = [
        `LOS ${losGrade}/${ch.targetLos}`,
        `Tunggu ${avgWaitSec.toFixed(1)}/${ch.maxAvgWait}s`,
        `Insiden ${incidentCount}/${ch.maxIncidents}`,
      ];
      summary = `Berjalan (${Math.ceil(timeLeft)}s tersisa) — ${checks.join(' · ')}`;
    } else if (passed) {
      summary = `LULUS! LOS ${losGrade} (target ≤ ${ch.targetLos}), tunggu ${avgWaitSec.toFixed(1)}s, insiden ${incidentCount}.`;
    } else {
      const reasons: string[] = [];
      if (!flowOk) reasons.push('belum ada kendaraan keluar');
      if (!losOk) reasons.push(`LOS ${losGrade} > target ${ch.targetLos}`);
      if (!waitOk) reasons.push(`tunggu ${avgWaitSec.toFixed(1)}s > ${ch.maxAvgWait}s`);
      if (!incidentsOk) reasons.push(`insiden ${incidentCount} > maks ${ch.maxIncidents}`);
      summary = `GAGAL: ${reasons.join(', ')}.`;
    }

    result.challengeId = ch.id;
    result.challengeLabel = ch.label;
    result.challengeTimeLeft = timeLeft;
    result.challengeCompleted = completed;
    result.challengePassed = passed;
    result.challengeSummary = summary;
  } else {
    result.challengeId = null;
  }

  return result;
}
