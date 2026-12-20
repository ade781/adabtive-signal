import React, { useId } from 'react';
import {
  Sliders,
  CarFront,
  TrafficCone,
  CloudSun,
} from 'lucide-react';
import { normalizeDriverProfileMix } from '../engine/driverIntelligence';
import { ScenarioPreset } from '../engine/presets';
import { SignalPhasePreset, TimeOfDayMode, WeatherCondition } from '../engine/topologyTypes';
import { ArmId, DriverArchetype, DriverProfileMix, SimConfig } from '../engine/types';

export type InspectorTabId = 'geometry' | 'traffic' | 'signal' | 'environment';
export type TabId = InspectorTabId;

export const ARCHETYPE_BAR_STYLE: Record<
  DriverArchetype,
  { bg: string; dot: string; text: string }
> = {
  defensive: { bg: 'bg-emerald-500', dot: 'bg-emerald-500', text: 'text-emerald-700' },
  commuter: { bg: 'bg-sky-500', dot: 'bg-sky-500', text: 'text-sky-700' },
  hurried: { bg: 'bg-rose-500', dot: 'bg-rose-500', text: 'text-rose-700' },
  courier: { bg: 'bg-amber-500', dot: 'bg-amber-500', text: 'text-amber-700' },
  transit: { bg: 'bg-indigo-500', dot: 'bg-indigo-500', text: 'text-indigo-700' },
  logistics: { bg: 'bg-slate-500', dot: 'bg-slate-500', text: 'text-slate-700' },
};

export function isSameDriverMix(a: DriverProfileMix, b: DriverProfileMix): boolean {
  const na = normalizeDriverProfileMix(a);
  const nb = normalizeDriverProfileMix(b);
  return (
    na.cautiousPct === nb.cautiousPct &&
    na.normalPct === nb.normalPct &&
    na.aggressivePct === nb.aggressivePct &&
    Math.abs((na.courierShare ?? 0.42) - (nb.courierShare ?? 0.42)) < 0.015
  );
}

export const DEFAULT_ARM_WEIGHTS: Record<ArmId, number> = {
  north: 1,
  east: 1,
  south: 1,
  west: 1,
};

export const ARM_ITEMS: { id: ArmId; label: string }[] = [
  { id: 'north', label: 'Utara' },
  { id: 'east', label: 'Timur' },
  { id: 'south', label: 'Selatan' },
  { id: 'west', label: 'Barat' },
];

export const TABS: { id: TabId; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'geometry', label: 'Jalan', icon: Sliders },
  { id: 'traffic', label: 'AI & Arus', icon: CarFront },
  { id: 'signal', label: 'Lampu', icon: TrafficCone },
  { id: 'environment', label: 'Cuaca/Jam', icon: CloudSun },
];

export const PHASE_PRESETS: { id: SignalPhasePreset; label: string; desc: string }[] = [
  { id: '4-phase-split', label: '4-Fase Split', desc: '1 lengan hijau bergantian' },
  { id: '2-phase-simultaneous', label: '2-Fase Simultan', desc: 'U+S & T+B bareng (belok kanan yield lurus)' },
  { id: '3-phase', label: '3-Fase', desc: '1 koridor simultan + 2 lengan terpisah' },
  { id: '4-phase-protected-right', label: '4-Fase + Panah', desc: 'Fase khusus panah belok kanan' },
];

export const TIME_MODES: { id: TimeOfDayMode; label: string; desc: string }[] = [
  { id: 'static', label: 'Konstan (100%)', desc: 'Laju kedatangan tetap sepanjang simulasi' },
  { id: 'morning-rush', label: 'Jam Sibuk Pagi', desc: '06:15 → 09:00 WIB (lonjakan tajam motor/komuter)' },
  { id: 'evening-rush', label: 'Jam Sibuk Sore', desc: '15:45 → 19:00 WIB (puncak lebar pulang kerja + balik arah)' },
  { id: 'full-day-24h', label: 'Siklus 24 Jam', desc: 'Fluktuasi penuh pagi-siang-sore-malam (truk naik malam)' },
];

