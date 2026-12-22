import React from 'react';
import {
  Activity,
  Ambulance,
  Bug,
  Construction,
  FlaskConical,
  MousePointer2,
  PersonStanding,
  Siren,
  Sparkles,
  Target,
  TrafficCone,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { SCENARIO_CHALLENGES } from '../engine/gameplayMetrics';
import { GameplayMetrics, LosGrade, SignalControlMode } from '../engine/types';

export type MapInteractionTool = 'select' | 'roadwork' | 'emergency' | 'signal';

export interface GameplayBarProps {
  activeTool: MapInteractionTool;
  onSelectTool: (tool: MapInteractionTool) => void;
  onSpawnEmergency: () => void;
  onTriggerPelican: () => void;
  onClearHazards: () => void;
  hasActiveHazards: boolean;
  showDiagnostics: boolean;
  onToggleDiagnostics: () => void;
  isMuted: boolean;
  onToggleMute: () => void;
  onOpenLab: (tab: 'ab' | 'calibration') => void;
  onOpenLogReport?: () => void;
  gameplay?: GameplayMetrics;
  activeChallengeId: string | null;
  onSelectChallenge: (id: string | null) => void;
  nearMissCount?: number;
  incidentCount?: number;
  signalMode?: SignalControlMode;
  onSetSignalMode?: (mode: SignalControlMode) => void;
  activeDirectorEventLabel?: string | null;
  activeDirectorEventRemaining?: number;
  directorEnabled?: boolean;
  onToggleDirector?: () => void;
}

const SIGNAL_MODE_OPTIONS: ReadonlyArray<{
  id: SignalControlMode;
  label: string;
  title: string;
  activeCls: string;
}> = [
  { id: 'auto', label: 'Auto', title: 'Mode lampu adaptif / siklus normal', activeCls: 'bg-slate-900 text-white' },
  { id: 'all-red', label: 'All-Red', title: 'Tahan semua lengan merah darurat', activeCls: 'bg-rose-600 text-white' },
  { id: 'flash-yellow', label: 'Flash', title: 'Lampu kuning berkedip (hati-hati)', activeCls: 'bg-amber-500 text-white' },
];

const TOOL_OPTIONS: ReadonlyArray<{
  id: MapInteractionTool;
  label: string;
  title: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'select', label: 'Pilih', title: 'Mode pilih & inspeksi kendaraan', icon: MousePointer2 },
  { id: 'roadwork', label: 'Galian', title: 'Klik peta untuk pasang galian / hambatan jalan', icon: Construction },
  { id: 'emergency', label: 'Darurat', title: 'Klik lengan untuk kirim kendaraan darurat', icon: Siren },
  { id: 'signal', label: 'Lampu', title: 'Klik lengan untuk ubah prioritas lampu', icon: TrafficCone },
];

const LOS_BADGE_STYLE: Record<LosGrade, string> = {
  A: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  B: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  C: 'bg-sky-50 text-sky-700 border-sky-200',
  D: 'bg-amber-50 text-amber-700 border-amber-200',
  E: 'bg-orange-50 text-orange-700 border-orange-200',
  F: 'bg-rose-50 text-rose-700 border-rose-200',
};

