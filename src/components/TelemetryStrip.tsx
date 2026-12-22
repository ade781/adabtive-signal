import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { CompiledTopology } from '../engine/topologyTypes';
import { ArmId, SignalState, SimStats } from '../engine/types';
import { evaluateLos } from '../utils/trafficMetrics';

interface TelemetryStripProps {
  stats: SimStats;
  signal: SignalState;
  armNames?: Partial<Record<ArmId, string>>;
  compiledTopology?: CompiledTopology;
}

const ARM_SHORT: Record<string, string> = {
  north: 'U',
  east: 'T',
  south: 'S',
  west: 'B',
};

const ARM_FULL: Record<string, string> = {
  north: 'Utara',
  east: 'Timur',
  south: 'Selatan',
  west: 'Barat',
};

const LOS_STYLE: Record<string, string> = {
  A: 'bg-teal-50 text-teal-800 border-teal-200',
  B: 'bg-teal-50 text-teal-800 border-teal-200',
  C: 'bg-amber-50 text-amber-800 border-amber-200',
  D: 'bg-amber-50 text-amber-800 border-amber-200',
  E: 'bg-rose-50 text-rose-800 border-rose-200',
  F: 'bg-rose-50 text-rose-800 border-rose-200',
  '-': 'bg-stone-100 text-stone-600 border-stone-200',
};

/**
 * Single-row compact KPI Ticker (42px) replacing the 4 identical card grid.
 * Period history opens on demand in a clean docked popover above the ticker.
 */
