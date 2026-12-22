import React from 'react';
import {
  CarFront,
  Layers,
  MapPin,
  Settings,
  TrafficCone,
  X,
} from 'lucide-react';
import { DRIVER_MIX_PRESETS, MAP_OVERLAY_PRESETS } from '../engine/driverIntelligence';
import { SCENARIO_CHALLENGES } from '../engine/gameplayMetrics';
import { MAP_CONTEXTS } from '../engine/mapContextAI';
import { SCENARIO_PRESETS, ScenarioPreset } from '../engine/presets';
import { cloneTopology } from '../engine/samplingBlueprints';
import { DriverProfileMix, MapOverlayLayers, SimConfig } from '../engine/types';

interface QuickSidebarProps {
  config: SimConfig;
  onChange: (partial: Partial<SimConfig>) => void;
  overlayLayers: MapOverlayLayers;
  onChangeOverlayLayers: (layers: MapOverlayLayers) => void;
  onOpenSettings: () => void;
  onClose?: () => void;
  activeChallengeId?: string | null;
  onSelectChallenge?: (id: string | null) => void;
  directorEnabled?: boolean;
  onToggleDirector?: () => void;
}

const MIX_PRESET_KEYS = Object.keys(DRIVER_MIX_PRESETS) as Array<
  Exclude<NonNullable<DriverProfileMix['preset']>, 'custom'>
>;

const OVERLAY_ITEMS: ReadonlyArray<{ key: keyof MapOverlayLayers; label: string }> = [
  { key: 'identity', label: 'Identitas & Badge Tipe' },
  { key: 'tacticalCues', label: 'Keputusan Taktis AI' },
  { key: 'socialVectors', label: 'Vektor Interaksi Sosial' },
  { key: 'emotionBars', label: 'Bar Frustrasi & Stres' },
  { key: 'frictionHeatmap', label: 'Heatmap Gesekan Peta' },
];

function matchesOverlayPreset(a: MapOverlayLayers, b: MapOverlayLayers): boolean {
  return (
    a.identity === b.identity &&
    a.tacticalCues === b.tacticalCues &&
    a.socialVectors === b.socialVectors &&
    a.emotionBars === b.emotionBars &&
    a.frictionHeatmap === b.frictionHeatmap
  );
}

/**
 * Right slide-over Control Drawer (closed by default on load for maximum canvas space).
 * Uses solid surface + 1px hairline border (zero backdrop-blur).
 */
