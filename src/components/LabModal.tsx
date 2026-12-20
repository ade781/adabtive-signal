import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  FlaskConical,
  Loader2,
  Play,
  Target,
  Trophy,
  X,
} from 'lucide-react';
import { AbComparisonResult, AbMetricsSummary, runAbComparison } from '../engine/abComparison';
import { DEFAULT_OBSERVATIONS, evaluateGroundTruth } from '../engine/groundTruth';
import {
  GroundTruthObservation,
  GroundTruthResult,
  LosGrade,
  PhaseRecord,
  SimConfig,
} from '../engine/types';

export interface LabModalProps {
  open: boolean;
  initialTab: 'ab' | 'calibration';
  onClose: () => void;
  config: SimConfig;
  phaseHistory: PhaseRecord[];
}

const DURATION_OPTIONS = [60, 90, 120] as const;

const LOS_STYLE: Record<LosGrade, string> = {
  A: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  B: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  C: 'bg-sky-50 text-sky-700 border-sky-200',
  D: 'bg-amber-50 text-amber-700 border-amber-200',
  E: 'bg-orange-50 text-orange-700 border-orange-200',
  F: 'bg-rose-50 text-rose-700 border-rose-200',
};

const RATING_STYLE: Record<GroundTruthResult['rating'], string> = {
  Excellent: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  Good: 'bg-sky-50 text-sky-700 border-sky-200',
  Fair: 'bg-amber-50 text-amber-700 border-amber-200',
  'Needs Calibration': 'bg-rose-50 text-rose-700 border-rose-200',
};