export const TelemetryStrip: React.FC<TelemetryStripProps> = ({
  stats,
  signal,
  armNames,
  compiledTopology,
}) => {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyTab, setHistoryTab] = useState<'phase' | 'cycle'>('phase');

  useEffect(() => {
    if (!historyOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHistoryOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [historyOpen]);

  const hasExitedData = stats.totalExitedAllTime > 0;
  const losEval = evaluateLos(stats.avgWaitTime, stats.totalExitedAllTime);
  const activePhaseLabel =
    signal.multiPhase?.activePhaseLabel || ARM_FULL[signal.activeArm] || signal.activeArm;

  const arms = compiledTopology?.armOrder ?? (['north', 'east', 'south', 'west'] as const);
  const queueLabel = (armId: string) => {
    const customName = compiledTopology?.armsById[armId]?.def.label;
    if (armId in ARM_SHORT) return ARM_SHORT[armId];
    return (customName ?? armNames?.[armId as ArmId] ?? armId).slice(0, 2).toUpperCase();
  };

  return (
    <div className="relative z-20 shrink-0 bg-white border-t border-stone-200">
      {/* On-demand Period History Popover */}
      {historyOpen && (
        <div
          role="dialog"
          aria-label="Riwayat fase dan siklus"
          className="absolute bottom-full right-3 mb-2 w-[420px] max-w-[calc(100vw-24px)] max-h-[300px] bg-white border border-stone-200 rounded-lg shadow-xl flex flex-col overflow-hidden"
        >
          <div className="px-3 py-2 border-b border-stone-200 flex items-center justify-between bg-stone-50">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setHistoryTab('phase')}
                className={`px-2 py-0.5 rounded text-[11px] font-semibold transition-colors duration-100 ${
                  historyTab === 'phase'
                    ? 'bg-stone-900 text-white'
                    : 'text-stone-600 hover:bg-stone-200/70'
                }`}
              >
                Per Fase ({stats.phaseHistory.length})
              </button>
              <button
                type="button"
                onClick={() => setHistoryTab('cycle')}
                className={`px-2 py-0.5 rounded text-[11px] font-semibold transition-colors duration-100 ${
                  historyTab === 'cycle'
                    ? 'bg-stone-900 text-white'
                    : 'text-stone-600 hover:bg-stone-200/70'
                }`}
              >
                Per Siklus ({stats.cycleHistory.length})
              </button>
            </div>
            <button
              type="button"
              onClick={() => setHistoryOpen(false)}
              aria-label="Tutup riwayat"
              className="p-0.5 rounded text-stone-500 hover:bg-stone-200 hover:text-stone-900 transition-colors duration-100"
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.75} />
            </button>
          </div>

          <div className="overflow-y-auto flex-1">
            {historyTab === 'phase' ? (
              stats.phaseHistory.length === 0 ? (
                <div className="py-8 text-center text-xs text-stone-500">
                  Belum ada fase selesai. Riwayat muncul setelah lampu berganti.
                </div>
              ) : (
                <table className="w-full text-[11px] font-mono tabular-nums">
                  <thead className="sticky top-0 bg-stone-50 border-b border-stone-200 text-stone-500">
                    <tr>
                      <th className="py-1.5 px-2.5 text-left font-medium">Fase</th>
                      <th className="py-1.5 px-2 text-right font-medium">Hijau</th>
                      <th className="py-1.5 px-2 text-right font-medium">Keluar</th>
                      <th className="py-1.5 px-2.5 text-right font-medium">Antre</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {stats.phaseHistory.slice(0, 20).map((ph) => (
                      <tr key={ph.phaseIndex} className="text-stone-700">
                        <td className="py-1.5 px-2.5 font-sans font-medium text-stone-900">
                          #{ph.phaseIndex} {ph.phaseLabel || ARM_FULL[ph.arm] || ph.arm}
                        </td>
                        <td className="py-1.5 px-2 text-right">{ph.greenDuration.toFixed(0)}s</td>
                        <td className="py-1.5 px-2 text-right font-semibold text-stone-900">
                          {ph.exitedTotal}
                        </td>
                        <td className="py-1.5 px-2.5 text-right text-stone-500">
                          {ph.queueAtStart}&rarr;{ph.queueAtEnd}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )
            ) : stats.cycleHistory.length === 0 ? (
              <div className="py-8 text-center text-xs text-stone-500">
                Belum ada siklus penuh selesai.
              </div>
            ) : (
              <table className="w-full text-[11px] font-mono tabular-nums">
                <thead className="sticky top-0 bg-stone-50 border-b border-stone-200 text-stone-500">
                  <tr>
                    <th className="py-1.5 px-2.5 text-left font-medium">Siklus</th>
                    <th className="py-1.5 px-2 text-right font-medium">Durasi</th>
                    <th className="py-1.5 px-2 text-right font-medium">Keluar</th>
                    <th className="py-1.5 px-2.5 text-right font-medium">Avg Antre</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {stats.cycleHistory.slice(0, 20).map((cy) => (
                    <tr key={cy.cycleNumber} className="text-stone-700">
                      <td className="py-1.5 px-2.5 font-medium text-stone-900">#{cy.cycleNumber}</td>
                      <td className="py-1.5 px-2 text-right">{cy.totalDuration.toFixed(0)}s</td>
                      <td className="py-1.5 px-2 text-right font-semibold text-stone-900">
                        {cy.exitedTotal}
                      </td>
                      <td className="py-1.5 px-2.5 text-right text-stone-500">
                        {cy.avgQueue.toFixed(1)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* Single-Row KPI Ticker */}
      <div className="min-h-[42px] px-3 lg:px-4 py-1.5 flex items-center justify-between gap-3 overflow-x-auto">
        <div className="flex items-center gap-4 text-[11.5px] font-mono tabular-nums whitespace-nowrap shrink-0">
          {/* Active Phase Output */}
          <div className="flex items-center gap-1.5">
            <span className="font-sans text-[11px] font-medium text-stone-500">
              Fase {activePhaseLabel}:
            </span>
            <span className="font-bold text-stone-900">{stats.currentPhaseExited.total}</span>
            <span className="hidden xl:inline text-[10px] text-stone-500">
              (M {stats.currentPhaseExited.motor} C {stats.currentPhaseExited.car} B {stats.currentPhaseExited.heavy})
            </span>
          </div>

          <span className="h-3.5 w-px bg-stone-200" />

          {/* Cycle Output & Compact AI Counters */}
          <div className="flex items-center gap-1.5">
            <span className="font-sans text-[11px] font-medium text-stone-500">
              Siklus #{signal.cycleNumber}:
            </span>
            <span className="font-bold text-stone-900">{stats.currentCycleExited.total}</span>
            <span className="hidden 2xl:inline text-[10px] text-stone-500">
              Salip {stats.carOvertakeCount ?? 0} · Yield {stats.yieldConflictCount ?? 0} · YBox {stats.yellowBoxHoldCount ?? 0}
            </span>
          </div>

          <span className="h-3.5 w-px bg-stone-200" />

          {/* Queue by Arm */}
          <div className="flex items-center gap-2">
            <span className="font-sans text-[11px] font-medium text-stone-500">Antre:</span>
            <span className="font-bold text-stone-900">{stats.activeQueueCount}</span>
            <div className="hidden md:flex items-center gap-1.5 text-[10.5px] text-stone-600">
              {arms.map((armId) => (
                <span key={armId}>
                  {queueLabel(armId)}:
                  <strong className="text-stone-900 ml-0.5">
                    {stats.queueByArmId?.[armId] ?? stats.queueByArm[armId as ArmId] ?? 0}
                  </strong>
                </span>
              ))}
            </div>
          </div>

          <span className="h-3.5 w-px bg-stone-200" />

          {/* Wait & Throughput */}
          <div className="flex items-center gap-2">
            <span className="font-sans text-[11px] font-medium text-stone-500">Tunggu:</span>
            <span className="font-bold text-stone-900">{stats.avgWaitTime.toFixed(1)}s</span>
            <span className="hidden sm:inline text-stone-400">·</span>
            <span className="hidden sm:inline text-stone-600">
              <strong className="text-stone-900">{Math.round(stats.throughputPerHour)}</strong>/jam
            </span>
          </div>

          {/* Single Semantic LOS Badge */}
          <span
            className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${LOS_STYLE[hasExitedData ? losEval.grade : '-']}`}
            title={hasExitedData ? `Level of Service: ${losEval.grade} (${losEval.fullText})` : 'Menunggu data keluar'}
          >
            {hasExitedData ? `LOS ${losEval.grade}` : 'LOS -'}
          </span>

          {(stats.incidentCount ?? 0) > 0 && (
            <span className="px-1.5 py-0.5 rounded border border-rose-200 bg-rose-50 text-[10px] font-bold text-rose-800">
              INS {stats.incidentCount}
            </span>
          )}
        </div>

        {/* Right: History Toggle */}
        <button
          type="button"
          aria-expanded={historyOpen}
          onClick={() => setHistoryOpen((o) => !o)}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-stone-200 bg-stone-50 hover:bg-stone-100 text-[11px] font-medium text-stone-700 whitespace-nowrap shrink-0 transition-colors duration-100"
        >
          <span>Riwayat</span>
          {historyOpen ? (
            <ChevronDown className="w-3.5 h-3.5" strokeWidth={1.75} />
          ) : (
            <ChevronUp className="w-3.5 h-3.5" strokeWidth={1.75} />
          )}
        </button>
      </div>
    </div>
  );
};