export const GameplayBar: React.FC<GameplayBarProps> = ({
  activeTool,
  onSelectTool,
  onSpawnEmergency,
  onTriggerPelican,
  onClearHazards,
  hasActiveHazards,
  showDiagnostics,
  onToggleDiagnostics,
  isMuted,
  onToggleMute,
  onOpenLab,
  onOpenLogReport,
  gameplay,
  activeChallengeId,
  onSelectChallenge,
  nearMissCount = 0,
  incidentCount = 0,
  signalMode = 'auto',
  onSetSignalMode,
  activeDirectorEventLabel = null,
  activeDirectorEventRemaining,
  directorEnabled = false,
  onToggleDirector,
}) => {
  const losGrade = gameplay?.losGrade ?? 'A';
  const score = gameplay?.overallScore ?? 0;
  const fuel = gameplay?.fuelLitersEst ?? 0;
  const co2 = gameplay?.co2KgEst ?? 0;
  const rank = gameplay?.rank;
  const stars = gameplay?.stars ?? 0;
  const comboMultiplier = gameplay?.comboMultiplier ?? 1;

  const isChallengeActive = Boolean(activeChallengeId);
  const challengeMatches = isChallengeActive && gameplay?.challengeId === activeChallengeId;
  const challengeCompleted = challengeMatches ? Boolean(gameplay?.challengeCompleted) : false;
  const challengePassed = challengeMatches ? Boolean(gameplay?.challengePassed) : false;
  const challengeTimeLeft = challengeMatches ? gameplay?.challengeTimeLeft ?? 0 : undefined;

  return (
    <div
      role="toolbar"
      aria-label="Kontrol Interaktif & Evaluasi"
      className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2 shrink-0"
    >
      {/* Left: Tool selector + Quick actions */}
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="group"
          aria-label="Alat interaksi peta"
          className="flex items-center bg-slate-100 p-0.5 rounded-md border border-slate-200"
        >
          {TOOL_OPTIONS.map((tool) => {
            const Icon = tool.icon;
            const active = activeTool === tool.id;
            return (
              <button
                key={tool.id}
                type="button"
                aria-pressed={active}
                title={tool.title}
                onClick={() => onSelectTool(tool.id)}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium transition-colors duration-100 ${
                  active
                    ? 'bg-slate-900 text-white shadow-sm'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/60'
                }`}
              >
                <Icon className="w-3 h-3" />
                <span>{tool.label}</span>
              </button>
            );
          })}
        </div>

        <div className="h-4 w-px bg-slate-200 hidden sm:block" />

        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={onSpawnEmergency}
            title="Luncurkan ambulans prioritas"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 transition-colors duration-100"
          >
            <Ambulance className="w-3 h-3" />
            <span>Ambulans</span>
          </button>

          <button
            type="button"
            onClick={onTriggerPelican}
            title="Aktifkan penyeberangan pejalan kaki (Pelican)"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-sky-50 text-sky-700 border border-sky-200 hover:bg-sky-100 transition-colors duration-100"
          >
            <PersonStanding className="w-3 h-3" />
            <span>Pelican</span>
          </button>

          {hasActiveHazards && (
            <button
              type="button"
              onClick={onClearHazards}
              title="Bersihkan seluruh galian & insiden aktif"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100 transition-colors duration-100"
            >
              <Trash2 className="w-3 h-3" />
              <span>Bersihkan</span>
            </button>
          )}

          <button
            type="button"
            aria-pressed={showDiagnostics}
            onClick={onToggleDiagnostics}
            title="Tampilkan diagnostik TTC & vektor penguncian"
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium border transition-colors duration-100 ${
              showDiagnostics
                ? 'bg-indigo-600 text-white border-indigo-600'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            <Activity className="w-3 h-3" />
            <span>Diagnostik</span>
          </button>

          <button
            type="button"
            aria-pressed={!isMuted}
            aria-label={isMuted ? 'Aktifkan suara simulasi' : 'Bisukan suara simulasi'}
            title={isMuted ? 'Aktifkan audio' : 'Bisukan audio'}
            onClick={onToggleMute}
            className={`inline-flex items-center justify-center p-1.5 rounded-md border transition-colors duration-100 ${
              isMuted
                ? 'bg-slate-50 text-slate-400 border-slate-200 hover:text-slate-700'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {isMuted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
          </button>

          {onSetSignalMode && (
            <>
              <div className="h-4 w-px bg-slate-200 hidden sm:block mx-0.5" />
              <div
                role="group"
                aria-label="Mode darurat lampu lalu lintas"
                className="flex items-center bg-slate-100 p-0.5 rounded-md border border-slate-200"
              >
                {SIGNAL_MODE_OPTIONS.map((opt) => {
                  const active = signalMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      title={opt.title}
                      onClick={() => onSetSignalMode(opt.id)}
                      className={`px-1.5 py-0.5 rounded text-[10.5px] font-semibold transition-colors duration-100 ${
                        active
                          ? `${opt.activeCls} shadow-sm`
                          : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/60'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Right: Challenge selector + Live LOS/Score pill + Lab buttons */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          id="challenge-select"
          name="challenge"
          aria-label="Pilih skenario tantangan"
          value={activeChallengeId ?? ''}
          onChange={(e) => onSelectChallenge(e.target.value ? e.target.value : null)}
          className="px-2 py-1 text-[11px] font-medium text-slate-800 bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-slate-400 transition-colors duration-100 max-w-[165px]"
        >
          <option value="">Sandbox Bebas</option>
          {SCENARIO_CHALLENGES.map((ch) => (
            <option key={ch.id} value={ch.id}>
              {ch.label} ({ch.durationSec}s)
            </option>
          ))}
        </select>

        {!isChallengeActive && onToggleDirector && (
          <button
            type="button"
            aria-pressed={directorEnabled}
            onClick={onToggleDirector}
            title="Aktifkan/matikan Live Event Director acak di mode sandbox"
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium border transition-colors duration-100 ${
              directorEnabled
                ? 'bg-amber-500 text-white border-amber-600'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            <Sparkles className="w-3 h-3" />
            <span>Event</span>
          </button>
        )}

        {activeDirectorEventLabel && (
          <span
            title="Live Director Event sedang berlangsung"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-amber-300 bg-amber-50 text-amber-800 text-[10.5px] font-semibold animate-pulse max-w-[165px]"
          >
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0" />
            <span className="truncate">{activeDirectorEventLabel}</span>
            {activeDirectorEventRemaining !== undefined && (
              <span className="font-mono tabular-nums text-amber-700 shrink-0">
                {Math.ceil(Math.max(0, activeDirectorEventRemaining))}s
              </span>
            )}
          </span>
        )}

        {isChallengeActive && (
          <span
            title={gameplay?.challengeSummary ?? 'Tantangan sedang berjalan'}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-mono tabular-nums font-semibold ${
              challengeCompleted
                ? challengePassed
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-rose-50 text-rose-700 border-rose-200'
                : 'bg-indigo-50 text-indigo-700 border-indigo-200'
            }`}
          >
            {challengeCompleted
              ? challengePassed
                ? 'LULUS'
                : 'GAGAL'
              : `${Math.ceil(challengeTimeLeft ?? 0)}s`}
          </span>
        )}

        <div
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-mono tabular-nums ${LOS_BADGE_STYLE[losGrade]}`}
          title={
            gameplay
              ? `Efisiensi ${gameplay.efficiencyScore} · Keselamatan ${gameplay.safetyScore} · Eco ${gameplay.ecoScore}`
              : 'Metrik Level of Service & Skor'
          }
        >
          <span className="font-bold">LOS {losGrade}</span>
          {rank && (
            <>
              <span className="opacity-50">·</span>
              <span className="font-bold" title={`Rank ${rank}`}>
                {rank}
              </span>
            </>
          )}
          {stars > 0 && (
            <span className="text-amber-500 tracking-tighter" aria-label={`${stars} bintang`}>
              {'★'.repeat(stars)}
            </span>
          )}
          <span className="opacity-50">·</span>
          <span>Skor {score}</span>
          {comboMultiplier > 1 && (
            <span className="rounded bg-indigo-600 px-1 py-0.5 text-[10px] font-bold text-white leading-none">
              x{comboMultiplier.toFixed(1)}
            </span>
          )}
          <span className="opacity-50 hidden xl:inline">·</span>
          <span className="hidden xl:inline">
            {fuel.toFixed(1)}L CO2 {co2.toFixed(1)}kg
          </span>
          {(nearMissCount > 0 || incidentCount > 0) && (
            <>
              <span className="opacity-50 hidden 2xl:inline">·</span>
              <span
                className={`hidden 2xl:inline font-semibold ${
                  incidentCount > 0 ? 'text-rose-700' : 'text-amber-700'
                }`}
              >
                NM {nearMissCount} / INS {incidentCount}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onOpenLab('ab')}
            title="Jalankan benchmark Fixed-Time vs Adaptif AI (seed identik)"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-white text-slate-700 border border-slate-200 hover:bg-slate-50 transition-colors duration-100"
          >
            <FlaskConical className="w-3 h-3 text-indigo-600" />
            <span>A/B Uji</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenLab('calibration')}
            title="Kalibrasi akurasi simulasi terhadap data lapangan"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-white text-slate-700 border border-slate-200 hover:bg-slate-50 transition-colors duration-100"
          >
            <Target className="w-3 h-3 text-emerald-600" />
            <span>Kalibrasi</span>
          </button>

          {onOpenLogReport && (
            <button
              type="button"
              onClick={onOpenLogReport}
              title="Kirim log Flight Recorder (event 1 jam + trajektori 30 detik) ke VPS atau Download JSON"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 transition-colors duration-100"
            >
              <Bug className="w-3 h-3" />
              <span>Kirim Log</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