export const WEATHER_OPTIONS: { id: WeatherCondition; label: string; sub: string }[] = [
  { id: 'clear', label: 'Cerah', sub: 'μ 1.00 · 55m' },
  { id: 'light-rain', label: 'Gerimis', sub: 'μ 0.78 · 36m' },
  { id: 'heavy-rain', label: 'Hujan Lebat', sub: 'μ 0.58 · 24m' },
];

export function isPresetActive(
  config: SimConfig,
  armWeights: Record<ArmId, number>,
  preset: ScenarioPreset
): boolean {
  if (preset.patch.customTopology) {
    return config.customTopology?.id === preset.patch.customTopology.id;
  }
  if (config.customTopology) return false;
  const { patch } = preset;
  if (patch.scenarioName) {
    if (config.scenarioName === patch.scenarioName) {
      return true;
    }
    const isBalancedDefault =
      preset.id === 'balanced' &&
      !config.scenarioName &&
      (!config.environmentId || config.environmentId === 'default');
    if (!isBalancedDefault) {
      return false;
    }
  }
  if (
    config.motorRate !== patch.motorRate ||
    config.carRate !== patch.carRate ||
    config.heavyRate !== patch.heavyRate
  ) {
    return false;
  }
  if (
    (patch.turnLeftPct !== undefined && config.turnLeftPct !== patch.turnLeftPct) ||
    (patch.turnStraightPct !== undefined && config.turnStraightPct !== patch.turnStraightPct) ||
    (patch.turnRightPct !== undefined && config.turnRightPct !== patch.turnRightPct)
  ) {
    return false;
  }
  const targetWeights = patch.armWeights ?? DEFAULT_ARM_WEIGHTS;
  return (['north', 'east', 'south', 'west'] as const).every(
    (arm) => Math.abs((armWeights[arm] ?? 1) - targetWeights[arm]) < 0.05
  );
}

export interface SliderFieldProps {
  label: string;
  value: number;
  unit: string;
  min: number;
  max: number;
  step: number;
  onChange: (val: number) => void;
  hint?: string;
  accent?: string;
}

export const SliderField: React.FC<SliderFieldProps> = ({
  label,
  value,
  unit,
  min,
  max,
  step,
  onChange,
  hint,
  accent,
}) => {
  const inputId = useId();
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <label htmlFor={inputId} className="text-xs font-medium text-slate-700 flex items-center gap-1.5">
          {accent && <span className={`w-2 h-2 rounded-full ${accent}`} />}
          {label}
        </label>
        <span className="text-xs font-mono tabular-nums font-semibold text-slate-900">
          {value} {unit}
        </span>
      </div>
      <input
        id={inputId}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="w-full h-1.5 bg-slate-200 rounded-lg appearance-none accent-slate-900 cursor-pointer"
      />
      {hint && <p className="mt-1 text-[11px] text-slate-400">{hint}</p>}
    </div>
  );
};

export interface ToggleFieldProps {
  label: string;
  description?: string;
  checked: boolean;
  onToggle: () => void;
}

export const ToggleField: React.FC<ToggleFieldProps> = ({ label, description, checked, onToggle }) => {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onToggle}
      className="w-full flex items-center justify-between gap-2.5 p-2 rounded-md border border-slate-200 bg-slate-50/70 hover:bg-slate-100/80 text-left transition-colors duration-100"
    >
      <div className="min-w-0">
        <div className="text-xs font-medium text-slate-800 leading-tight">{label}</div>
        {description && (
          <div className="text-[10px] text-slate-500 leading-tight mt-0.5">{description}</div>
        )}
      </div>
      <span
        className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors duration-100 ${checked ? 'bg-slate-900 border-slate-900' : 'bg-slate-200 border-slate-300'
          }`}
      >
        <span
          className={`inline-block h-3 w-3 rounded-full bg-white transform transition-transform duration-100 ${checked ? 'translate-x-3.5' : 'translate-x-0.5'
            }`}
        />
      </span>
    </button>
  );
};
