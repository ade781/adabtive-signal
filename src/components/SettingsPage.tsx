import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  BarChart3,
  CarFront,
  CloudSun,
  Download,
  Grid,
  Layers,
  RotateCcw,
  Search,
  Sliders,
  TrafficCone,
  ZoomIn,
} from 'lucide-react';
import {
  ARCHETYPE_ORDER,
  ARCHETYPE_TRAITS,
  MAP_OVERLAY_PRESETS,
} from '../engine/driverIntelligence';
import {
  DriverArchetype,
  MapOverlayLayers,
  SimConfig,
  SimStats,
} from '../engine/types';
import { InspectorTabId, ParameterInspector } from './ParameterInspector';

type SettingsSectionId =
  | 'display'
  | 'geometry'
  | 'traffic'
  | 'signal'
  | 'environment'
  | 'analytics';

interface SettingsPageProps {
  config: SimConfig;
  onChangeConfig: (partial: Partial<SimConfig>) => void;
  onResetDefaults: () => void;
  onOpenInDraw: () => void;
  onBackToSimulator: () => void;
  onDownloadReport: () => void;
  isExporting?: boolean;
  stats: SimStats;
  zoom: number;
  onZoomChange: (nextZoom: number) => void;
  onZoomReset: () => void;
  showGrid: boolean;
  onToggleGrid: () => void;
  overlayLayers: MapOverlayLayers;
  onChangeOverlayLayers: (layers: MapOverlayLayers) => void;
  focusedArchetype: DriverArchetype | null;
  onSelectArchetype: (arch: DriverArchetype | null) => void;
  liveMode?: 'live' | 'reconnecting' | 'local';
}

const SECTIONS: ReadonlyArray<{
  id: SettingsSectionId;
  label: string;
  desc: string;
  keywords: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number | string }>;
}> = [
  {
    id: 'display',
    label: 'Tampilan & Layer',
    desc: 'Layer visual peta, modul fisika, grid, zoom, dan spotlight tipe pengendara.',
    keywords: 'layer grid zoom heatmap spotlight radar fisika galian parkir darurat insiden trailer',
    icon: Layers,
  },
  {
    id: 'geometry',
    label: 'Geometri Simpang',
    desc: 'Jumlah lajur, lebar jalan, median, marka RHK, dan nama jalan tiap lengan.',
    keywords: 'peta jalan lajur lebar median rhk yellow box nama',
    icon: Sliders,
  },
  {
    id: 'traffic',
    label: 'Arus & AI Pengendara',
    desc: 'Volume kendaraan, distribusi 6 tipe pengendara, disiplin, dan menyalip.',
    keywords: 'arus volume motor mobil truk bus disiplin v2v overtaking salip profil',
    icon: CarFront,
  },
  {
    id: 'signal',
    label: 'Sinyal Lampu',
    desc: 'Mode adaptif vs fixed-time, susunan fase, durasi hijau, kuning, dan LTOR.',
    keywords: 'lampu sinyal adaptif fixed fase hijau kuning merah ltor',
    icon: TrafficCone,
  },
  {
    id: 'environment',
    label: 'Cuaca & Jam Sibuk',
    desc: 'Kurva permintaan 24 jam dan dampak hujan pada gesekan ban serta jarak pandang.',
    keywords: 'cuaca hujan gerimis cerah jam sibuk pagi sore malam',
    icon: CloudSun,
  },
  {
    id: 'analytics',
    label: 'Analitik & Laporan',
    desc: 'Statistik performa 6 tipe pengendara dan ringkasan manuver lalu lintas.',
    keywords: 'analitik statistik laporan excel xlsx tabel frustrasi tunggu salip',
    icon: BarChart3,
  },
];

const OVERLAY_LAYER_ITEMS: ReadonlyArray<{
  key: keyof MapOverlayLayers;
  label: string;
  desc: string;
}> = [
  {
    key: 'identity',
    label: 'Identitas & Badge Tipe',
    desc: 'Aksen kolong sasis dan lencana arketipe adaptif zoom.',
  },
  {
    key: 'tacticalCues',
    label: 'Keputusan Taktis AI',
    desc: 'Busur salip, chevron yield, tahan Yellow Box, peek, dan radar V2V.',
  },
  {
    key: 'socialVectors',
    label: 'Vektor Interaksi Sosial',
    desc: 'Tekanan buntutan, handshake pindah lajur, dan flanking cushion.',
  },
  {
    key: 'emotionBars',
    label: 'Bar Frustrasi & Stres',
    desc: 'Indikator frustrasi (>50%) dan pemulihan pasca-insiden.',
  },
  {
    key: 'frictionHeatmap',
    label: 'Heatmap Gesekan Peta',
    desc: 'Peta panas titik rem mendadak, konflik yield, dan pelanggaran marka.',
  },
];

