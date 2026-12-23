import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IntersectionCanvas } from './canvas/IntersectionCanvas';
import { VfxSystem } from './canvas/vfxSystem';
import { GameplayBar, MapInteractionTool } from './components/GameplayBar';
import { LabModal } from './components/LabModal';
import { LogReportModal } from './components/LogReportModal';
import { ResetConfirmModal } from './components/ResetConfirmModal';
import { QuickSidebar } from './components/QuickSidebar';
import { SettingsPage } from './components/SettingsPage';
import { TelemetryStrip } from './components/TelemetryStrip';
import { formatUptime, TopBar } from './components/TopBar';
import { DrawWorkspace } from './draw/DrawWorkspace';
import { getArmGreenDuration } from './engine/constants';
import { MAP_OVERLAY_PRESETS } from './engine/driverIntelligence';
import { FlightRecorder } from './engine/flightRecorder';
import { SCENARIO_CHALLENGES } from './engine/gameplayMetrics';
import {
  fetchLiveVehicleDetail,
  LiveConnectionState,
  resolveLiveApiUrl,
  sendLiveAction,
} from './engine/liveClient';
import {
  applyColdPacket,
  applyHotPacket,
  createLiveDecoderState,
  LiveColdPacket,
  LiveDecoderState,
  LiveHotPacket,
} from './engine/liveCodec';
import { MAP_CONTEXTS } from './engine/mapContextAI';
import { cloneTopology, GIWANGAN_TOPOLOGY } from './engine/samplingBlueprints';
import { SimEvent } from './engine/simEvents';
import { DEFAULT_CONFIG, TrafficSimulation } from './engine/simulation';
import { simConfigToTopology } from './engine/topologyBuilder';
import { IntersectionTopology } from './engine/topologyTypes';
import {
  DriverArchetype,
  ManualInputState,
  MapOverlayLayers,
  SignalControlMode,
  SimConfig,
  SimSnapshot,
} from './engine/types';
import { soundEngine } from './utils/soundEngine';

export type AppView = 'simulator' | 'draw' | 'settings';

const UI_THROTTLE_MS = 80;