export const QuickSidebar: React.FC<QuickSidebarProps> = ({
  config,
  onChange,
  overlayLayers,
  onChangeOverlayLayers,
  onOpenSettings,
  onClose,
  activeChallengeId = null,
  onSelectChallenge,
  directorEnabled = false,
  onToggleDirector,
}) => {
  const activePresetId =
    SCENARIO_PRESETS.find((p) => {
      if (p.patch.customTopology) {
        return config.customTopology?.id === p.patch.customTopology.id;
      }
      if (config.customTopology) return false;
      if (p.patch.scenarioName && config.scenarioName === p.patch.scenarioName) return true;
      return (
        p.id === 'balanced' &&
        !config.scenarioName &&
        (!config.environmentId || config.environmentId === 'default')
      );
    })?.id ?? '';

  const applyPreset = (preset: ScenarioPreset) => {
    const patch = preset.patch;
    const isField = preset.category === 'field';
    const mapMix = isField ? MAP_CONTEXTS[preset.id]?.recommendedMix : undefined;
    onChange({
      ...patch,
      customTopology: patch.customTopology ? cloneTopology(patch.customTopology) : undefined,
      armGreenDurations: patch.armGreenDurations ? { ...patch.armGreenDurations } : undefined,
      armWeights: patch.armWeights ? { ...patch.armWeights } : undefined,
      armNames: patch.armNames ? { ...patch.armNames } : undefined,
      ...(mapMix ? { driverProfileMix: { ...mapMix } } : {}),
    });
  };

  const activeMixPreset = config.driverProfileMix?.preset ?? 'balanced';
  const disciplinePct = Math.round((config.driverDiscipline ?? 0.72) * 100);

  return (
    <aside
      aria-label="Drawer kontrol simulasi"
      className="h-full w-full sm:w-[316px] bg-white border-l border-stone-200 flex flex-col shadow-xl"
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-stone-200 flex items-center justify-between shrink-0">
        <span className="text-sm font-semibold text-stone-900">Kontrol Simulasi</span>
        <div className="flex items-center gap-1">
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Tutup drawer kontrol"
              className="rounded-md p-1 text-stone-500 hover:bg-stone-100 hover:text-stone-900 transition-colors duration-100"
            >
              <X className="w-4 h-4" strokeWidth={1.75} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Sections separated cleanly by hairlines (no nested cards) */}
      <div className="flex-1 overflow-y-auto divide-y divide-stone-200">
        {/* 1. Peta & Skenario */}
        <section className="p-4 space-y-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-800">
            <MapPin className="w-3.5 h-3.5 text-teal-700" strokeWidth={1.75} />
            <span>Peta & Skenario</span>
          </div>

          <div className="space-y-1">
            <label htmlFor="quick-preset-select" className="block text-[11px] font-medium text-stone-600">
              Lokasi Simpang
            </label>
            <select
              id="quick-preset-select"
              value={activePresetId}
              onChange={(e) => {
                const found = SCENARIO_PRESETS.find((p) => p.id === e.target.value);
                if (found) applyPreset(found);
              }}
              className="w-full px-2.5 py-1.5 text-xs font-medium text-stone-900 bg-stone-50 border border-stone-300 rounded-md focus:border-teal-700 transition-colors duration-100"
            >
              {!activePresetId && (
                <option value="" disabled>
                  {config.scenarioName || 'Konfigurasi Kustom'}
                </option>
              )}
              <optgroup label="Peta Lapangan Indonesia">
                {SCENARIO_PRESETS.filter((p) => p.category === 'field').map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Skenario Sintetis">
                {SCENARIO_PRESETS.filter((p) => p.category === 'synthetic').map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </optgroup>
            </select>
          </div>

          {onSelectChallenge && (
            <div className="space-y-1">
              <label htmlFor="quick-challenge-select" className="block text-[11px] font-medium text-stone-600">
                Mode Tantangan
              </label>
              <select
                id="quick-challenge-select"
                value={activeChallengeId ?? ''}
                onChange={(e) => onSelectChallenge(e.target.value || null)}
                className="w-full px-2.5 py-1.5 text-xs font-medium text-stone-900 bg-stone-50 border border-stone-300 rounded-md focus:border-teal-700 transition-colors duration-100"
              >
                <option value="">Sandbox Bebas</option>
                {SCENARIO_CHALLENGES.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {ch.label} ({ch.durationSec}s)
                  </option>
                ))}
              </select>
            </div>
          )}

          {onToggleDirector && (
            <label className="flex items-center justify-between text-xs text-stone-700 cursor-pointer pt-0.5">
              <span>Event Dinamis Otomatis</span>
              <input
                type="checkbox"
                checked={directorEnabled}
                onChange={onToggleDirector}
                className="w-4 h-4 accent-teal-700 rounded cursor-pointer transition-colors duration-100"
              />
            </label>
          )}
        </section>

        {/* 2. Sinyal Lampu */}
        <section className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-stone-800">
              <TrafficCone className="w-3.5 h-3.5 text-teal-700" strokeWidth={1.75} />
              <span>Sinyal Lampu</span>
            </span>
            <span className="text-[11px] font-mono tabular-nums font-medium text-stone-600">
              Hijau {config.greenDuration}s
            </span>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              aria-pressed={!config.adaptiveSignal}
              onClick={() => onChange({ adaptiveSignal: false })}
              className={`py-1.5 px-2 rounded-md text-xs font-medium border transition-colors duration-100 ${
                !config.adaptiveSignal
                  ? 'bg-stone-900 text-white border-stone-900'
                  : 'bg-stone-50 text-stone-700 border-stone-200 hover:bg-stone-100'
              }`}
            >
              Fixed-Time
            </button>
            <button
              type="button"
              aria-pressed={config.adaptiveSignal}
              onClick={() => onChange({ adaptiveSignal: true })}
              className={`py-1.5 px-2 rounded-md text-xs font-medium border transition-colors duration-100 ${
                config.adaptiveSignal
                  ? 'bg-teal-700 text-white border-teal-700'
                  : 'bg-stone-50 text-stone-700 border-stone-200 hover:bg-stone-100'
              }`}
            >
              Adaptif AI
            </button>
          </div>

          <input
            type="range"
            aria-label="Durasi Lampu Hijau"
            min={5}
            max={90}
            step={1}
            value={config.greenDuration}
            onChange={(e) => onChange({ greenDuration: parseInt(e.target.value, 10) })}
            className="w-full cursor-pointer transition-colors duration-100"
          />

          <label className="flex items-center justify-between text-xs text-stone-700 cursor-pointer">
            <span>Belok Kiri Langsung (LTOR)</span>
            <input
              type="checkbox"
              checked={config.leftTurnOnRed}
              onChange={(e) => onChange({ leftTurnOnRed: e.target.checked })}
              className="w-4 h-4 accent-teal-700 rounded cursor-pointer transition-colors duration-100"
            />
          </label>
        </section>

        {/* 3. Arus & Pengendara */}
        <section className="p-4 space-y-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-800">
            <CarFront className="w-3.5 h-3.5 text-teal-700" strokeWidth={1.75} />
            <span>Arus & Pengendara</span>
          </div>

          <div className="space-y-2.5">
            <div>
              <div className="flex justify-between text-xs mb-1">
                <span className="text-stone-600">Motor</span>
                <span className="font-mono tabular-nums font-semibold text-stone-900">
                  {config.motorRate}/mnt
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={150}
                step={2}
                value={config.motorRate}
                onChange={(e) => onChange({ motorRate: parseInt(e.target.value, 10) })}
                className="w-full cursor-pointer transition-colors duration-100"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <span className="text-stone-600">Mobil</span>
                <span className="font-mono tabular-nums font-semibold text-stone-900">
                  {config.carRate}/mnt
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={config.carRate}
                onChange={(e) => onChange({ carRate: parseInt(e.target.value, 10) })}
                className="w-full cursor-pointer transition-colors duration-100"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <span className="text-stone-600">Truk & Bus</span>
                <span className="font-mono tabular-nums font-semibold text-stone-900">
                  {config.heavyRate}/mnt
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={50}
                step={1}
                value={config.heavyRate}
                onChange={(e) => onChange({ heavyRate: parseInt(e.target.value, 10) })}
                className="w-full cursor-pointer transition-colors duration-100"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <span className="text-stone-600">Kedisiplinan</span>
                <span className="font-mono tabular-nums font-semibold text-stone-900">
                  {disciplinePct}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                step={2}
                value={disciplinePct}
                onChange={(e) =>
                  onChange({ driverDiscipline: +(parseInt(e.target.value, 10) / 100).toFixed(2) })
                }
                className="w-full cursor-pointer transition-colors duration-100"
              />
            </div>
          </div>

          <div className="space-y-1 pt-0.5">
            <label htmlFor="quick-driver-mix" className="block text-[11px] font-medium text-stone-600">
              Profil Pengendara
            </label>
            <select
              id="quick-driver-mix"
              value={activeMixPreset}
              onChange={(e) => {
                const key = e.target.value as Exclude<
                  NonNullable<DriverProfileMix['preset']>,
                  'custom'
                >;
                const preset = DRIVER_MIX_PRESETS[key];
                if (preset) onChange({ driverProfileMix: { ...preset.mix } });
              }}
              className="w-full px-2.5 py-1.5 text-xs font-medium text-stone-900 bg-stone-50 border border-stone-300 rounded-md focus:border-teal-700 transition-colors duration-100"
            >
              {MIX_PRESET_KEYS.map((key) => (
                <option key={key} value={key}>
                  {DRIVER_MIX_PRESETS[key].label}
                </option>
              ))}
              {activeMixPreset === 'custom' && <option value="custom">Kustom</option>}
            </select>
          </div>
        </section>

        {/* 4. Layer Visual Peta */}
        <section className="p-4 space-y-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-stone-800">
            <Layers className="w-3.5 h-3.5 text-teal-700" strokeWidth={1.75} />
            <span>Layer Visual Peta</span>
          </div>

          <div className="grid grid-cols-3 gap-1">
            {(
              [
                { id: 'compact', label: 'Ringkas' },
                { id: 'full', label: 'Penuh' },
                { id: 'off', label: 'Mati' },
              ] as const
            ).map((item) => {
              const active = matchesOverlayPreset(overlayLayers, MAP_OVERLAY_PRESETS[item.id]);
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChangeOverlayLayers({ ...MAP_OVERLAY_PRESETS[item.id] })}
                  className={`py-1 px-2 rounded-md text-[11px] font-medium border transition-colors duration-100 ${
                    active
                      ? 'bg-stone-900 text-white border-stone-900'
                      : 'bg-stone-50 text-stone-700 border-stone-200 hover:bg-stone-100'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          <div className="space-y-1.5 pt-1">
            {OVERLAY_ITEMS.map((item) => (
              <label
                key={item.key}
                className="flex items-center justify-between text-xs text-stone-700 cursor-pointer"
              >
                <span>{item.label}</span>
                <input
                  type="checkbox"
                  checked={overlayLayers[item.key]}
                  onChange={(e) =>
                    onChangeOverlayLayers({
                      ...overlayLayers,
                      [item.key]: e.target.checked,
                    })
                  }
                  className="w-3.5 h-3.5 accent-teal-700 rounded cursor-pointer transition-colors duration-100"
                />
              </label>
            ))}
          </div>
        </section>
      </div>

      {/* Footer CTA to full Settings Console */}
      <div className="p-3 border-t border-stone-200 bg-stone-50 shrink-0">
        <button
          type="button"
          onClick={onOpenSettings}
          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md text-xs font-semibold bg-white text-stone-900 border border-stone-300 hover:bg-stone-100 transition-colors duration-100"
        >
          <Settings className="w-3.5 h-3.5 text-teal-700" strokeWidth={1.75} />
          <span>Buka Pengaturan Lengkap</span>
        </button>
      </div>
    </aside>
  );
};