const ARCHETYPE_DOT_COLOR: Record<DriverArchetype, string> = {
  defensive: 'bg-teal-600',
  commuter: 'bg-sky-600',
  hurried: 'bg-rose-600',
  courier: 'bg-amber-500',
  transit: 'bg-stone-700',
  logistics: 'bg-stone-400',
};

function matchesOverlayPreset(a: MapOverlayLayers, b: MapOverlayLayers): boolean {
  return (
    a.identity === b.identity &&
    a.tacticalCues === b.tacticalCues &&
    a.socialVectors === b.socialVectors &&
    a.emotionBars === b.emotionBars &&
    a.frictionHeatmap === b.frictionHeatmap
  );
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  config,
  onChangeConfig,
  onResetDefaults,
  onOpenInDraw,
  onBackToSimulator,
  onDownloadReport,
  isExporting = false,
  stats,
  zoom,
  onZoomChange,
  onZoomReset,
  showGrid,
  onToggleGrid,
  overlayLayers,
  onChangeOverlayLayers,
  focusedArchetype,
  onSelectArchetype,
  liveMode = 'local',
}) => {
  const [activeSection, setActiveSection] = useState<SettingsSectionId>('display');
  const [query, setQuery] = useState('');

  const filteredSections = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SECTIONS;
    return SECTIONS.filter(
      (s) =>
        s.label.toLowerCase().includes(q) ||
        s.desc.toLowerCase().includes(q) ||
        s.keywords.includes(q)
    );
  }, [query]);

  const currentMeta = SECTIONS.find((s) => s.id === activeSection) ?? SECTIONS[0];
  const inspectorTab: InspectorTabId | null =
    activeSection === 'geometry' ||
    activeSection === 'traffic' ||
    activeSection === 'signal' ||
    activeSection === 'environment'
      ? activeSection
      : null;

  return (
    <main className="flex-1 min-h-0 flex flex-col bg-[#F5F5F4] overflow-hidden">
      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        {/* Left Navigation Rail (2-Column Console) */}
        <aside className="w-full md:w-[252px] shrink-0 bg-white border-b md:border-b-0 md:border-r border-stone-200 flex flex-col">
          <div className="p-3 border-b border-stone-200">
            <label htmlFor="settings-search" className="sr-only">
              Cari bagian pengaturan
            </label>
            <div className="relative">
              <Search
                className="w-3.5 h-3.5 text-stone-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                strokeWidth={1.75}
              />
              <input
                id="settings-search"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Cari pengaturan..."
                className="w-full pl-8 pr-2.5 py-1.5 text-xs text-stone-900 placeholder:text-stone-400 bg-stone-50 border border-stone-200 rounded-md focus:border-teal-700 focus:bg-white transition-colors duration-100"
              />
            </div>
          </div>

          <nav
            aria-label="Kategori pengaturan"
            className="flex md:flex-col gap-0.5 p-2 overflow-x-auto md:overflow-y-auto flex-1"
          >
            {filteredSections.length === 0 ? (
              <div className="px-2.5 py-4 text-xs text-stone-500">
                Tidak ada bagian yang cocok dengan &ldquo;{query}&rdquo;.
              </div>
            ) : (
              filteredSections.map((sec) => {
                const Icon = sec.icon;
                const active = activeSection === sec.id;
                return (
                  <button
                    key={sec.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setActiveSection(sec.id)}
                    className={`flex items-center gap-2.5 px-2.5 py-2 rounded-md text-left whitespace-nowrap shrink-0 md:shrink transition-colors duration-100 border-l-2 ${
                      active
                        ? 'bg-teal-50/70 text-teal-900 border-teal-700 font-semibold'
                        : 'text-stone-700 border-transparent hover:bg-stone-50 hover:text-stone-900 font-medium'
                    }`}
                  >
                    <Icon
                      className={`w-4 h-4 shrink-0 ${active ? 'text-teal-700' : 'text-stone-400'}`}
                      strokeWidth={1.75}
                    />
                    <span className="text-xs">{sec.label}</span>
                  </button>
                );
              })
            )}
          </nav>

          {/* Compact Live Connection Footer inside Rail */}
          <div className="hidden md:flex items-center justify-between px-3.5 py-2.5 border-t border-stone-200 bg-stone-50 text-[11px] text-stone-600">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <span
                className={`w-2 h-2 rounded-full ${
                  liveMode === 'live'
                    ? 'bg-teal-600'
                    : liveMode === 'reconnecting'
                      ? 'bg-amber-500'
                      : 'bg-stone-400'
                }`}
              />
              {liveMode === 'live'
                ? 'Tersinkronisasi LIVE'
                : liveMode === 'reconnecting'
                  ? 'Menyambung ulang'
                  : 'Mode Lokal'}
            </span>
            <span className="font-mono tabular-nums text-stone-500">
              {stats.totalExitedAllTime} keluar
            </span>
          </div>
        </aside>

        {/* Right Content Area (Spacious, Hairline Dividers, Zero Nested Cards) */}
        <div className="flex-1 min-w-0 overflow-y-auto bg-white md:bg-[#FAFAF9]">
          <div className="max-w-3xl mx-auto px-5 py-6 md:px-8 md:py-8 space-y-6">
            {/* Section Header */}
            <div className="border-b border-stone-200 pb-4">
              <h2 className="text-xl font-bold tracking-tight text-stone-900">
                {currentMeta.label}
              </h2>
              <p className="text-sm text-stone-600 mt-1">{currentMeta.desc}</p>
            </div>

            {activeSection === 'display' && (
              <div className="divide-y divide-stone-200">
                {/* Layer AI Peta */}
                <section className="pb-6 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-stone-900">Layer Overlay Peta</h3>
                      <p className="text-xs text-stone-500 mt-0.5">
                        Atur informasi visual AI yang ditampilkan di atas kanvas simpang.
                      </p>
                    </div>
                    <div className="flex items-center bg-stone-100 p-0.5 rounded-md border border-stone-200">
                      {(
                        [
                          { id: 'compact', label: 'Ringkas' },
                          { id: 'full', label: 'Penuh' },
                          { id: 'off', label: 'Mati' },
                        ] as const
                      ).map((p) => {
                        const active = matchesOverlayPreset(
                          overlayLayers,
                          MAP_OVERLAY_PRESETS[p.id]
                        );
                        return (
                          <button
                            key={p.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => onChangeOverlayLayers({ ...MAP_OVERLAY_PRESETS[p.id] })}
                            className={`px-2.5 py-1 rounded text-xs font-medium transition-colors duration-100 ${
                              active
                                ? 'bg-stone-900 text-white'
                                : 'text-stone-600 hover:text-stone-900'
                            }`}
                          >
                            {p.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="divide-y divide-stone-100">
                    {OVERLAY_LAYER_ITEMS.map((item) => (
                      <label
                        key={item.key}
                        className="flex items-center justify-between gap-4 py-2.5 cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-stone-900">{item.label}</div>
                          <div className="text-[11px] text-stone-500 mt-0.5">{item.desc}</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={overlayLayers[item.key]}
                          onChange={(e) =>
                            onChangeOverlayLayers({
                              ...overlayLayers,
                              [item.key]: e.target.checked,
                            })
                          }
                          className="w-4 h-4 accent-teal-700 rounded shrink-0 cursor-pointer transition-colors duration-100"
                        />
                      </label>
                    ))}
                  </div>
                </section>

                {/* Grid, Zoom & Modul Fisika */}
                <section className="py-6 space-y-4">
                  <h3 className="text-sm font-semibold text-stone-900">
                    Kanvas & Modul Fisika
                  </h3>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="inline-flex items-center gap-1.5 font-medium text-stone-800">
                          <ZoomIn className="w-3.5 h-3.5 text-stone-500" strokeWidth={1.75} />
                          Zoom Kanvas
                        </span>
                        <span className="font-mono tabular-nums font-semibold text-stone-900">
                          {Math.round(zoom * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={50}
                        max={260}
                        step={5}
                        value={Math.round(zoom * 100)}
                        onChange={(e) => onZoomChange(parseInt(e.target.value, 10) / 100)}
                        className="w-full cursor-pointer transition-colors duration-100"
                      />
                      <button
                        type="button"
                        onClick={onZoomReset}
                        className="text-[11px] font-medium text-teal-700 hover:underline transition-colors duration-100"
                      >
                        Reset zoom ke 100%
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-4 py-1">
                      <div>
                        <div className="inline-flex items-center gap-1.5 text-xs font-medium text-stone-900">
                          <Grid className="w-3.5 h-3.5 text-stone-500" strokeWidth={1.75} />
                          Grid Referensi
                        </div>
                        <div className="text-[11px] text-stone-500 mt-0.5">
                          Tampilkan garis skala meter pada kanvas peta.
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={showGrid}
                        onChange={onToggleGrid}
                        className="w-4 h-4 accent-teal-700 rounded shrink-0 cursor-pointer transition-colors duration-100"
                      />
                    </div>
                  </div>

                  <div className="divide-y divide-stone-100 pt-2">
                    {(
                      [
                        {
                          key: 'sideFrictionEnabled',
                          label: 'Hambatan Samping (Parkir Bahu / Galian)',
                          desc: 'Kendaraan parkir bahu dan galian jalan buatan operator.',
                        },
                        {
                          key: 'microHazardsEnabled',
                          label: 'Gangguan Permukaan Jalan',
                          desc: 'Lubang, genangan air, dan polisi tidur lokal di lengan jalan.',
                        },
                        {
                          key: 'emergencyEnabled',
                          label: 'Kendaraan Darurat & Preemption',
                          desc: 'Prioritas hijau otomatis untuk ambulans dan pemadam.',
                        },
                        {
                          key: 'incidentsEnabled',
                          label: 'Near-Miss TTC & Insiden Jalan',
                          desc: 'Deteksi nyaris tabrak dan gangguan tabrakan ringan.',
                        },
                        {
                          key: 'articulationEnabled',
                          label: 'Artikulasi Trailer Kendaraan Berat',
                          desc: 'Simulasi gandengan belakang untuk truk panjang.',
                        },
                      ] as const
                    ).map((opt) => (
                      <label
                        key={opt.key}
                        className="flex items-center justify-between gap-4 py-2.5 cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-stone-900">{opt.label}</div>
                          <div className="text-[11px] text-stone-500 mt-0.5">{opt.desc}</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={config[opt.key] !== false}
                          onChange={(e) => onChangeConfig({ [opt.key]: e.target.checked })}
                          className="w-4 h-4 accent-teal-700 rounded shrink-0 cursor-pointer transition-colors duration-100"
                        />
                      </label>
                    ))}
                  </div>
                </section>

                {/* Spotlight Tipe Pengendara */}
                <section className="pt-6 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-stone-900">
                        Spotlight Tipe Pengendara
                      </h3>
                      <p className="text-xs text-stone-500 mt-0.5">
                        Pilih satu tipe untuk menonjolkan pergerakannya di peta.
                      </p>
                    </div>
                    {focusedArchetype && (
                      <button
                        type="button"
                        onClick={() => onSelectArchetype(null)}
                        className="text-xs font-medium text-teal-700 hover:underline transition-colors duration-100"
                      >
                        Tampilkan Semua
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {ARCHETYPE_ORDER.map((arch) => {
                      const meta = ARCHETYPE_TRAITS[arch];
                      const active = focusedArchetype === arch;
                      return (
                        <button
                          key={arch}
                          type="button"
                          aria-pressed={active}
                          onClick={() => onSelectArchetype(active ? null : arch)}
                          className={`flex items-center gap-2 px-3 py-2 rounded-md border text-left transition-colors duration-100 ${
                            active
                              ? 'bg-stone-900 text-white border-stone-900'
                              : 'bg-white text-stone-800 border-stone-200 hover:bg-stone-50'
                          }`}
                        >
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${ARCHETYPE_DOT_COLOR[arch]}`}
                          />
                          <div className="min-w-0">
                            <div className="text-xs font-mono font-semibold leading-none">
                              {meta.shortBadge}
                            </div>
                            <div
                              className={`text-[10.5px] truncate mt-0.5 ${
                                active ? 'text-stone-300' : 'text-stone-500'
                              }`}
                            >
                              {meta.label}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>
              </div>
            )}

            {inspectorTab && (
              <ParameterInspector
                variant="settings"
                forcedTab={inspectorTab}
                config={config}
                onChange={onChangeConfig}
                onResetDefaults={onResetDefaults}
                onOpenInDraw={onOpenInDraw}
                driverStats={stats.driverStats}
              />
            )}

            {activeSection === 'analytics' && (
              <div className="space-y-6">
                {/* Summary Counters (No Rainbow Pills) */}
                <div className="grid grid-cols-3 sm:grid-cols-6 gap-3 border-b border-stone-200 pb-5 font-mono tabular-nums">
                  {[
                    { label: 'Salip', value: stats.carOvertakeCount ?? 0 },
                    { label: 'Lawan', value: stats.oncomingOvertakeCount ?? 0 },
                    { label: 'Yield', value: stats.yieldConflictCount ?? 0 },
                    { label: 'Yellow Box', value: stats.yellowBoxHoldCount ?? 0 },
                    { label: 'Marka', value: stats.markingCrossCount ?? 0 },
                    { label: 'Mundur', value: stats.reverseRecoveryCount ?? 0 },
                  ].map((m) => (
                    <div key={m.label}>
                      <div className="font-sans text-[11px] text-stone-500">{m.label}</div>
                      <div className="text-lg font-bold text-stone-900 mt-0.5">{m.value}</div>
                    </div>
                  ))}
                </div>

                {stats.driverStats ? (
                  <div className="overflow-x-auto bg-white border border-stone-200 rounded-lg">
                    <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                      <thead>
                        <tr className="bg-stone-50 border-b border-stone-200 font-sans text-[11px] font-semibold text-stone-600">
                          <th className="py-2.5 px-3">Arketipe</th>
                          <th className="py-2.5 px-2 text-right">Aktif</th>
                          <th className="py-2.5 px-2 text-right">Keluar</th>
                          <th className="py-2.5 px-2 text-right">Tunggu</th>
                          <th className="py-2.5 px-2 text-right">Kecepatan</th>
                          <th className="py-2.5 px-2 text-right">Salip</th>
                          <th className="py-2.5 px-2 text-right">Rem Keras</th>
                          <th className="py-2.5 px-3 text-right">Frustrasi</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-stone-100">
                        {ARCHETYPE_ORDER.map((arch) => {
                          const st = stats.driverStats?.[arch];
                          if (!st) return null;
                          const meta = ARCHETYPE_TRAITS[arch];
                          const isFocused = focusedArchetype === arch;
                          const avgSpeedKmh = ((st.avgSpeed ?? 0) * 3.6).toFixed(0);
                          const avgFrustPct = Math.round((st.avgFrustration ?? 0) * 100);
                          return (
                            <tr
                              key={arch}
                              onClick={() => onSelectArchetype(isFocused ? null : arch)}
                              className={`cursor-pointer transition-colors duration-100 ${
                                isFocused ? 'bg-teal-50/70' : 'hover:bg-stone-50'
                              }`}
                            >
                              <td className="py-2.5 px-3 font-sans">
                                <span className="inline-flex items-center gap-2">
                                  <span
                                    className={`w-2 h-2 rounded-full shrink-0 ${ARCHETYPE_DOT_COLOR[arch]}`}
                                  />
                                  <span className="font-mono font-semibold text-stone-900">
                                    {meta.shortBadge}
                                  </span>
                                  <span className="text-stone-600">{meta.label}</span>
                                </span>
                              </td>
                              <td className="py-2.5 px-2 text-right text-stone-700">{st.activeCount}</td>
                              <td className="py-2.5 px-2 text-right font-semibold text-stone-900">
                                {st.exited}
                              </td>
                              <td className="py-2.5 px-2 text-right text-stone-700">
                                {st.avgWait.toFixed(1)}s
                              </td>
                              <td className="py-2.5 px-2 text-right text-stone-700">
                                {avgSpeedKmh} km/j
                              </td>
                              <td className="py-2.5 px-2 text-right text-stone-700">{st.overtakes}</td>
                              <td className="py-2.5 px-2 text-right text-stone-700">
                                {st.hardBrakes ?? 0}
                              </td>
                              <td className="py-2.5 px-3 text-right">
                                <span
                                  className={
                                    avgFrustPct >= 55
                                      ? 'text-rose-700 font-semibold'
                                      : avgFrustPct >= 30
                                        ? 'text-amber-700'
                                        : 'text-stone-700'
                                  }
                                >
                                  {avgFrustPct}%
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="py-10 text-center text-xs text-stone-500 border border-dashed border-stone-300 rounded-lg">
                    Belum ada data statistik per arketipe. Jalankan simulasi terlebih dahulu.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Sticky Bottom Action Bar */}
      <footer className="shrink-0 bg-white border-t border-stone-200 px-4 md:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={onResetDefaults}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-stone-600 hover:bg-stone-100 hover:text-stone-900 transition-colors duration-100"
        >
          <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.75} />
          <span>Reset Default</span>
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onDownloadReport}
            disabled={isExporting}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-white text-stone-700 border border-stone-300 hover:bg-stone-50 disabled:opacity-50 transition-colors duration-100"
          >
            <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>{isExporting ? 'Mengekspor...' : 'Report .xlsx'}</span>
          </button>

          <button
            type="button"
            onClick={onBackToSimulator}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-semibold bg-teal-700 text-white hover:bg-teal-800 transition-colors duration-100"
          >
            <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>Kembali ke Simulasi</span>
          </button>
        </div>
      </footer>
    </main>
  );
};
