import React from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  Download,
  MapPin,
  PenTool,
  Settings,
  SlidersHorizontal,
  Clock,
  CloudRain,
} from 'lucide-react';
import {
  EnvironmentTelemetry,
  SignalState,
  SimConfig,
} from '../engine/types';
import { AppView } from '../App';
import { resolveAssetUrl } from '../canvas/assetLoader';

interface TopBarProps {
  activeView: AppView;
  onViewChange: (view: AppView) => void;
  running: boolean;
  onToggleRun: () => void;
  onReset: () => void;
  onDownloadReport: () => void;
  isExporting?: boolean;
  speed: number;
  onSpeedChange: (s: number) => void;
  signal: SignalState;
  config: SimConfig;
  phaseDuration: number;
  simTime: number;
  environment?: EnvironmentTelemetry;
  liveMode?: 'live' | 'reconnecting' | 'local';
  liveViewers?: number;
  liveUptimeSec?: number;
  liveStartedAtMs?: number | null;
  controlDrawerOpen?: boolean;
  onToggleControlDrawer?: () => void;
}

export function formatUptime(totalSec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(totalSec) ? totalSec : 0));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) return `${days}h ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  return `${pad(hours)}:${pad(mins)}:${pad(secs)}`;
}

const ARM_LABELS: Record<string, string> = {
  north: 'Utara',
  east: 'Timur',
  south: 'Selatan',
  west: 'Barat',
};

const SIGNAL_DOT: Record<string, string> = {
  green: 'bg-teal-600',
  yellow: 'bg-amber-500',
  red: 'bg-rose-600',
};

const PROGRESS_BAR: Record<string, string> = {
  green: 'bg-teal-600',
  yellow: 'bg-amber-500',
  red: 'bg-rose-600',
};

export const TopBar: React.FC<TopBarProps> = ({
  activeView,
  onViewChange,
  running,
  onToggleRun,
  onReset,
  onDownloadReport,
  isExporting = false,
  speed,
  onSpeedChange,
  signal,
  config,
  phaseDuration,
  simTime,
  environment,
  liveMode = 'local',
  liveViewers = 1,
  liveUptimeSec,
  liveStartedAtMs,
  controlDrawerOpen = false,
  onToggleControlDrawer,
}) => {
  const displayRemaining = Math.max(0, signal.phaseRemaining);
  const pct =
    phaseDuration > 0
      ? Math.max(0, Math.min(100, (displayRemaining / phaseDuration) * 100))
      : 0;
  const isFlash = signal.mode === 'flash-yellow';
  const isManualAllRed = signal.mode === 'all-red';
  const isHold = signal.mode === 'hold';

  const activeDotColor = isFlash
    ? 'bg-amber-500 animate-pulse'
    : isManualAllRed
      ? 'bg-rose-600'
      : isHold
        ? 'bg-teal-600'
        : SIGNAL_DOT[signal.activeColor];

  const activePhaseDisplay = isFlash
    ? 'Flash Pak Ogah'
    : isManualAllRed
      ? 'All-Red'
      : isHold
        ? `Hold ${ARM_LABELS[signal.holdArmId ?? ''] ?? signal.holdArmId ?? signal.activeArm}`
        : signal.activeColor === 'red'
          ? 'All-Red'
          : signal.multiPhase?.activePhaseLabel &&
              (config.signalPhasePreset !== '4-phase-split' || config.customTopology)
            ? signal.multiPhase.activePhaseLabel
            : ARM_LABELS[signal.activeArm] ?? signal.activeArm;

  return (
    <header className="relative z-30 min-h-[52px] px-3 lg:px-4 py-1.5 bg-white border-b border-stone-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
      {/* Zone 1: Brand + Primary Navigation */}
      <div className="flex items-center gap-3 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <img
            src={resolveAssetUrl('/assets/ui/logo-adaptive-signal.svg')}
            alt="Adaptive Signal"
            className="w-6 h-6"
          />
          <h1 className="text-[13.5px] font-bold tracking-tight text-stone-900 whitespace-nowrap">
            Adaptive Signal
          </h1>
        </div>

        <nav
          role="tablist"
          aria-label="Navigasi tampilan"
          className="flex items-center bg-stone-100 p-0.5 rounded-lg border border-stone-200"
        >
          {(
            [
              { id: 'simulator', label: 'Simulasi', icon: MapPin },
              { id: 'draw', label: 'Draw', icon: PenTool },
              { id: 'settings', label: 'Setting', icon: Settings },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeView === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onViewChange(tab.id)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap transition-colors duration-100 ${
                  active
                    ? 'bg-stone-900 text-white'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                <Icon className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* Zone 2: Playback & Simulation Controls (Simulator view) */}
      {activeView === 'simulator' && (
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleRun}
            title={running ? 'Jeda simulasi (Space)' : 'Jalankan simulasi (Space)'}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-semibold border whitespace-nowrap transition-colors duration-100 ${
              running
                ? 'bg-stone-900 text-white border-stone-900 hover:bg-stone-800'
                : 'bg-teal-700 text-white border-teal-700 hover:bg-teal-800'
            }`}
          >
            {running ? (
              <Pause className="w-3.5 h-3.5" strokeWidth={1.75} />
            ) : (
              <Play className="w-3.5 h-3.5" strokeWidth={1.75} />
            )}
            <span>{running ? 'Pause' : 'Play'}</span>
          </button>

          <div
            role="group"
            aria-label="Kecepatan simulasi"
            className="flex items-center bg-stone-100 p-0.5 rounded-md border border-stone-200"
          >
            {[1, 2, 5].map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={speed === s}
                onClick={() => onSpeedChange(s)}
                className={`px-2 py-1 text-[11px] font-mono font-semibold rounded whitespace-nowrap transition-colors duration-100 ${
                  speed === s
                    ? 'bg-white text-stone-900 border border-stone-200'
                    : 'text-stone-600 hover:text-stone-900 border border-transparent'
                }`}
              >
                {s}x
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={onReset}
            title="Reset simulasi (R)"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium bg-white text-stone-700 border border-stone-200 hover:bg-stone-50 whitespace-nowrap transition-colors duration-100"
          >
            <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span className="hidden sm:inline">Reset</span>
          </button>
        </div>
      )}

      {/* Zone 3: Live Status, Active Phase, Export & Drawer Toggle */}
      {activeView === 'simulator' && (
        <div className="flex items-center gap-2 ml-auto xl:ml-0">
          <div
            title={
              liveMode === 'live'
                ? `LIVE di server VPS (${liveViewers} penonton)${
                    liveStartedAtMs
                      ? ` | Mulai ${new Date(liveStartedAtMs).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB`
                      : ''
                  }`
                : liveMode === 'reconnecting'
                  ? 'Menyambung ulang ke server LIVE VPS'
                  : 'Mode lokal browser'
            }
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-stone-200 bg-stone-50 text-[11px] font-mono font-medium tabular-nums text-stone-700 whitespace-nowrap"
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                liveMode === 'live'
                  ? 'bg-teal-600 animate-pulse'
                  : liveMode === 'reconnecting'
                    ? 'bg-amber-500 animate-pulse'
                    : 'bg-stone-400'
              }`}
            />
            <span className="font-semibold text-stone-900">
              {liveMode === 'live'
                ? `LIVE${liveViewers > 1 ? ` ${liveViewers}` : ''}`
                : liveMode === 'reconnecting'
                  ? 'SYNC'
                  : 'LOKAL'}
            </span>
            <span className="text-stone-300">|</span>
            <Clock className="w-3 h-3 text-stone-500" strokeWidth={1.75} />
            <span>{formatUptime(liveUptimeSec ?? simTime)}</span>
          </div>

          {environment && environment.weather !== 'clear' && (
            <span
              className="hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md border border-stone-200 bg-stone-50 text-[11px] font-medium text-stone-700 whitespace-nowrap"
              title={`${environment.weatherLabel} | Gesekan ${environment.friction.toFixed(2)}`}
            >
              <CloudRain className="w-3 h-3 text-stone-600" strokeWidth={1.75} />
              {environment.weather === 'heavy-rain' ? 'Lebat' : 'Gerimis'}
            </span>
          )}

          <div className="hidden sm:flex items-center gap-2 px-2.5 py-1 rounded-md border border-stone-200 bg-white text-[11px] font-medium text-stone-800 whitespace-nowrap">
            <span className={`w-2 h-2 rounded-full shrink-0 ${activeDotColor}`} />
            <span>{activePhaseDisplay}</span>
            {!isFlash && !isManualAllRed && !isHold && (
              <>
                <span className="font-mono tabular-nums font-semibold text-stone-900">
                  {displayRemaining.toFixed(1)}s
                </span>
                <span className="hidden xl:block w-10 h-1 bg-stone-100 rounded-full overflow-hidden">
                  <span
                    className={`block h-full transition-colors duration-100 ${PROGRESS_BAR[signal.activeColor]}`}
                    style={{ width: `${pct}%` }}
                  />
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={onDownloadReport}
            disabled={isExporting}
            title="Unduh laporan Excel (.xlsx)"
            className="hidden md:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium bg-white text-stone-700 border border-stone-200 hover:bg-stone-50 disabled:opacity-50 whitespace-nowrap transition-colors duration-100"
          >
            <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>{isExporting ? 'Ekspor...' : '.xlsx'}</span>
          </button>

          {onToggleControlDrawer && (
            <button
              type="button"
              aria-pressed={controlDrawerOpen}
              onClick={onToggleControlDrawer}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-semibold border whitespace-nowrap transition-colors duration-100 ${
                controlDrawerOpen
                  ? 'bg-teal-700 text-white border-teal-700'
                  : 'bg-white text-stone-800 border-stone-300 hover:bg-stone-50'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Kontrol</span>
            </button>
          )}
        </div>
      )}
    </header>
  );
};
