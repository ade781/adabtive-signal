import React from 'react';
import {
  Activity,
  Ambulance,
  Bug,
  Construction,
  FlaskConical,
  MousePointer2,
  Siren,
  Target,
  TrafficCone,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { GameplayMetrics, SignalControlMode } from '../engine/types';

export type MapInteractionTool = 'select' | 'roadwork' | 'emergency' | 'signal';

export interface GameplayBarProps {
  activeTool: MapInteractionTool;
  onSelectTool: (tool: MapInteractionTool) => void;
  onSpawnEmergency: () => void;
  onTriggerPelican?: () => void;
  onClearHazards: () => void;
  hasActiveHazards: boolean;
  showDiagnostics: boolean;
  onToggleDiagnostics: () => void;
  isMuted: boolean;
  onToggleMute: () => void;
  onOpenLab: (tab: 'ab' | 'calibration') => void;
  onOpenLogReport?: () => void;
  gameplay?: GameplayMetrics;
  activeChallengeId?: string | null;
  onSelectChallenge?: (id: string | null) => void;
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
}> = [
  { id: 'auto', label: 'Auto', title: 'Siklus lampu otomatis / adaptif' },
  { id: 'all-red', label: 'All-Red', title: 'Tahan semua lengan merah' },
  { id: 'flash-yellow', label: 'Flash', title: 'Kuning berkedip (Pak Ogah)' },
];

const TOOL_OPTIONS: ReadonlyArray<{
  id: MapInteractionTool;
  label: string;
  title: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number | string }>;
}> = [
  { id: 'select', label: 'Pilih', title: 'Pilih & inspeksi kendaraan', icon: MousePointer2 },
  { id: 'roadwork', label: 'Galian', title: 'Klik peta untuk pasang atau hapus galian', icon: Construction },
  { id: 'emergency', label: 'Darurat', title: 'Klik lengan untuk kirim ambulans', icon: Siren },
  { id: 'signal', label: 'Lampu', title: 'Klik lengan untuk prioritas lampu', icon: TrafficCone },
];

/**
 * Floating single-row Control Dock anchored at the bottom center of the map canvas.
 * Solid white surface (zero backdrop blur) for instant INP & locked 60 FPS.
 */