function formatSignedPct(val: number): string {
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(1)}%`;
}

function parseNonNegative(raw: string): number {
  const parsed = parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

interface ComparisonCardProps {
  summary: AbMetricsSummary;
  title: string;
  isWinner: boolean;
  accent: 'slate' | 'emerald';
}

const ComparisonCard: React.FC<ComparisonCardProps> = ({ summary, title, isWinner, accent }) => {
  const borderClass = isWinner
    ? accent === 'emerald'
      ? 'border-emerald-400 bg-emerald-50/30'
      : 'border-slate-900 bg-slate-50/70'
    : 'border-slate-200 bg-white';

  const rows: ReadonlyArray<{ label: string; value: React.ReactNode }> = [
    { label: 'Exited', value: `${summary.totalExited} kend` },
    { label: 'Avg Wait', value: `${summary.avgWaitTime.toFixed(1)}s` },
    { label: 'Throughput / jam', value: `${Math.round(summary.throughputPerHour).toLocaleString('id-ID')}` },
    { label: 'Avg Queue', value: `${summary.avgQueue.toFixed(1)} kend` },
    {
      label: 'LOS Grade',
      value: (
        <span
          className={`inline-block px-1.5 py-0.5 rounded border text-[11px] font-semibold ${
            LOS_STYLE[summary.losGrade]
          }`}
        >
          LOS {summary.losGrade}
        </span>
      ),
    },
    { label: 'Near-Miss', value: `${summary.nearMissCount}` },
  ];

  return (
    <div className={`rounded-lg border p-3.5 flex flex-col gap-3 ${borderClass}`}>
      <div className="flex items-start justify-between gap-2">
        <div>
          <h4 className="text-xs font-semibold text-slate-900">{title}</h4>
          <p className="text-[11px] text-slate-500">{summary.label}</p>
        </div>
        {isWinner && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-emerald-600 text-white shrink-0">
            <Trophy className="w-2.5 h-2.5" />
            UNGGUL
          </span>
        )}
      </div>

      <div className="flex items-baseline justify-between px-3 py-2 rounded-md bg-white border border-slate-200">
        <span className="text-[11px] font-medium text-slate-500">Overall Score</span>
        <span className="text-xl font-mono tabular-nums font-bold text-slate-900">
          {summary.overallScore}
          <span className="text-xs font-normal text-slate-400">/100</span>
        </span>
      </div>

      <dl className="divide-y divide-slate-100 text-xs">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between py-1.5">
            <dt className="text-slate-600">{row.label}</dt>
            <dd className="font-mono tabular-nums font-semibold text-slate-900">{row.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
};

export const LabModal: React.FC<LabModalProps> = ({
  open,
  initialTab,
  onClose,
  config,
  phaseHistory,
}) => {
  const [activeTab, setActiveTab] = useState<'ab' | 'calibration'>(initialTab);
  const [durationSec, setDurationSec] = useState<number>(90);
  const [seed, setSeed] = useState<number>(1337);
  const [isRunningAb, setIsRunningAb] = useState<boolean>(false);
  const [abResult, setAbResult] = useState<AbComparisonResult | null>(null);
  const abTimerRef = useRef<number | null>(null);

  const [observation, setObservation] = useState<GroundTruthObservation>(() => ({
    ...DEFAULT_OBSERVATIONS[0],
  }));

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    return () => {
      if (abTimerRef.current !== null) {
        window.clearTimeout(abTimerRef.current);
      }
    };
  }, []);

  const gtResult = useMemo(
    () => evaluateGroundTruth(phaseHistory, observation),
    [phaseHistory, observation]
  );

  const handleRunAb = () => {
    if (isRunningAb) return;
    if (abTimerRef.current !== null) {
      window.clearTimeout(abTimerRef.current);
    }
    setIsRunningAb(true);
    const snapshotConfig = config;
    const runDuration = durationSec;
    const runSeed = Number.isFinite(seed) ? Math.floor(seed) : 1337;

    abTimerRef.current = window.setTimeout(() => {
      abTimerRef.current = null;
      try {
        const res = runAbComparison(
          snapshotConfig,
          { adaptiveSignal: true },
          runDuration,
          runSeed
        );
        setAbResult(res);
      } finally {
        setIsRunningAb(false);
      }
    }, 10);
  };

  if (!open) return null;

  const samplePhaseCount = Math.min(phaseHistory.length, 12);
  const obsTotal = observation.perPhaseMotor + observation.perPhaseCar + observation.perPhaseHeavy;

  const calibrationRows = [
    { label: 'Motor', sim: gtResult.simAvgMotor, obs: observation.perPhaseMotor },
    { label: 'Mobil', sim: gtResult.simAvgCar, obs: observation.perPhaseCar },
    { label: 'Berat', sim: gtResult.simAvgHeavy, obs: observation.perPhaseHeavy },
    { label: 'Total', sim: gtResult.simAvgTotal, obs: obsTotal },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Laboratorium Uji & Kalibrasi"
      className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white border border-slate-200 rounded-lg shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-semibold tracking-tight text-slate-900">
              Laboratorium Adaptive Signal
            </h2>
            <div
              role="tablist"
              aria-label="Tab laboratorium"
              className="flex items-center bg-slate-100 p-0.5 rounded-md border border-slate-200"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'ab'}
                onClick={() => setActiveTab('ab')}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded transition-colors duration-100 ${
                  activeTab === 'ab'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <FlaskConical className="w-3.5 h-3.5" />
                A/B Benchmark
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'calibration'}
                onClick={() => setActiveTab('calibration')}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded transition-colors duration-100 ${
                  activeTab === 'calibration'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Target className="w-3.5 h-3.5" />
                Kalibrasi Lapangan
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup modal laboratorium"
            className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors duration-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 overflow-y-auto flex-1 space-y-4">
          {activeTab === 'ab' && (
            <>
              <div className="flex flex-wrap items-end justify-between gap-3 p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="space-y-1">
                  <h3 className="text-xs font-semibold text-slate-900">
                    Fixed-Time vs Adaptif AI (Seed Identik)
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Menjalankan dua simulasi headless paralel memakai konfigurasi simpang saat ini.
                  </p>
                </div>

                <div className="flex flex-wrap items-end gap-2">
                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                      Durasi
                    </label>
                    <div className="flex items-center bg-white p-0.5 rounded-md border border-slate-200">
                      {DURATION_OPTIONS.map((sec) => (
                        <button
                          key={sec}
                          type="button"
                          aria-pressed={durationSec === sec}
                          onClick={() => setDurationSec(sec)}
                          className={`px-2 py-1 text-[11px] font-mono tabular-nums font-medium rounded transition-colors duration-100 ${
                            durationSec === sec
                              ? 'bg-slate-900 text-white'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {sec}s
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="ab-seed-input"
                      className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1"
                    >
                      Seed
                    </label>
                    <input
                      id="ab-seed-input"
                      type="number"
                      value={seed}
                      onChange={(e) => {
                        const val = parseInt(e.target.value, 10);
                        setSeed(Number.isFinite(val) ? val : 0);
                      }}
                      className="w-24 px-2 py-1 text-xs font-mono tabular-nums text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:border-slate-400 transition-colors duration-100"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={handleRunAb}
                    disabled={isRunningAb}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-emerald-600 text-white border border-emerald-600 hover:bg-emerald-700 disabled:opacity-60 disabled:cursor-wait transition-colors duration-100"
                  >
                    {isRunningAb ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Menjalankan...</span>
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" />
                        <span>Jalankan Uji A/B</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {abResult ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-white border border-slate-200 rounded-lg">
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span className="text-xs font-semibold text-slate-900">
                        {abResult.winner === 'candidate'
                          ? 'Pemenang: Adaptif AI'
                          : abResult.winner === 'baseline'
                          ? 'Pemenang: Fixed-Time'
                          : 'Hasil: Seri'}
                      </span>
                      <span className="text-[11px] font-mono tabular-nums text-slate-500">
                        ({abResult.durationSec}s · seed {abResult.seed})
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono tabular-nums">
                      <span
                        className={`px-2 py-0.5 rounded border font-semibold ${
                          abResult.deltaThroughputPct >= 0
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-rose-50 text-rose-700 border-rose-200'
                        }`}
                      >
                        Throughput {formatSignedPct(abResult.deltaThroughputPct)}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded border font-semibold ${
                          abResult.deltaWaitPct <= 0
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-rose-50 text-rose-700 border-rose-200'
                        }`}
                      >
                        Wait {formatSignedPct(abResult.deltaWaitPct)}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <ComparisonCard
                      summary={abResult.baseline}
                      title="Baseline (Fixed-Time)"
                      isWinner={abResult.winner === 'baseline'}
                      accent="slate"
                    />
                    <ComparisonCard
                      summary={abResult.candidate}
                      title="Candidate (Adaptif AI)"
                      isWinner={abResult.winner === 'candidate'}
                      accent="emerald"
                    />
                  </div>
                </div>
              ) : (
                <div className="py-12 px-4 text-center border border-dashed border-slate-200 rounded-lg bg-slate-50/50">
                  <FlaskConical className="w-6 h-6 text-slate-400 mx-auto mb-2" />
                  <p className="text-xs font-medium text-slate-700">
                    Belum ada hasil benchmark A/B
                  </p>
                  <p className="text-[11px] text-slate-500 mt-1">
                    Pilih durasi dan seed, lalu klik <span className="font-semibold">Jalankan Uji A/B</span> untuk membandingkan performa sinyal.
                  </p>
                </div>
              )}
            </>
          )}

          {activeTab === 'calibration' && (
            <>
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold text-slate-900">
                      Kalibrasi Data Lapangan (Ground Truth — BLUEPRINT Fase 2)
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Membandingkan rata-rata pelepasan per fase simulasi (maks. 12 fase terbaru) dengan data survei.
                    </p>
                  </div>
                </div>

                {/* Preset buttons */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mr-1">
                    Preset:
                  </span>
                  {DEFAULT_OBSERVATIONS.map((preset) => {
                    const active = observation.label === preset.label;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => setObservation({ ...preset })}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors duration-100 ${
                          active
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>

                {/* Observation inputs */}
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="sm:col-span-4">
                    <label
                      htmlFor="gt-label"
                      className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1"
                    >
                      Label Observasi
                    </label>
                    <input
                      id="gt-label"
                      type="text"
                      value={observation.label}
                      onChange={(e) =>
                        setObservation((prev) => ({ ...prev, label: e.target.value }))
                      }
                      className="w-full px-2.5 py-1.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:border-slate-400 transition-colors duration-100"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="gt-motor"
                      className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1"
                    >
                      Motor / Fase
                    </label>
                    <input
                      id="gt-motor"
                      type="number"
                      min={0}
                      step={1}
                      value={observation.perPhaseMotor}
                      onChange={(e) =>
                        setObservation((prev) => ({
                          ...prev,
                          perPhaseMotor: parseNonNegative(e.target.value),
                        }))
                      }
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:border-slate-400 transition-colors duration-100"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="gt-car"
                      className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1"
                    >
                      Mobil / Fase
                    </label>
                    <input
                      id="gt-car"
                      type="number"
                      min={0}
                      step={1}
                      value={observation.perPhaseCar}
                      onChange={(e) =>
                        setObservation((prev) => ({
                          ...prev,
                          perPhaseCar: parseNonNegative(e.target.value),
                        }))
                      }
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:border-slate-400 transition-colors duration-100"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="gt-heavy"
                      className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1"
                    >
                      Kendaraan Berat / Fase
                    </label>
                    <input
                      id="gt-heavy"
                      type="number"
                      min={0}
                      step={1}
                      value={observation.perPhaseHeavy}
                      onChange={(e) =>
                        setObservation((prev) => ({
                          ...prev,
                          perPhaseHeavy: parseNonNegative(e.target.value),
                        }))
                      }
                      className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:border-slate-400 transition-colors duration-100"
                    />
                  </div>

                  <div className="flex flex-col justify-end">
                    <div className="px-2.5 py-1.5 rounded-md bg-white border border-slate-200 flex items-center justify-between">
                      <span className="text-[11px] text-slate-500">Total Obs</span>
                      <span className="text-xs font-mono tabular-nums font-bold text-slate-900">
                        {obsTotal}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Live evaluation panel */}
              {phaseHistory.length === 0 ? (
                <div className="py-10 px-4 text-center border border-dashed border-slate-200 rounded-lg bg-slate-50/50">
                  <Target className="w-6 h-6 text-slate-400 mx-auto mb-2" />
                  <p className="text-xs font-medium text-slate-700">
                    Belum ada riwayat fase simulasi
                  </p>
                  <p className="text-[11px] text-slate-500 mt-1">
                    Jalankan simulasi hingga minimal 1 fase hijau selesai agar metrik MAE, MAPE, RMSE, dan Akurasi dapat dihitung.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {/* KPI strip */}
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                    <div className="col-span-2 sm:col-span-1 p-2.5 rounded-lg border border-slate-200 bg-white flex flex-col justify-between">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Akurasi
                      </span>
                      <div className="flex items-baseline justify-between gap-1 mt-1">
                        <span className="text-lg font-mono tabular-nums font-bold text-slate-900">
                          {gtResult.accuracyPct.toFixed(1)}%
                        </span>
                      </div>
                      <span
                        className={`mt-1.5 inline-flex w-fit px-1.5 py-0.5 rounded border text-[10px] font-semibold ${
                          RATING_STYLE[gtResult.rating]
                        }`}
                      >
                        {gtResult.rating}
                      </span>
                    </div>

                    <div className="p-2.5 rounded-lg border border-slate-200 bg-white">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        MAE
                      </span>
                      <div className="text-lg font-mono tabular-nums font-bold text-slate-900 mt-1">
                        {gtResult.maeTotal.toFixed(2)}
                      </div>
                      <span className="text-[10px] text-slate-400">kend / fase</span>
                    </div>

                    <div className="p-2.5 rounded-lg border border-slate-200 bg-white">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        MAPE
                      </span>
                      <div className="text-lg font-mono tabular-nums font-bold text-slate-900 mt-1">
                        {gtResult.mapePct.toFixed(1)}%
                      </div>
                      <span className="text-[10px] text-slate-400">galat relatif</span>
                    </div>

                    <div className="p-2.5 rounded-lg border border-slate-200 bg-white">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        RMSE
                      </span>
                      <div className="text-lg font-mono tabular-nums font-bold text-slate-900 mt-1">
                        {gtResult.rmseTotal.toFixed(2)}
                      </div>
                      <span className="text-[10px] text-slate-400">kend / fase</span>
                    </div>

                    <div className="p-2.5 rounded-lg border border-slate-200 bg-white">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Sampel
                      </span>
                      <div className="text-lg font-mono tabular-nums font-bold text-slate-900 mt-1">
                        {samplePhaseCount}
                      </div>
                      <span className="text-[10px] text-slate-400">fase terbaru</span>
                    </div>
                  </div>

                  {/* Side-by-side table & bars */}
                  <div className="border border-slate-200 rounded-lg overflow-hidden bg-white">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200">
                        <tr>
                          <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                            Kelas
                          </th>
                          <th className="text-right px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                            Simulasi
                          </th>
                          <th className="text-right px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                            Observasi
                          </th>
                          <th className="text-right px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                            Selisih
                          </th>
                          <th className="text-left px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500 hidden sm:table-cell w-44">
                            Perbandingan
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {calibrationRows.map((row) => {
                          const diff = row.sim - row.obs;
                          const maxBar = Math.max(1, row.sim, row.obs);
                          const simPct = Math.min(100, (row.sim / maxBar) * 100);
                          const obsPct = Math.min(100, (row.obs / maxBar) * 100);
                          const isTotal = row.label === 'Total';

                          return (
                            <tr key={row.label} className={isTotal ? 'bg-slate-50/70 font-semibold' : ''}>
                              <td className="px-3 py-2 text-slate-800">{row.label}</td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums text-indigo-700">
                                {row.sim.toFixed(2)}
                              </td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-700">
                                {row.obs.toFixed(2)}
                              </td>
                              <td
                                className={`px-3 py-2 text-right font-mono tabular-nums ${
                                  Math.abs(diff) <= 1
                                    ? 'text-emerald-700'
                                    : Math.abs(diff) <= 4
                                    ? 'text-amber-700'
                                    : 'text-rose-700'
                                }`}
                              >
                                {diff > 0 ? `+${diff.toFixed(2)}` : diff.toFixed(2)}
                              </td>
                              <td className="px-3 py-2 hidden sm:table-cell">
                                <div className="space-y-1">
                                  <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                                    <div
                                      className="h-full bg-indigo-500 rounded-full"
                                      style={{ width: `${simPct}%` }}
                                    />
                                  </div>
                                  <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                                    <div
                                      className="h-full bg-slate-400 rounded-full"
                                      style={{ width: `${obsPct}%` }}
                                    />
                                  </div>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    <div className="px-3 py-1.5 bg-slate-50 border-t border-slate-100 flex items-center gap-4 text-[10px] text-slate-500">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2.5 h-1.5 rounded-full bg-indigo-500" />
                        Simulasi
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2.5 h-1.5 rounded-full bg-slate-400" />
                        Observasi Lapangan
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