const MemoTopBar = React.memo(TopBar);
const MemoTelemetryStrip = React.memo(TelemetryStrip);

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error.message || 'Terjadi kesalahan runtime pada aplikasi.' };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('Adaptive Signal ErrorBoundary:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen w-full flex items-center justify-center bg-slate-50 p-6 text-slate-900">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-lg p-5 space-y-3 shadow-sm">
            <div className="text-sm font-semibold text-rose-700">Terjadi Kesalahan Tampilan</div>
            <p className="text-xs text-slate-600 font-mono break-words">{this.state.message}</p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="px-3 py-1.5 rounded-md text-xs font-medium bg-slate-900 text-white hover:bg-slate-800 transition-colors duration-100"
            >
              Muat Ulang Tampilan
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

interface ExportStatus {
  type: 'success' | 'warning' | 'error';
  message: string;
}

function AppContent() {
  const [activeView, setActiveView] = useState<AppView>('simulator');
  const [drawSeedTopology, setDrawSeedTopology] = useState<IntersectionTopology>(() =>
    cloneTopology(GIWANGAN_TOPOLOGY)
  );
  const [drawSessionKey, setDrawSessionKey] = useState(1);

  const [sim] = useState(() => new TrafficSimulation());
  const snapshotRef = useRef<SimSnapshot>(sim.getSnapshot());
  const [uiSnapshot, setUiSnapshot] = useState<SimSnapshot>(() => snapshotRef.current);
  const [inspectorConfig, setInspectorConfig] = useState<SimConfig>(() => snapshotRef.current.config);
  const [drawTick, setDrawTick] = useState(0);
  const lastUiSyncRef = useRef<number>(0);

  const [running, setRunning] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [showGrid, setShowGrid] = useState(true);
  const [overlayLayers, setOverlayLayers] = useState<MapOverlayLayers>(() => ({
    ...MAP_OVERLAY_PRESETS.compact,
  }));
  const [focusedArchetype, setFocusedArchetype] = useState<DriverArchetype | null>(null);
  const [selectedVehicleId, setSelectedVehicleId] = useState<number | null>(null);
  const [followVehicleId, setFollowVehicleId] = useState<number | null>(null);
  const [playerVehicleId, setPlayerVehicleId] = useState<number | null>(null);
  const [interactionTool, setInteractionTool] = useState<MapInteractionTool>('select');
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [isMuted, setIsMuted] = useState(() => soundEngine.isMuted());
  const [activeChallengeId, setActiveChallengeId] = useState<string | null>(null);
  const [labModal, setLabModal] = useState<{ open: boolean; tab: 'ab' | 'calibration' }>({
    open: false,
    tab: 'ab',
  });
  const [logModalTargetId, setLogModalTargetId] = useState<number | null | undefined>(undefined);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [controlDrawerOpen, setControlDrawerOpen] = useState(false);
  const [liveMode, setLiveMode] = useState<LiveConnectionState>('local');
  const [liveViewers, setLiveViewers] = useState(1);
  const [liveUptimeSec, setLiveUptimeSec] = useState(0);
  const [liveStartedAtMs, setLiveStartedAtMs] = useState<number | null>(null);
  const [liveSeed, setLiveSeed] = useState(1337);
  const liveModeRef = useRef<LiveConnectionState>('local');
  const lastLiveFrameMsRef = useRef<number>(0);
  const lastRemoteConfigJsonRef = useRef<string>('');
  const lastResetUptimeRef = useRef<number>(0);
  const lastLiveUiSyncMsRef = useRef<number>(0);
  const liveDecoderRef = useRef<LiveDecoderState | null>(null);
  if (liveDecoderRef.current === null) {
    liveDecoderRef.current = createLiveDecoderState(snapshotRef.current.config);
  }
  const flightRecorderRef = useRef<FlightRecorder | null>(null);
  if (flightRecorderRef.current === null) {
    flightRecorderRef.current = new FlightRecorder();
  }
  const [isExporting, setIsExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState<ExportStatus | null>(null);
  const exportTimerRef = useRef<number | null>(null);

  // Ide #5, #10, #11, #12 refs for decoupled 60fps rendering, VFX, spatial audio & manual drive
  const physicsAlphaRef = useRef<number>(0.55);
  const vfxRef = useRef<VfxSystem | null>(null);
  if (vfxRef.current === null) {
    vfxRef.current = new VfxSystem();
  }
  const eventsBufRef = useRef<SimEvent[]>([]);
  const keysRef = useRef<Set<string>>(new Set());
  const followVehicleIdRef = useRef<number | null>(null);
  const playerVehicleIdRef = useRef<number | null>(null);

  useEffect(() => {
    followVehicleIdRef.current = followVehicleId;
  }, [followVehicleId]);

  useEffect(() => {
    playerVehicleIdRef.current = playerVehicleId;
  }, [playerVehicleId]);

  // Fetch full rich telemetry for the currently inspected vehicle in LIVE mode (1x/s while open)
  useEffect(() => {
    if (liveMode !== 'live' || selectedVehicleId === null) {
      if (liveDecoderRef.current) liveDecoderRef.current.inspectedDetail = null;
      return;
    }
    let cancelled = false;
    const pull = async () => {
      const detail = await fetchLiveVehicleDetail(selectedVehicleId);
      if (!cancelled && liveDecoderRef.current) {
        liveDecoderRef.current.inspectedDetail = detail;
      }
    };
    void pull();
    const timer = window.setInterval(() => void pull(), 800);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [liveMode, selectedVehicleId]);

  // Connect to authoritative VPS Live compact SSE stream (hot 5Hz -> canvas 60fps ref, React UI 1Hz)
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    let closed = false;
    let receivedAny = false;
    const es = new EventSource(resolveLiveApiUrl('/stream'));

    es.onopen = () => {
      if (closed) return;
      liveModeRef.current = 'live';
      setLiveMode('live');
    };

    es.onmessage = (ev) => {
      if (closed) return;
      const dec = liveDecoderRef.current;
      if (!dec) return;
      try {
        const msg = JSON.parse(ev.data) as LiveHotPacket | LiveColdPacket;
        if (!msg) return;
        receivedAny = true;
        if (liveModeRef.current !== 'live') {
          liveModeRef.current = 'live';
          setLiveMode('live');
        }

        if (msg.type === 'cold') {
          applyColdPacket(dec, msg);
          if (msg.cfg) {
            const cfgJson = JSON.stringify(msg.cfg);
            if (cfgJson !== lastRemoteConfigJsonRef.current) {
              lastRemoteConfigJsonRef.current = cfgJson;
              sim.updateConfig(msg.cfg);
              setInspectorConfig(msg.cfg);
            }
          }
          // Force immediate UI refresh on cold update (history/config/heatmap)
          snapshotRef.current = {
            ...snapshotRef.current,
            config: dec.config,
            microHazards: dec.microHazards,
            frictionGrid: dec.frictionGrid,
            stats: {
              ...snapshotRef.current.stats,
              phaseHistory: dec.phaseHistory,
              cycleHistory: dec.cycleHistory,
              driverStats: dec.driverStats,
            },
          };
          setUiSnapshot(snapshotRef.current);
          return;
        }

        if (msg.type !== 'hot') return;

        // Decode compact tuple packet directly into snapshotRef (zero React render storm!)
        const nextSnap = applyHotPacket(dec, msg);
        lastLiveFrameMsRef.current = performance.now();
        snapshotRef.current = nextSnap;

        // Reset FlightRecorder if server was reset (uptime jumped backwards)
        if (msg.uptimeSec + 2 < lastResetUptimeRef.current) {
          flightRecorderRef.current?.reset();
        }
        lastResetUptimeRef.current = msg.uptimeSec;

        // Feed FlightRecorder, VFX & Web Audio outside React render cycle
        const events = Array.isArray(msg.evs) ? msg.evs : [];
        if (events.length > 0) {
          flightRecorderRef.current?.recordEvents(events, nextSnap.stats.simTime);
          vfxRef.current?.ingestEvents(events, nextSnap.config.cameraShakeEnabled !== false);
          if (!soundEngine.isMuted()) {
            let lx = 0;
            let ly = 0;
            const fid = followVehicleIdRef.current;
            if (fid !== null) {
              const fv = nextSnap.vehicles.find((v) => v.id === fid);
              if (fv) {
                lx = fv.x;
                ly = fv.y;
              }
            }
            soundEngine.consumeEvents(events, lx, ly);
          }
        }
        flightRecorderRef.current?.recordFrame(nextSnap);
        if (!soundEngine.isMuted()) {
          const density = Math.min(1, nextSnap.vehicles.length / 40);
          soundEngine.updateAmbientCity(density, nextSnap.stats.environment?.rainIntensity ?? 0);
        }

        // Keep Pause/Play and Speed buttons responsive immediately (bail-out if unchanged)
        const nextRunning = Boolean(msg.running);
        setRunning((prev) => (prev === nextRunning ? prev : nextRunning));
        if (msg.speed === 1 || msg.speed === 2 || msg.speed === 5) {
          const nextSpeed = msg.speed;
          setSpeed((prev) => (prev === nextSpeed ? prev : nextSpeed));
        }

        // Throttle React UI state sync strictly to ~1 Hz (canvas still animates smoothly at 60 FPS!)
        const nowMs = performance.now();
        if (nowMs - lastLiveUiSyncMsRef.current >= 900) {
          lastLiveUiSyncMsRef.current = nowMs;
          setUiSnapshot(nextSnap);
          setLiveViewers(msg.viewers ?? 1);
          setLiveUptimeSec(msg.uptimeSec ?? 0);
          setLiveStartedAtMs(msg.startedAtMs ?? null);
          setLiveSeed(msg.seed ?? 1337);
          const nextPlayerId = nextSnap.stats.playerVehicleId ?? null;
          if (playerVehicleIdRef.current !== nextPlayerId) {
            playerVehicleIdRef.current = nextPlayerId;
            setPlayerVehicleId(nextPlayerId);
            if (nextPlayerId === null) keysRef.current.clear();
          }
          if (!nextRunning) {
            setDrawTick((t) => t + 1);
          }
        }
      } catch {
        // Ignore malformed SSE frame
      }
    };

    es.onerror = () => {
      if (closed) return;
      if (receivedAny) {
        liveModeRef.current = 'reconnecting';
        setLiveMode('reconnecting');
      } else {
        liveModeRef.current = 'local';
        setLiveMode('local');
        es.close();
      }
    };

    return () => {
      closed = true;
      es.close();
    };
  }, [sim]);

  useEffect(() => {
    if (activeView !== 'simulator') return;
    if (liveMode === 'live') {
      // Smooth 60fps interpolation across the 200ms (5 Hz) server broadcast interval
      let rafId = 0;
      const interpLoop = (now: number) => {
        const elapsed = now - lastLiveFrameMsRef.current;
        physicsAlphaRef.current = Math.max(0, Math.min(1, elapsed / 200));
        rafId = requestAnimationFrame(interpLoop);
      };
      rafId = requestAnimationFrame(interpLoop);
      return () => cancelAnimationFrame(rafId);
    }

    if (!running) {
      physicsAlphaRef.current = sim.getPhysicsAlpha();
      snapshotRef.current = sim.getSnapshot();
      setUiSnapshot(snapshotRef.current);
      setDrawTick((t) => t + 1);
      return;
    }
    let rafId = 0;
    let lastTime = performance.now();
    lastUiSyncRef.current = lastTime;

    const tick = (now: number) => {
      const realDt = Math.min(0.05, (now - lastTime) / 1000);
      lastTime = now;

      const simDt = realDt * speed;
      const subSteps = Math.min(5, Math.max(1, Math.ceil(simDt / 0.05)));
      const stepDt = simDt / subSteps;
      for (let i = 0; i < subSteps; i++) {
        sim.step(stepDt);
      }

      physicsAlphaRef.current = sim.getPhysicsAlpha();

      const dueUiSync = now - lastUiSyncRef.current >= UI_THROTTLE_MS;
      if (dueUiSync || !sim.syncRenderSnapshot(snapshotRef.current)) {
        snapshotRef.current = sim.getSnapshot();
      }

      if (dueUiSync) {
        lastUiSyncRef.current = now;
        const snap = snapshotRef.current;
        setUiSnapshot(snap);

        // Sync player control state if the controlled vehicle exited the map
        const nextPlayerId = snap.stats.playerVehicleId ?? null;
        if (playerVehicleIdRef.current !== nextPlayerId) {
          playerVehicleIdRef.current = nextPlayerId;
          setPlayerVehicleId(nextPlayerId);
          if (nextPlayerId === null) {
            keysRef.current.clear();
          }
        }

        // Ide #10 & #11: Event-driven VFX & spatialized Web Audio feedback
        let listenerX = 0;
        let listenerY = 0;
        const activeFollowId = followVehicleIdRef.current;
        if (activeFollowId !== null) {
          for (let i = 0; i < snap.vehicles.length; i++) {
            const v = snap.vehicles[i];
            if (v.id === activeFollowId) {
              listenerX = v.x;
              listenerY = v.y;
              break;
            }
          }
        }

        const events = sim.drainEvents(eventsBufRef.current);
        if (events.length > 0) {
          flightRecorderRef.current?.recordEvents(events, snap.stats.simTime);
          vfxRef.current?.ingestEvents(events, snap.config.cameraShakeEnabled !== false);
          if (!soundEngine.isMuted()) {
            soundEngine.consumeEvents(events, listenerX, listenerY);
          }
        }
        flightRecorderRef.current?.recordFrame(snap);
        if (!soundEngine.isMuted()) {
          const density = Math.min(1, snap.vehicles.length / 40);
          soundEngine.updateAmbientCity(density, snap.stats.environment?.rainIntensity ?? 0);
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [running, speed, sim, activeView, liveMode]);

  const handleConfigChange = useCallback(
    (partial: Partial<SimConfig>) => {
      if (liveModeRef.current === 'live') {
        void sendLiveAction({ type: 'updateConfig', patch: partial });
        if ('customTopology' in partial || 'environmentId' in partial) {
          flightRecorderRef.current?.reset();
          setSelectedVehicleId(null);
          followVehicleIdRef.current = null;
          setFollowVehicleId(null);
          playerVehicleIdRef.current = null;
          setPlayerVehicleId(null);
          keysRef.current.clear();
        }
        setInspectorConfig((prev) => ({ ...prev, ...partial }));
        return;
      }
      sim.updateConfig(partial);
      if ('customTopology' in partial || 'environmentId' in partial) {
        flightRecorderRef.current?.reset();
        setSelectedVehicleId(null);
        followVehicleIdRef.current = null;
        setFollowVehicleId(null);
        playerVehicleIdRef.current = null;
        setPlayerVehicleId(null);
        keysRef.current.clear();
        sim.setPlayerVehicle(null);
      }
      snapshotRef.current = sim.getSnapshot();
      setUiSnapshot(snapshotRef.current);
      setInspectorConfig(snapshotRef.current.config);
      setDrawTick((t) => t + 1);
    },
    [sim]
  );

  const handleResetDefaults = useCallback(() => {
    sim.updateConfig({
      ...DEFAULT_CONFIG,
      armGreenDurations: undefined,
      armNames: undefined,
      environmentId: undefined,
      scenarioName: undefined,
      scenarioNotes: undefined,
      customTopology: undefined,
      signalPhasePreset: '4-phase-split',
      yellowBoxEnabled: false,
      driverDiscipline: 0.72,
      driverProfileMix: DEFAULT_CONFIG.driverProfileMix,
      smartOvertaking: true,
      oncomingOvertaking: true,
      connectedVehicleRatio: 0,
      environment: { weather: 'clear', dynamicWeather: false, timeMode: 'static' },
    });
    setSelectedVehicleId(null);
    followVehicleIdRef.current = null;
    setFollowVehicleId(null);
    playerVehicleIdRef.current = null;
    setPlayerVehicleId(null);
    keysRef.current.clear();
    sim.setPlayerVehicle(null);
    snapshotRef.current = sim.getSnapshot();
    setUiSnapshot(snapshotRef.current);
    setInspectorConfig(snapshotRef.current.config);
    setDrawTick((t) => t + 1);
  }, [sim]);

  const handleReset = useCallback(() => {
    setResetConfirmOpen(false);
    if (liveModeRef.current === 'live') {
      flightRecorderRef.current?.reset();
      vfxRef.current?.reset();
      eventsBufRef.current.length = 0;
      keysRef.current.clear();
      setSelectedVehicleId(null);
      followVehicleIdRef.current = null;
      setFollowVehicleId(null);
      playerVehicleIdRef.current = null;
      setPlayerVehicleId(null);
      void sendLiveAction({ type: 'reset' });
      return;
    }
    sim.setPlayerVehicle(null);
    sim.reset();
    flightRecorderRef.current?.reset();
    vfxRef.current?.reset();
    eventsBufRef.current.length = 0;
    keysRef.current.clear();
    setSelectedVehicleId(null);
    followVehicleIdRef.current = null;
    setFollowVehicleId(null);
    playerVehicleIdRef.current = null;
    setPlayerVehicleId(null);
    snapshotRef.current = sim.getSnapshot();
    setUiSnapshot(snapshotRef.current);
    setDrawTick((t) => t + 1);
  }, [sim]);

  const syncAfterAction = useCallback(() => {
    snapshotRef.current = sim.getSnapshot();
    setUiSnapshot(snapshotRef.current);
    setInspectorConfig(snapshotRef.current.config);
    setDrawTick((t) => t + 1);
  }, [sim]);

  const handleRequestReset = useCallback(() => {
    setResetConfirmOpen(true);
  }, []);

  const handleSpawnEmergency = useCallback(
    (armId?: string) => {
      if (liveModeRef.current === 'live') {
        void sendLiveAction({ type: 'spawnEmergency', armId, kind: 'ambulance' });
        soundEngine.playClick();
        soundEngine.playSirenPulse();
        showExportToast({ type: 'success', message: 'Ambulans darurat dikirim ke simulasi LIVE' });
        return;
      }
      const ok = sim.spawnEmergencyVehicle(armId, 'ambulance');
      soundEngine.playClick();
      if (ok) {
        soundEngine.playSirenPulse();
        showExportToast({ type: 'success', message: 'Ambulans darurat diluncurkan (preemption aktif)' });
      } else {
        showExportToast({ type: 'warning', message: 'Lengan sedang padat, coba sesaat lagi' });
      }
      syncAfterAction();
    },
    [sim, syncAfterAction]
  );

  const handleClearHazards = useCallback(() => {
    if (liveModeRef.current === 'live') {
      void sendLiveAction({ type: 'clearHazards' });
      soundEngine.playClick();
      showExportToast({ type: 'success', message: 'Hambatan galian & insiden dibersihkan (LIVE)' });
      return;
    }
    sim.clearUserRoadwork();
    sim.clearIncidents();
    soundEngine.playClick();
    showExportToast({ type: 'success', message: 'Hambatan galian & insiden dibersihkan' });
    syncAfterAction();
  }, [sim, syncAfterAction]);

  const handleToggleMute = useCallback(() => {
    const nextMuted = soundEngine.toggleMute();
    setIsMuted(nextMuted);
    if (!nextMuted) {
      soundEngine.playClick();
      soundEngine.updateRainAmbience(snapshotRef.current.stats.environment?.rainIntensity ?? 0);
    }
  }, []);

  const handleSelectChallenge = useCallback(
    (id: string | null) => {
      setActiveChallengeId(id);
      if (liveModeRef.current === 'live') {
        flightRecorderRef.current?.reset();
        vfxRef.current?.reset();
        setSelectedVehicleId(null);
        followVehicleIdRef.current = null;
        setFollowVehicleId(null);
        playerVehicleIdRef.current = null;
        setPlayerVehicleId(null);
        void sendLiveAction({ type: 'setActiveChallenge', challengeId: id });
        soundEngine.playClick();
        return;
      }
      if (id) {
        const ch = SCENARIO_CHALLENGES.find((c) => c.id === id);
        if (ch) {
          sim.updateConfig({
            ...ch.patch,
            armGreenDurations: undefined,
            customTopology: ch.patch.customTopology ? cloneTopology(ch.patch.customTopology) : undefined,
          });
        }
      }
      sim.setActiveChallenge(id);
      sim.setPlayerVehicle(null);
      sim.reset();
      vfxRef.current?.reset();
      eventsBufRef.current.length = 0;
      keysRef.current.clear();
      setSelectedVehicleId(null);
      followVehicleIdRef.current = null;
      setFollowVehicleId(null);
      playerVehicleIdRef.current = null;
      setPlayerVehicleId(null);
      setRunning(true);
      soundEngine.playClick();
      syncAfterAction();
    },
    [sim, syncAfterAction]
  );

  const handleMapAction = useCallback(
    (action: { tool: 'roadwork' | 'emergency' | 'signal'; worldX: number; worldY: number; armId?: string }) => {
      if (action.tool === 'roadwork') {
        if (liveModeRef.current === 'live') {
          void sendLiveAction({ type: 'toggleRoadworkAt', x: action.worldX, y: action.worldY });
          soundEngine.playClick();
          showExportToast({ type: 'warning', message: 'Galian jalan diperbarui (LIVE)' });
          return;
        }
        const res = sim.toggleRoadworkAt(action.worldX, action.worldY);
        soundEngine.playClick();
        showExportToast({
          type: res ? 'warning' : 'success',
          message: res ? 'Galian jalan dipasang di lajur' : 'Galian jalan dihapus',
        });
        syncAfterAction();
      } else if (action.tool === 'signal') {
        if (action.armId) {
          if (liveModeRef.current === 'live') {
            void sendLiveAction({ type: 'overrideSignalToArm', armId: action.armId });
            soundEngine.playClick();
            showExportToast({ type: 'success', message: `Override lampu ke lengan ${action.armId} (LIVE)` });
            return;
          }
          sim.overrideSignalToArm(action.armId);
          soundEngine.playClick();
          showExportToast({
            type: 'success',
            message: `Override lampu ke lengan ${action.armId}`,
          });
          syncAfterAction();
        }
      } else if (action.tool === 'emergency') {
        const topo = sim.getCompiledTopology();
        let closestArm: string | undefined;
        let bestDist = Infinity;
        for (const aId of topo.armOrder) {
          const g = topo.armsById[aId];
          if (!g) continue;
          const d = Math.hypot(action.worldX - g.signalPos.x, action.worldY - g.signalPos.y);
          if (d < bestDist) {
            bestDist = d;
            closestArm = aId;
          }
        }
        handleSpawnEmergency(closestArm);
      }
    },
    [sim, syncAfterAction, handleSpawnEmergency]
  );

  const handleSimulateTopology = useCallback(
    (topology: IntersectionTopology) => {
      const cloned = cloneTopology(topology);
      const dt = cloned.defaultTraffic;
      const matchedEnvId = cloned.id && MAP_CONTEXTS[cloned.id] ? cloned.id : 'default';
      const patch: Partial<SimConfig> = {
        customTopology: cloned,
        scenarioName: cloned.name,
        scenarioNotes: cloned.description || `Peta custom Draw (${cloned.arms.length} lengan)`,
        environmentId: matchedEnvId,
        signalPhasePreset: cloned.phasePreset,
        yellowBoxEnabled: cloned.yellowBoxEnabled,
        ...(dt
          ? {
              motorRate: dt.motorRate,
              carRate: dt.carRate,
              heavyRate: dt.heavyRate,
              turnLeftPct: dt.turnLeftPct,
              turnStraightPct: dt.turnStraightPct,
              turnRightPct: dt.turnRightPct,
              uTurnPct: dt.uTurnPct ?? 0,
              greenDuration: dt.greenDuration,
              yellowDuration: dt.yellowDuration,
              allRedDuration: dt.allRedDuration,
            }
          : {}),
      };
      if (liveModeRef.current === 'live') {
        void sendLiveAction({ type: 'updateConfig', patch });
        setSelectedVehicleId(null);
        setDrawSeedTopology(cloned);
        setActiveView('simulator');
        return;
      }
      sim.updateConfig(patch);
      setSelectedVehicleId(null);
      setDrawSeedTopology(cloned);
      snapshotRef.current = sim.getSnapshot();
      setUiSnapshot(snapshotRef.current);
      setInspectorConfig(snapshotRef.current.config);
      setDrawTick((t) => t + 1);
      setActiveView('simulator');
      setRunning(true);
    },
    [sim]
  );

  const handleOpenCurrentInDraw = useCallback(() => {
    const topo = inspectorConfig.customTopology
      ? cloneTopology(inspectorConfig.customTopology)
      : simConfigToTopology(inspectorConfig);
    setDrawSeedTopology(topo);
    setDrawSessionKey((k) => k + 1);
    setActiveView('draw');
  }, [inspectorConfig]);

  const handleToggleRun = useCallback(() => {
    if (liveModeRef.current === 'live') {
      void sendLiveAction({ type: 'toggleRun' });
      return;
    }
    setRunning((r) => !r);
  }, []);
  const handleSpeedChange = useCallback((s: number) => {
    setSpeed(s);
    if (liveModeRef.current === 'live') {
      void sendLiveAction({ type: 'setSpeed', speed: s });
    }
  }, []);
  const handleToggleGrid = useCallback(() => setShowGrid((g) => !g), []);
  const handleChangeOverlayLayers = useCallback((next: MapOverlayLayers) => {
    setOverlayLayers(next);
  }, []);
  const handleSelectArchetype = useCallback((arch: DriverArchetype | null) => {
    setFocusedArchetype(arch);
  }, []);
  const handleSelectVehicle = useCallback((id: number | null) => {
    setSelectedVehicleId(id);
  }, []);
  const handleToggleFollowVehicle = useCallback((id: number | null) => {
    followVehicleIdRef.current = id;
    setFollowVehicleId(id);
  }, []);
  const handleStopFollow = useCallback(() => {
    followVehicleIdRef.current = null;
    setFollowVehicleId(null);
  }, []);
  const handleZoomReset = useCallback(() => setZoom(1), []);
  const handleZoomChange = useCallback((nextZoom: number) => {
    if (!Number.isFinite(nextZoom)) return;
    setZoom(Math.max(0.5, Math.min(2.6, +nextZoom.toFixed(2))));
  }, []);
  const showExportToast = useCallback((status: ExportStatus) => {
    setExportStatus(status);
    if (exportTimerRef.current !== null) {
      window.clearTimeout(exportTimerRef.current);
    }
    exportTimerRef.current = window.setTimeout(() => {
      setExportStatus(null);
      exportTimerRef.current = null;
    }, 4000);
  }, []);
  const handleTogglePlayerDrive = useCallback(
    (id: number | null) => {
      if (liveModeRef.current === 'live') {
        void sendLiveAction({ type: 'setPlayerVehicle', id });
        playerVehicleIdRef.current = id;
        setPlayerVehicleId(id);
        keysRef.current.clear();
        if (id !== null) {
          setSelectedVehicleId(id);
          followVehicleIdRef.current = id;
          setFollowVehicleId(id);
        } else {
          void sendLiveAction({ type: 'setPlayerInput', input: null });
        }
        soundEngine.playClick();
        return;
      }
      sim.setPlayerVehicle(id);
      const activeId = sim.getPlayerVehicleId();
      playerVehicleIdRef.current = activeId;
      setPlayerVehicleId(activeId);
      keysRef.current.clear();
      if (activeId !== null) {
        setSelectedVehicleId(activeId);
        followVehicleIdRef.current = activeId;
        setFollowVehicleId(activeId);
        soundEngine.playClick();
        showExportToast({
          type: 'success',
          message: `Kendali manual aktif pada kendaraan #${activeId} (Esc lepas)`,
        });
      } else {
        sim.setPlayerInput(null);
        soundEngine.playClick();
        if (id !== null) {
          showExportToast({
            type: 'warning',
            message: 'Kendaraan tidak dapat dikemudikan saat ini',
          });
        }
      }
      syncAfterAction();
    },
    [sim, syncAfterAction, showExportToast]
  );
  const handleSignalClick = useCallback(
    (armId: string, shiftKey: boolean) => {
      soundEngine.playClick();
      if (liveModeRef.current === 'live') {
        void sendLiveAction(
          shiftKey ? { type: 'toggleHoldArm', armId } : { type: 'overrideSignalToArm', armId }
        );
        showExportToast({
          type: 'success',
          message: shiftKey ? `Hold hijau lengan ${armId} diubah (LIVE)` : `Prioritas lampu dialihkan ke lengan ${armId} (LIVE)`,
        });
        return;
      }
      if (shiftKey) {
        sim.toggleHoldArm(armId);
        const snap = sim.getSnapshot();
        const isHeld = snap.signal.mode === 'hold' && snap.signal.holdArmId === armId;
        showExportToast({
          type: isHeld ? 'warning' : 'success',
          message: isHeld
            ? `Hold hijau dikunci pada lengan ${armId}`
            : `Hold hijau lengan ${armId} dilepas (Auto)`,
        });
      } else {
        sim.overrideSignalToArm(armId);
        showExportToast({
          type: 'success',
          message: `Prioritas lampu dialihkan ke lengan ${armId}`,
        });
      }
      syncAfterAction();
    },
    [sim, syncAfterAction, showExportToast]
  );
  const handleSetSignalMode = useCallback(
    (mode: SignalControlMode) => {
      if (liveModeRef.current === 'live') {
        void sendLiveAction({ type: 'setSignalMode', mode });
        soundEngine.playClick();
        showExportToast({ type: mode === 'all-red' ? 'warning' : 'success', message: `Mode lampu diubah ke ${mode} (LIVE)` });
        return;
      }
      sim.setSignalMode(mode);
      soundEngine.playClick();
      const label =
        mode === 'all-red'
          ? 'Mode darurat: All-Red aktif'
          : mode === 'flash-yellow'
            ? 'Mode hati-hati: Flash Kuning aktif'
            : mode === 'hold'
              ? 'Mode Hold Hijau aktif'
              : 'Mode lampu kembali Auto';
      showExportToast({
        type: mode === 'all-red' ? 'warning' : 'success',
        message: label,
      });
      syncAfterAction();
    },
    [sim, syncAfterAction, showExportToast]
  );
  const handleToggleDirector = useCallback(() => {
    const next = !inspectorConfig.directorEnabled;
    soundEngine.playClick();
    handleConfigChange({ directorEnabled: next });
    showExportToast({
      type: next ? 'success' : 'warning',
      message: next ? 'Live Event Director diaktifkan' : 'Live Event Director dimatikan',
    });
  }, [inspectorConfig.directorEnabled, handleConfigChange, showExportToast]);

  useEffect(() => {
    return () => {
      if (exportTimerRef.current !== null) {
        window.clearTimeout(exportTimerRef.current);
      }
    };
  }, []);

  const handleDownloadReport = useCallback(async () => {
    if (isExporting) return;
    setIsExporting(true);
    try {
      const snapshot = liveModeRef.current === 'live' ? snapshotRef.current : sim.getSnapshot();
      const { exportSimulationReportXlsx } = await import('./utils/reportExporter');
      exportSimulationReportXlsx(snapshot);
      if (snapshot.stats.totalExitedAllTime === 0) {
        showExportToast({
          type: 'warning',
          message: 'Laporan .xlsx diunduh (belum ada kendaraan keluar)',
        });
      } else {
        showExportToast({
          type: 'success',
          message: 'Laporan .xlsx berhasil diunduh',
        });
      }
    } catch (err) {
      showExportToast({
        type: 'error',
        message: err instanceof Error ? err.message : 'Gagal mengekspor laporan .xlsx',
      });
    } finally {
      setIsExporting(false);
    }
  }, [sim, isExporting, showExportToast]);

  // Ide #12: Manual WASD / Arrow keyboard driving controller
  useEffect(() => {
    if (playerVehicleId === null || activeView !== 'simulator') return;

    const CONTROL_CODES = new Set([
      'KeyW',
      'ArrowUp',
      'KeyS',
      'ArrowDown',
      'KeyA',
      'ArrowLeft',
      'KeyD',
      'ArrowRight',
      'Space',
      'KeyH',
    ]);

    const pushInput = () => {
      const keys = keysRef.current;
      const throttle = keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0;
      const brake = keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0;
      const left = keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0;
      const right = keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0;
      const input: ManualInputState = {
        throttle,
        brake,
        steer: right - left,
        handbrake: keys.has('Space'),
        horn: keys.has('KeyH'),
      };
      if (liveModeRef.current === 'live') {
        void sendLiveAction({ type: 'setPlayerInput', input });
      } else {
        sim.setPlayerInput(input);
      }
    };

    const isEditable = (el: HTMLElement | null) =>
      Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'));

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditable(e.target as HTMLElement | null)) return;

      if (e.code === 'Escape') {
        e.preventDefault();
        keysRef.current.clear();
        sim.setPlayerInput(null);
        sim.setPlayerVehicle(null);
        playerVehicleIdRef.current = null;
        setPlayerVehicleId(null);
        followVehicleIdRef.current = null;
        setFollowVehicleId(null);
        soundEngine.playClick();
        syncAfterAction();
        return;
      }

      if (!CONTROL_CODES.has(e.code)) return;
      e.preventDefault();
      if (!keysRef.current.has(e.code)) {
        keysRef.current.add(e.code);
        pushInput();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (!keysRef.current.has(e.code)) return;
      keysRef.current.delete(e.code);
      pushInput();
    };

    const onBlur = () => {
      if (keysRef.current.size === 0) return;
      keysRef.current.clear();
      sim.setPlayerInput({ throttle: 0, brake: 0, steer: 0, handbrake: false, horn: false });
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      keysRef.current.clear();
    };
  }, [playerVehicleId, activeView, sim, syncAfterAction]);

  useEffect(() => {
    if (activeView !== 'simulator') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }
      if (e.code === 'Space') {
        if (playerVehicleIdRef.current !== null) {
          return;
        }
        if (target?.closest('button, [role="tab"], a')) {
          return;
        }
        e.preventDefault();
        handleToggleRun();
      } else if (e.key === 'Escape') {
        setControlDrawerOpen(false);
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        handleRequestReset();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleRequestReset, handleToggleRun, activeView]);

  const compiledTopology = useMemo(
    () => sim.getCompiledTopology(),
    // Re-read compiled topology whenever geometry-relevant inspectorConfig changes
    [sim, inspectorConfig]
  );

  const phaseDuration =
    uiSnapshot.signal.activeColor === 'green'
      ? getArmGreenDuration(uiSnapshot.config, uiSnapshot.signal.activeArm)
      : uiSnapshot.signal.activeColor === 'yellow'
      ? uiSnapshot.config.yellowDuration
      : Math.max(0.5, uiSnapshot.config.allRedDuration);

  const sharedCanvasProps = {
    snapshotRef,
    uiSnapshot,
    config: inspectorConfig,
    compiledTopology,
    running,
    drawTick,
    zoom,
    onZoomChange: handleZoomChange,
    showGrid,
    overlayLayers,
    focusedArchetype,
    onSelectArchetype: handleSelectArchetype,
    selectedVehicleId,
    onSelectVehicle: handleSelectVehicle,
    interactionTool,
    onMapAction: handleMapAction,
    showDiagnostics,
    physicsAlphaRef,
    vfxRef,
    onSignalClick: handleSignalClick,
    followVehicleId,
    onStopFollow: handleStopFollow,
    playerVehicleId,
    onToggleFollowVehicle: handleToggleFollowVehicle,
    onTogglePlayerDrive: handleTogglePlayerDrive,
    onFlagVehicle: (id: number) => setLogModalTargetId(id),
  };

  const hasActiveHazards =
    (uiSnapshot.sideFrictionZones?.some((z) => z.isUserPlaced) ?? false) ||
    (uiSnapshot.stats.activeIncidentCount ?? 0) > 0;

  return (
    <div className="h-[100dvh] w-full flex flex-col bg-[#F5F5F4] text-[#1C1917] overflow-hidden">
      <MemoTopBar
        activeView={activeView}
        onViewChange={setActiveView}
        running={running}
        onToggleRun={handleToggleRun}
        onReset={handleRequestReset}
        onDownloadReport={handleDownloadReport}
        isExporting={isExporting}
        speed={speed}
        onSpeedChange={handleSpeedChange}
        signal={uiSnapshot.signal}
        config={inspectorConfig}
        phaseDuration={phaseDuration}
        simTime={uiSnapshot.stats.simTime}
        environment={uiSnapshot.stats.environment}
        liveMode={liveMode}
        liveViewers={liveViewers}
        liveUptimeSec={liveMode === 'live' ? liveUptimeSec : uiSnapshot.stats.simTime}
        liveStartedAtMs={liveStartedAtMs}
        controlDrawerOpen={controlDrawerOpen}
        onToggleControlDrawer={() => setControlDrawerOpen((o) => !o)}
      />

      <div className={activeView === 'draw' ? 'flex-1 min-h-0 flex flex-col' : 'hidden'}>
        <DrawWorkspace
          key={drawSessionKey}
          initialTopology={drawSeedTopology}
          onSimulateTopology={handleSimulateTopology}
        />
      </div>

      {activeView === 'settings' && (
        <SettingsPage
          config={inspectorConfig}
          onChangeConfig={handleConfigChange}
          onResetDefaults={handleResetDefaults}
          onOpenInDraw={handleOpenCurrentInDraw}
          onBackToSimulator={() => setActiveView('simulator')}
          onDownloadReport={handleDownloadReport}
          isExporting={isExporting}
          stats={uiSnapshot.stats}
          zoom={zoom}
          onZoomChange={handleZoomChange}
          onZoomReset={handleZoomReset}
          showGrid={showGrid}
          onToggleGrid={handleToggleGrid}
          overlayLayers={overlayLayers}
          onChangeOverlayLayers={handleChangeOverlayLayers}
          focusedArchetype={focusedArchetype}
          onSelectArchetype={handleSelectArchetype}
          liveMode={liveMode}
        />
      )}

      {activeView === 'simulator' && (
        <main className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="relative flex-1 min-h-0 w-full overflow-hidden">
            <IntersectionCanvas {...sharedCanvasProps} />

            {/* Floating single-row Control Dock */}
            <GameplayBar
              activeTool={interactionTool}
              onSelectTool={setInteractionTool}
              onSpawnEmergency={() => handleSpawnEmergency()}
              onClearHazards={handleClearHazards}
              hasActiveHazards={hasActiveHazards}
              showDiagnostics={showDiagnostics}
              onToggleDiagnostics={() => setShowDiagnostics((d) => !d)}
              isMuted={isMuted}
              onToggleMute={handleToggleMute}
              onOpenLab={(tab) => setLabModal({ open: true, tab })}
              onOpenLogReport={() => setLogModalTargetId(null)}
              gameplay={uiSnapshot.stats.gameplay}
              signalMode={uiSnapshot.signal.mode ?? 'auto'}
              onSetSignalMode={handleSetSignalMode}
              activeDirectorEventLabel={uiSnapshot.stats.activeDirectorEvent?.label ?? null}
              activeDirectorEventRemaining={uiSnapshot.stats.activeDirectorEvent?.remainingSec}
            />

            {/* Right Slide-Over Control Drawer (closed by default) */}
            {controlDrawerOpen && (
              <div className="absolute inset-y-0 right-0 z-30 w-full sm:w-auto max-w-full">
                <QuickSidebar
                  config={inspectorConfig}
                  onChange={handleConfigChange}
                  overlayLayers={overlayLayers}
                  onChangeOverlayLayers={handleChangeOverlayLayers}
                  onOpenSettings={() => {
                    setControlDrawerOpen(false);
                    setActiveView('settings');
                  }}
                  onClose={() => setControlDrawerOpen(false)}
                  activeChallengeId={activeChallengeId}
                  onSelectChallenge={handleSelectChallenge}
                  directorEnabled={Boolean(inspectorConfig.directorEnabled)}
                  onToggleDirector={handleToggleDirector}
                />
              </div>
            )}
          </div>

          <MemoTelemetryStrip
            stats={uiSnapshot.stats}
            signal={uiSnapshot.signal}
            armNames={inspectorConfig.armNames}
            compiledTopology={compiledTopology}
          />
        </main>
      )}

      <LabModal
        open={labModal.open}
        initialTab={labModal.tab}
        onClose={() => setLabModal((prev) => ({ ...prev, open: false }))}
        config={inspectorConfig}
        phaseHistory={uiSnapshot.stats.phaseHistory}
      />

      <LogReportModal
        open={logModalTargetId !== undefined}
        focusVehicleId={logModalTargetId ?? null}
        recorder={flightRecorderRef.current}
        snapshot={snapshotRef.current}
        seed={liveMode === 'live' ? liveSeed : sim.getSeed()}
        isLive={liveMode === 'live'}
        onClose={() => setLogModalTargetId(undefined)}
      />

      <ResetConfirmModal
        open={resetConfirmOpen}
        isLive={liveMode === 'live'}
        uptimeLabel={formatUptime(liveMode === 'live' ? liveUptimeSec : uiSnapshot.stats.simTime)}
        totalExited={uiSnapshot.stats.totalExitedAllTime}
        onCancel={() => setResetConfirmOpen(false)}
        onConfirm={handleReset}
      />

      {exportStatus && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-4 right-4 z-50 flex items-center gap-2 px-3 py-2 rounded-md border text-xs font-medium shadow-sm ${
            exportStatus.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : exportStatus.type === 'warning'
              ? 'bg-amber-50 text-amber-800 border-amber-200'
              : 'bg-rose-50 text-rose-800 border-rose-200'
          }`}
        >
          <span>{exportStatus.message}</span>
          <button
            type="button"
            onClick={() => setExportStatus(null)}
            aria-label="Tutup notifikasi"
            className="text-[11px] opacity-60 hover:opacity-100 px-1"
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
}

export function App() {
  return (
    <ErrorBoundary>
      <AppContent />
    </ErrorBoundary>
  );
}

export default App;