export const GameplayBar: React.FC<GameplayBarProps> = ({
  activeTool,
  onSelectTool,
  onSpawnEmergency,
  onClearHazards,
  hasActiveHazards,
  showDiagnostics,
  onToggleDiagnostics,
  isMuted,
  onToggleMute,
  onOpenLab,
  onOpenLogReport,
  signalMode = 'auto',
  onSetSignalMode,
  activeDirectorEventLabel = null,
  activeDirectorEventRemaining,
}) => {
  return (
    <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-20 flex flex-col items-center gap-1.5 max-w-[calc(100%-24px)]">
      {activeDirectorEventLabel && (
        <div className="pointer-events-auto inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-amber-300 bg-amber-50 text-[11px] font-semibold text-amber-900 whitespace-nowrap">
          <span className="w-1.5 h-1.5 rounded-full bg-amber-600 animate-pulse" />
          <span>{activeDirectorEventLabel}</span>
          {activeDirectorEventRemaining !== undefined && (
            <span className="font-mono tabular-nums text-amber-700">
              {Math.ceil(activeDirectorEventRemaining)}s
            </span>
          )}
        </div>
      )}

      <div
        role="toolbar"
        aria-label="Alat interaksi peta"
        className="pointer-events-auto flex items-center gap-1 p-1 rounded-lg bg-white border border-stone-200 shadow-sm overflow-x-auto max-w-full"
      >
        {/* Map Interaction Tools */}
        <div className="flex items-center gap-0.5 shrink-0">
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
                className={`inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[11px] font-medium whitespace-nowrap transition-colors duration-100 ${
                  active
                    ? 'bg-stone-900 text-white'
                    : 'text-stone-700 hover:bg-stone-100 hover:text-stone-900'
                }`}
              >
                <Icon className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span className="hidden sm:inline">{tool.label}</span>
              </button>
            );
          })}
        </div>

        <span className="h-5 w-px bg-stone-200 mx-0.5 shrink-0" />

        {/* Signal Emergency Mode */}
        {onSetSignalMode && (
          <>
            <div
              role="group"
              aria-label="Mode sinyal"
              className="flex items-center gap-0.5 shrink-0"
            >
              {SIGNAL_MODE_OPTIONS.map((opt) => {
                const active = signalMode === opt.id;
                const activeCls =
                  opt.id === 'all-red'
                    ? 'bg-rose-700 text-white'
                    : opt.id === 'flash-yellow'
                      ? 'bg-amber-600 text-white'
                      : 'bg-teal-700 text-white';
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    title={opt.title}
                    onClick={() => onSetSignalMode(opt.id)}
                    className={`px-2 py-1.5 rounded-md text-[11px] font-semibold whitespace-nowrap transition-colors duration-100 ${
                      active
                        ? activeCls
                        : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <span className="h-5 w-px bg-stone-200 mx-0.5 shrink-0" />
          </>
        )}

        {/* Quick Actions */}
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={onSpawnEmergency}
            title="Luncurkan ambulans prioritas"
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[11px] font-medium text-rose-700 hover:bg-rose-50 whitespace-nowrap transition-colors duration-100"
          >
            <Ambulance className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span className="hidden md:inline">Ambulans</span>
          </button>

          {hasActiveHazards && (
            <button
              type="button"
              onClick={onClearHazards}
              title="Bersihkan galian & insiden aktif"
              className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[11px] font-medium text-amber-800 hover:bg-amber-50 whitespace-nowrap transition-colors duration-100"
            >
              <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span className="hidden md:inline">Bersihkan</span>
            </button>
          )}

          <button
            type="button"
            aria-pressed={showDiagnostics}
            onClick={onToggleDiagnostics}
            title="Tampilkan diagnostik TTC & vektor penguncian"
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[11px] font-medium whitespace-nowrap transition-colors duration-100 ${
              showDiagnostics
                ? 'bg-teal-700 text-white'
                : 'text-stone-700 hover:bg-stone-100'
            }`}
          >
            <Activity className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span className="hidden lg:inline">Diagnostik</span>
          </button>

          <button
            type="button"
            aria-pressed={!isMuted}
            aria-label={isMuted ? 'Aktifkan suara' : 'Bisukan suara'}
            title={isMuted ? 'Aktifkan audio' : 'Bisukan audio'}
            onClick={onToggleMute}
            className="inline-flex items-center justify-center p-1.5 rounded-md text-stone-600 hover:bg-stone-100 hover:text-stone-900 transition-colors duration-100"
          >
            {isMuted ? (
              <VolumeX className="w-3.5 h-3.5" strokeWidth={1.75} />
            ) : (
              <Volume2 className="w-3.5 h-3.5" strokeWidth={1.75} />
            )}
          </button>
        </div>

        <span className="h-5 w-px bg-stone-200 mx-0.5 shrink-0" />

        {/* Analysis & Flight Recorder */}
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => onOpenLab('ab')}
            title="Bandingkan Fixed-Time vs Adaptif AI"
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[11px] font-medium text-stone-700 hover:bg-stone-100 whitespace-nowrap transition-colors duration-100"
          >
            <FlaskConical className="w-3.5 h-3.5 text-teal-700" strokeWidth={1.75} />
            <span className="hidden xl:inline">A/B Uji</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenLab('calibration')}
            title="Kalibrasi akurasi terhadap data lapangan"
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[11px] font-medium text-stone-700 hover:bg-stone-100 whitespace-nowrap transition-colors duration-100"
          >
            <Target className="w-3.5 h-3.5 text-teal-700" strokeWidth={1.75} />
            <span className="hidden xl:inline">Kalibrasi</span>
          </button>

          {onOpenLogReport && (
            <button
              type="button"
              onClick={onOpenLogReport}
              title="Kirim log Flight Recorder ke VPS atau Download JSON"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[11px] font-semibold bg-teal-50 text-teal-800 border border-teal-200 hover:bg-teal-100 whitespace-nowrap transition-colors duration-100"
            >
              <Bug className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Kirim Log</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
