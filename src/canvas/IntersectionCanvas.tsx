import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MAP_OVERLAY_PRESETS } from '../engine/driverIntelligence';
import { getEffectiveRoadWidth } from '../engine/geometry';
import { CompiledTopology } from '../engine/topologyTypes';
import {
  DriverArchetype,
  MapOverlayLayers,
  SignalColor,
  SimConfig,
  SimSnapshot,
  Vehicle,
} from '../engine/types';
import { getLoadedAsset, onAssetsLoaded, preloadSimulationAssets } from './assetLoader';
import { drawStaticRoadLayer } from './drawStaticRoad';
import {
  drawSelectedVehicleReticleAndLinks,
  drawSocialInteractionVectors,
  drawVehicle,
  INTERP_ALPHA,
  RenderPose,
  SunShadow,
  writeInterpolatedPose,
} from './drawVehicle';
import {
  createSkidRingBuffer,
  drawDiagnosticsBlockerLines,
  drawFrictionHeatmap,
  drawIncidentGroundLayers,
  drawIncidentSmokePlumes,
  drawInductiveDetectorLoops,
  drawPedestrians,
  drawRainTireSpray,
  drawScreenSpaceArchetypePills,
  drawSelectedLockTag,
  drawMicroHazards,
  drawPakOgah,
  drawSideFrictionZones,
  drawSkidMarks,
  drawVectorCompassFallback,
  MAX_SKID_SEGMENTS,
  SkidSegment,
} from './drawWorldOverlays';
import { MapHudOverlay } from './MapHudOverlay';
import { VfxSystem } from './vfxSystem';
import {
  CanvasViewport,
  computeViewport,
  screenToWorld,
  zoomAroundScreenPoint,
} from './viewport';

export type MapInteractionTool = 'select' | 'roadwork' | 'emergency' | 'signal';

export interface MapCanvasAction {
  tool: 'roadwork' | 'emergency' | 'signal';
  worldX: number;
  worldY: number;
  armId?: string;
}

export interface IntersectionCanvasProps {
  snapshotRef: React.MutableRefObject<SimSnapshot>;
  uiSnapshot?: SimSnapshot;
  config: SimConfig;
  compiledTopology: CompiledTopology;
  running: boolean;
  drawTick: number;
  zoom: number;
  onZoomChange?: (nextZoom: number) => void;
  showGrid: boolean;
  overlayLayers?: MapOverlayLayers;
  focusedArchetype?: DriverArchetype | null;
  onSelectArchetype?: (arch: DriverArchetype | null) => void;
  selectedVehicleId?: number | null;
  onSelectVehicle?: (id: number | null) => void;
  /** Optional legacy toggle retained for backward compatibility (overlayLayers takes priority). */
  showDriverOverlay?: boolean;
  /** Interactive map placement/action tool. */
  interactionTool?: MapInteractionTool;
  /** Callback fired when clicking the canvas with a non-select interaction tool. */
  onMapAction?: (action: MapCanvasAction) => void;
  /** Enables physics diagnostics blocker lines and selected lock tag. */
  showDiagnostics?: boolean;
  /** Ide #5: True fixed-timestep interpolation alpha ref in [0, 1]. */
  physicsAlphaRef?: React.MutableRefObject<number>;
  /** Ide #10: Zero-GC VFX particle/popup/shake system ref. */
  vfxRef?: React.MutableRefObject<VfxSystem | null>;
  /** Ide #8: Direct click handler on traffic signal heads (shiftKey for secondary action). */
  onSignalClick?: (armId: string, shiftKey: boolean) => void;
  /** Ide #12: Vehicle ID locked by camera follow mode. */
  followVehicleId?: number | null;
  /** Ide #12: Fired when user drags canvas to release camera follow lock. */
  onStopFollow?: () => void;
  /** Ide #10: Player-driven vehicle ID for crisp highlight ring. */
  playerVehicleId?: number | null;
  /** Forwarded to MapHudOverlay to toggle camera follow mode. */
  onToggleFollowVehicle?: (id: number | null) => void;
  /** Forwarded to MapHudOverlay to toggle manual player drive mode. */
  onTogglePlayerDrive?: (id: number | null) => void;
  /** Forwarded to MapHudOverlay to open Flight Recorder focused on a vehicle. */
  onFlagVehicle?: (id: number) => void;
}

const SKID_SAMPLE_INTERVAL_SEC = 0.075;

/**
 * Ide #12: Directional sun shadow offset computed from simulated clockHour.
 * Short near solar noon (12:00), elongated morning/evening, faint at night.
 */
function computeSunShadow(clockHour: number, out: SunShadow): void {
  const h = ((clockHour % 24) + 24) % 24;
  if (h >= 6 && h <= 18) {
    const t = (h - 12) / 6; // -1 at 06:00, 0 at 12:00, +1 at 18:00
    out.x = t * 0.85;
    out.y = 0.22 + Math.abs(t) * 0.28;
    out.alpha = 0.24 - Math.abs(t) * 0.09;
  } else if ((h >= 5 && h < 6) || (h > 18 && h <= 19)) {
    out.x = h < 6 ? -0.65 : 0.65;
    out.y = 0.36;
    out.alpha = 0.1;
  } else {
    out.x = 0.18;
    out.y = 0.18;
    out.alpha = 0.07;
  }
}

const SIGNAL_COLORS: Record<SignalColor, string> = {
  green: '#10B981',
  yellow: '#F59E0B',
  red: '#EF4444',
};

const SIGNAL_IMG: Record<SignalColor, string> = {
  green: '/assets/infra/signal-green.svg',
  yellow: '/assets/infra/signal-yellow.svg',
  red: '/assets/infra/signal-red.svg',
};

const ZOOM_MIN = 0.6;
const ZOOM_MAX = 2.8;

function clampPan(
  panX: number,
  panY: number,
  width: number,
  height: number,
  zoom: number
): { x: number; y: number } {
  const maxX = Math.max(120, width * 0.85 * Math.max(1, zoom));
  const maxY = Math.max(120, height * 0.85 * Math.max(1, zoom));
  return {
    x: Math.max(-maxX, Math.min(maxX, panX)),
    y: Math.max(-maxY, Math.min(maxY, panY)),
  };
}

export const IntersectionCanvas: React.FC<IntersectionCanvasProps> = React.memo(({
  snapshotRef,
  uiSnapshot,
  config,
  compiledTopology,
  running,
  drawTick,
  zoom,
  onZoomChange,
  showGrid,
  overlayLayers,
  focusedArchetype = null,
  onSelectArchetype,
  selectedVehicleId = null,
  onSelectVehicle,
  showDriverOverlay = false,
  interactionTool = 'select',
  onMapAction,
  showDiagnostics = false,
  physicsAlphaRef,
  vfxRef,
  onSignalClick,
  followVehicleId = null,
  onStopFollow,
  playerVehicleId = null,
  onToggleFollowVehicle,
  onTogglePlayerDrive,
  onFlagVehicle,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const staticCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState({ width: 800, height: 600, dpr: 1 });
  const [assetVer, setAssetVer] = useState(0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const panRef = useRef(pan);
  panRef.current = pan;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const vehicleMapRef = useRef<Map<number, Vehicle>>(new Map());
  const pillPosBufRef = useRef<Float32Array>(new Float32Array(512));
  const pendingPanRef = useRef<{ x: number; y: number } | null>(null);
  const panRafRef = useRef<number | null>(null);
  const staticPanRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const lastFrameMsRef = useRef<number>(0);
  const lastSmokeEmitRef = useRef<number>(0);
  const lastExhaustEmitRef = useRef<number>(0);

  // Zero-GC reusable scratch objects & skid-mark ring buffer (Ide #2, #12)
  const poseScratchRef = useRef<RenderPose>({ x: 0, y: 0, heading: 0 });
  const targetPoseScratchRef = useRef<RenderPose>({ x: 0, y: 0, heading: 0 });
  const shadowScratchRef = useRef<SunShadow>({ x: 0.2, y: 0.2, alpha: 0.2 });
  const skidMarksRef = useRef<SkidSegment[] | null>(null);
  const skidCursorRef = useRef(0);
  const lastSkidSampleRef = useRef(-1);

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
    moved: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    startPanX: 0,
    startPanY: 0,
    moved: false,
  });

  const resolvedLayers = useMemo<MapOverlayLayers>(() => {
    if (overlayLayers) return overlayLayers;
    if (showDriverOverlay) return MAP_OVERLAY_PRESETS.compact;
    return MAP_OVERLAY_PRESETS.off;
  }, [overlayLayers, showDriverOverlay]);

  useEffect(() => {
    preloadSimulationAssets();
    return onAssetsLoaded(() => setAssetVer((v) => v + 1));
  }, []);

  useEffect(() => {
    return () => {
      if (panRafRef.current !== null) {
        cancelAnimationFrame(panRafRef.current);
        panRafRef.current = null;
      }
      if (staticCanvasRef.current) {
        staticCanvasRef.current.width = 0;
        staticCanvasRef.current.height = 0;
        staticCanvasRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const resize = () => {
      const rect = container.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      setSize((prev) =>
        prev.width === w && prev.height === h && prev.dpr === dpr
          ? prev
          : { width: w, height: h, dpr }
      );
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);

    let mqCleanup: (() => void) | undefined;
    const watchDpr = () => {
      mqCleanup?.();
      if (typeof window.matchMedia !== 'function') return;
      const dpr = window.devicePixelRatio || 1;
      const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
      const onChange = () => {
        resize();
        watchDpr();
      };
      mq.addEventListener('change', onChange, { once: true });
      mqCleanup = () => mq.removeEventListener('change', onChange);
    };
    watchDpr();

    return () => {
      ro.disconnect();
      mqCleanup?.();
    };
  }, []);

  const halfRoad = getEffectiveRoadWidth(config);
  const halfBox = halfRoad + 2.0;
  const isCustomTopo = Boolean(config.customTopology);
  const totalExtent = isCustomTopo
    ? compiledTopology.maxExtentMeters * 2
    : (halfBox + config.roadLength) * 2;
  const totalExtentRef = useRef(totalExtent);
  totalExtentRef.current = totalExtent;

  // Auto-reset pan when active map / topology changes
  useEffect(() => {
    panRef.current = { x: 0, y: 0 };
    setPan({ x: 0, y: 0 });
  }, [config.environmentId, compiledTopology]);

  // Non-passive cursor-anchored wheel zoom (Ide #4)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (e: WheelEvent) => {
      if (!onZoomChange) return;
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const cursorX = e.clientX - rect.left;
      const cursorY = e.clientY - rect.top;
      const curZoom = zoomRef.current;
      const curPan = panRef.current;
      const curSize = sizeRef.current;
      const ext = totalExtentRef.current;

      const factor = Math.max(0.84, Math.min(1.18, Math.exp(-e.deltaY * 0.0014)));
      const clampedNext = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, +(curZoom * factor).toFixed(2)));
      if (Math.abs(clampedNext - curZoom) < 1e-4) return;

      const vp = computeViewport(curSize.width, curSize.height, ext, curZoom, curPan.x, curPan.y);
      const next = zoomAroundScreenPoint(vp, ext, clampedNext, cursorX, cursorY);
      const bounded = clampPan(next.panX, next.panY, curSize.width, curSize.height, next.zoom);
      zoomRef.current = next.zoom;
      panRef.current = bounded;
      setPan(bounded);
      onZoomChange(next.zoom);
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [onZoomChange]);

  const schedulePanUpdate = useCallback((nextPan: { x: number; y: number }) => {
    panRef.current = nextPan;
    pendingPanRef.current = nextPan;
    if (panRafRef.current === null) {
      panRafRef.current = requestAnimationFrame(() => {
        panRafRef.current = null;
        if (pendingPanRef.current) {
          const p = pendingPanRef.current;
          pendingPanRef.current = null;
          setPan(p);
        }
      });
    }
  }, []);

  const handleResetView = useCallback(() => {
    panRef.current = { x: 0, y: 0 };
    setPan({ x: 0, y: 0 });
    onZoomChange?.(1);
  }, [onZoomChange]);

  const hitTestVehicle = useCallback(
    (screenX: number, screenY: number): number | null => {
      const curSize = sizeRef.current;
      const curPan = panRef.current;
      const vp = computeViewport(
        curSize.width,
        curSize.height,
        totalExtentRef.current,
        zoomRef.current,
        curPan.x,
        curPan.y
      );
      const wPt = screenToWorld(vp, screenX, screenY);
      const vehicles = snapshotRef.current.vehicles;
      const pad = 0.5;

      let bestId: number | null = null;
      let bestScore = Infinity;

      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i];
        const dx = wPt.x - v.x;
        const dy = wPt.y - v.y;
        const cosH = Math.cos(v.heading);
        const sinH = Math.sin(v.heading);
        const along = dx * cosH + dy * sinH;
        const across = -dx * sinH + dy * cosH;

        if (Math.abs(along) <= v.length * 0.5 + pad && Math.abs(across) <= v.width * 0.5 + pad) {
          let score = dx * dx + dy * dy;
          if (focusedArchetype && v.archetype !== focusedArchetype) {
            score += 9.0; // Prioritize focused archetype when overlapping
          }
          if (score < bestScore) {
            bestScore = score;
            bestId = v.id;
          }
        }
      }
      return bestId;
    },
    [snapshotRef, focusedArchetype]
  );

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const drag = dragRef.current;
    drag.active = true;
    drag.pointerId = e.pointerId;
    drag.startX = e.clientX;
    drag.startY = e.clientY;
    drag.startPanX = panRef.current.x;
    drag.startPanY = panRef.current.y;
    drag.moved = false;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events without pointer capture
    }
  }, []);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const drag = dragRef.current;
      if (!drag.active || drag.pointerId !== e.pointerId) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 4) {
        drag.moved = true;
        setIsDragging(true);
        onStopFollow?.();
      }
      if (drag.moved) {
        const curSize = sizeRef.current;
        const bounded = clampPan(
          drag.startPanX + dx,
          drag.startPanY + dy,
          curSize.width,
          curSize.height,
          zoomRef.current
        );
        schedulePanUpdate(bounded);
      }
    },
    [schedulePanUpdate, onStopFollow]
  );

  const sigPositions = useMemo<{ armId: string; x: number; y: number; outY: number }[]>(() => {
    if (isCustomTopo) {
      return compiledTopology.armOrder.map((armId) => {
        const arm = compiledTopology.armsById[armId];
        return { armId, x: arm.signalPos.x, y: arm.signalPos.y, outY: arm.outDir.y };
      });
    }
    return [
      { armId: 'north', x: halfRoad + 2.7, y: -halfBox - 2.7, outY: -1 },
      { armId: 'south', x: -halfRoad - 2.7, y: halfBox + 2.7, outY: 1 },
      { armId: 'west', x: -halfBox - 2.7, y: -halfRoad - 2.7, outY: -1 },
      { armId: 'east', x: halfBox + 2.7, y: halfRoad + 2.7, outY: 1 },
    ];
  }, [isCustomTopo, compiledTopology, halfRoad, halfBox]);

  const finishPointer = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>, isCancel: boolean) => {
      const drag = dragRef.current;
      if (!drag.active || drag.pointerId !== e.pointerId) return;
      const wasDrag = drag.moved;
      drag.active = false;
      drag.pointerId = -1;
      drag.moved = false;
      setIsDragging(false);
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }

      if (!isCancel && !wasDrag) {
        const rect = e.currentTarget.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        // Ide #8: Direct click on a traffic signal head (works in 'select' and 'signal' tools)
        if ((interactionTool === 'select' || interactionTool === 'signal') && onSignalClick) {
          const curSize = sizeRef.current;
          const curPan = panRef.current;
          const vp = computeViewport(
            curSize.width,
            curSize.height,
            totalExtentRef.current,
            zoomRef.current,
            curPan.x,
            curPan.y
          );
          const wPt = screenToWorld(vp, sx, sy);
          let bestArmId: string | undefined;
          let bestDist = interactionTool === 'signal' ? 9.0 : 5.5;
          for (let i = 0; i < sigPositions.length; i++) {
            const sp = sigPositions[i];
            const d = Math.hypot(wPt.x - sp.x, wPt.y - sp.y);
            if (d <= bestDist) {
              bestDist = d;
              bestArmId = sp.armId;
            }
          }
          if (bestArmId !== undefined) {
            onSignalClick(bestArmId, e.shiftKey);
            return;
          }
        }

        if (interactionTool && interactionTool !== 'select' && onMapAction) {
          const curSize = sizeRef.current;
          const curPan = panRef.current;
          const vp = computeViewport(
            curSize.width,
            curSize.height,
            totalExtentRef.current,
            zoomRef.current,
            curPan.x,
            curPan.y
          );
          const wPt = screenToWorld(vp, sx, sy);
          if (interactionTool === 'signal') {
            let bestArmId: string | undefined;
            let bestDist = 9.0;
            for (let i = 0; i < sigPositions.length; i++) {
              const sp = sigPositions[i];
              const d = Math.hypot(wPt.x - sp.x, wPt.y - sp.y);
              if (d <= bestDist) {
                bestDist = d;
                bestArmId = sp.armId;
              }
            }
            if (bestArmId !== undefined) {
              onMapAction({
                tool: 'signal',
                worldX: wPt.x,
                worldY: wPt.y,
                armId: bestArmId,
              });
            }
          } else {
            onMapAction({
              tool: interactionTool,
              worldX: wPt.x,
              worldY: wPt.y,
            });
          }
          return;
        }

        if (onSelectVehicle) {
          const hitId = hitTestVehicle(sx, sy);
          onSelectVehicle(hitId);
        }
      }
    },
    [hitTestVehicle, onSelectVehicle, interactionTool, onMapAction, onSignalClick, sigPositions]
  );

  useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const pixelW = Math.floor(size.width * size.dpr);
    const pixelH = Math.floor(size.height * size.dpr);

    const canvas = canvasRef.current;
    if (canvas) {
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW;
        canvas.height = pixelH;
      }
      canvas.style.width = `${size.width}px`;
      canvas.style.height = `${size.height}px`;
    }

    if (!staticCanvasRef.current) staticCanvasRef.current = document.createElement('canvas');
    const off = staticCanvasRef.current;
    if (off.width !== pixelW || off.height !== pixelH) {
      off.width = pixelW;
      off.height = pixelH;
    }
    const ctx = off.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, pixelW, pixelH);
      drawStaticRoadLayer(
        ctx,
        size.width,
        size.height,
        size.dpr,
        zoom,
        showGrid,
        halfRoad,
        halfBox,
        config,
        compiledTopology,
        pan.x,
        pan.y
      );
      staticPanRef.current.x = pan.x;
      staticPanRef.current.y = pan.y;
    }
    drawFrameRef.current();
  }, [
    size,
    zoom,
    pan.x,
    pan.y,
    showGrid,
    halfRoad,
    halfBox,
    assetVer,
    compiledTopology,
    config.lanesPerDirection,
    config.laneWidth,
    config.roadLength,
    config.roadWidthPerDirection,
    config.motorBoxEnabled,
    config.hasMedian,
    config.leftTurnOnRed,
    config.yellowBoxEnabled,
    config.environment?.weather,
    config.environmentId,
    config.scenarioName,
    config.armNames?.north,
    config.armNames?.east,
    config.armNames?.south,
    config.armNames?.west,
    config.customTopology,
  ]);

  const drawFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const rawDt = lastFrameMsRef.current > 0 ? (nowMs - lastFrameMsRef.current) * 0.001 : 0.016;
    lastFrameMsRef.current = nowMs;
    const frameDt = Math.max(0, Math.min(0.05, Number.isFinite(rawDt) ? rawDt : 0.016));

    // Ide #5: True physics interpolation alpha (clamped [0, 1])
    const rawAlpha = physicsAlphaRef?.current ?? INTERP_ALPHA;
    const interpAlpha = rawAlpha < 0 ? 0 : rawAlpha > 1 ? 1 : Number.isFinite(rawAlpha) ? rawAlpha : INTERP_ALPHA;

    const { width, height, dpr } = size;
    const snap = snapshotRef.current;
    const { signal, vehicles, stats } = snap;
    const simTime = stats.simTime;

    // Ide #10: Step VFX particle/popup/shake system once per frame
    const vfx = vfxRef?.current ?? null;
    if (vfx) {
      vfx.step(frameDt);
    }
    const shake = vfx ? vfx.getShakeOffset() : { x: 0, y: 0 };

    // Ide #12: Smooth camera follow mode (exponential lerp toward followed vehicle)
    let curPanX = panRef.current.x;
    let curPanY = panRef.current.y;
    const baseVp = computeViewport(width, height, totalExtent, zoom, curPanX, curPanY);
    if (followVehicleId !== null && !dragRef.current.active) {
      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i];
        if (v.id === followVehicleId) {
          const fPose = poseScratchRef.current;
          writeInterpolatedPose(v, fPose, interpAlpha);
          const bounded = clampPan(
            -fPose.x * baseVp.pxPerMeter,
            -fPose.y * baseVp.pxPerMeter,
            width,
            height,
            zoom
          );
          const lerp = frameDt > 0 ? 1 - Math.exp(-6.5 * frameDt) : 1;
          const nextPanX = curPanX + (bounded.x - curPanX) * lerp;
          const nextPanY = curPanY + (bounded.y - curPanY) * lerp;
          curPanX = nextPanX;
          curPanY = nextPanY;
          panRef.current = { x: nextPanX, y: nextPanY };
          if (
            Math.abs(nextPanX - staticPanRef.current.x) > 0.75 ||
            Math.abs(nextPanY - staticPanRef.current.y) > 0.75
          ) {
            schedulePanUpdate({ x: nextPanX, y: nextPanY });
          }
          break;
        }
      }
    }

    const vp = computeViewport(width, height, totalExtent, zoom, curPanX, curPanY);
    const { cx, cy, pxPerMeter } = vp;
    const shakePxX = shake.x * pxPerMeter;
    const shakePxY = shake.y * pxPerMeter;

    ctx.save();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (staticCanvasRef.current) {
      const staticShiftX = (curPanX - staticPanRef.current.x + shakePxX) * dpr;
      const staticShiftY = (curPanY - staticPanRef.current.y + shakePxY) * dpr;
      if (Math.abs(staticShiftX) > 0.1 || Math.abs(staticShiftY) > 0.1) {
        ctx.fillStyle = '#EDF2E7';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(staticCanvasRef.current, staticShiftX, staticShiftY);
      } else {
        ctx.drawImage(staticCanvasRef.current, 0, 0);
      }
    }
    ctx.scale(dpr, dpr);

    const blinkOn = Math.floor(simTime * 2.5) % 2 === 0;
    const pulseWave = 0.5 + 0.5 * Math.sin(simTime * 6.0);
    const env = stats.environment;
    const headlightsOn = (env?.ambientDarkness ?? 0) > 0.1 || (env?.rainIntensity ?? 0) > 0.5;
    const rainSprayActive = (env?.rainIntensity ?? 0) > 0.15;
    const rainIntensity = env?.rainIntensity ?? 0;

    // Ide #12: Directional sun shadow vector from clockHour
    const sunShadow = shadowScratchRef.current;
    computeSunShadow(env?.clockHour ?? 10, sunShadow);

    // Initialize zero-GC skid mark ring buffer on demand
    if (!skidMarksRef.current) {
      skidMarksRef.current = createSkidRingBuffer();
    }
    const skidBuf = skidMarksRef.current;
    if (simTime < lastSkidSampleRef.current - 0.1) {
      // Simulation reset detected — clear ring buffer
      for (let i = 0; i < MAX_SKID_SEGMENTS; i++) {
        skidBuf[i].active = false;
      }
      skidCursorRef.current = 0;
      lastSkidSampleRef.current = -1;
      lastSmokeEmitRef.current = 0;
      lastExhaustEmitRef.current = 0;
    }

    // Ide #10: Lightweight tire smoke & heavy truck exhaust emission (rate-limited, zero-GC)
    const emitSmokeNow = vfx !== null && running && simTime - lastSmokeEmitRef.current >= 0.065;
    const emitExhaustNow = vfx !== null && running && simTime - lastExhaustEmitRef.current >= 0.22;
    if (emitSmokeNow) lastSmokeEmitRef.current = simTime;
    if (emitExhaustNow) lastExhaustEmitRef.current = simTime;

    // Record skid streaks periodically when hard braking or involved in incident
    if (simTime - lastSkidSampleRef.current >= SKID_SAMPLE_INTERVAL_SEC) {
      lastSkidSampleRef.current = simTime;
      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i];
        const skidding =
          (Boolean(v.brakingHard) && v.speed > 2.5) ||
          (v.inIncidentId !== undefined && v.speed > 0.4);
        if (!skidding) continue;
        const cosH = Math.cos(v.heading);
        const sinH = Math.sin(v.heading);
        const rearDist = v.length * 0.36;
        const segLen = Math.min(1.6, Math.max(0.45, v.speed * 0.085));
        const rx = v.x - cosH * rearDist;
        const ry = v.y - sinH * rearDist;
        if (v.vClass === 'motor') {
          const seg = skidBuf[skidCursorRef.current];
          skidCursorRef.current = (skidCursorRef.current + 1) % MAX_SKID_SEGMENTS;
          seg.x1 = rx;
          seg.y1 = ry;
          seg.x2 = rx - cosH * segLen;
          seg.y2 = ry - sinH * segLen;
          seg.birthTime = simTime;
          seg.active = true;
        } else {
          const trackHalf = v.width * 0.34;
          const px = -sinH * trackHalf;
          const py = cosH * trackHalf;
          const segL = skidBuf[skidCursorRef.current];
          skidCursorRef.current = (skidCursorRef.current + 1) % MAX_SKID_SEGMENTS;
          segL.x1 = rx + px;
          segL.y1 = ry + py;
          segL.x2 = rx + px - cosH * segLen;
          segL.y2 = ry + py - sinH * segLen;
          segL.birthTime = simTime;
          segL.active = true;

          const segR = skidBuf[skidCursorRef.current];
          skidCursorRef.current = (skidCursorRef.current + 1) % MAX_SKID_SEGMENTS;
          segR.x1 = rx - px;
          segR.y1 = ry - py;
          segR.x2 = rx - px - cosH * segLen;
          segR.y2 = ry - py - sinH * segLen;
          segR.birthTime = simTime;
          segR.active = true;
        }
      }
    }

    // Populate zero-GC vehicle lookup map when social vectors, inspector, or diagnostics need it
    const needMap =
      resolvedLayers.socialVectors || selectedVehicleId !== null || showDiagnostics;
    const vMap = vehicleMapRef.current;
    if (needMap) {
      vMap.clear();
      for (let i = 0; i < vehicles.length; i++) {
        vMap.set(vehicles[i].id, vehicles[i]);
      }
    }

    const pose = poseScratchRef.current;
    const targetPose = targetPoseScratchRef.current;

    // ================= WORLD SPACE PASS =================
    ctx.save();
    ctx.translate(cx + shakePxX, cy + shakePxY);
    ctx.scale(pxPerMeter, pxPerMeter);

    // 1. Ide #14: Geospatial Driver Friction Heatmap (on road layer, below vehicles)
    if (resolvedLayers.frictionHeatmap && snap.frictionGrid) {
      drawFrictionHeatmap(ctx, snap.frictionGrid, focusedArchetype);
    }

    // 1a. Ide #8: Inductive Detector Loops on every approach arm asphalt
    drawInductiveDetectorLoops(
      ctx,
      compiledTopology,
      signal.detectorLoops,
      pulseWave
    );

    // 1b. Ide #12: Fading tire skid marks on asphalt (below vehicles)
    drawSkidMarks(ctx, skidBuf, simTime);

    // 1b-2. Road surface micro-hazards (potholes, puddles, speed bumps)
    if (snap.microHazards && snap.microHazards.length > 0) {
      drawMicroHazards(ctx, snap.microHazards);
    }

    // 1c. Side Friction Zones (parked vehicles, user-placed roadwork cones)
    if (snap.sideFrictionZones && snap.sideFrictionZones.length > 0) {
      drawSideFrictionZones(ctx, snap.sideFrictionZones, blinkOn, sunShadow);
    }

    // 1d. Ide #9: Active Incident zones (hazard ring & skid halo under vehicles)
    if (snap.incidents && snap.incidents.length > 0) {
      drawIncidentGroundLayers(ctx, snap.incidents, pulseWave, blinkOn);
    }

    // 2. Vehicles + Sun Shadow + Articulated Trailer + Rain Spray + Lights/Strobes + Tactical Cues
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      writeInterpolatedPose(v, pose, interpAlpha);
      const isSelected = selectedVehicleId !== null && v.id === selectedVehicleId;
      const isPlayer =
        Boolean(v.isPlayerControlled) ||
        (playerVehicleId !== null && v.id === playerVehicleId);
      const dimmed =
        focusedArchetype !== null &&
        v.archetype !== focusedArchetype &&
        !isSelected &&
        !isPlayer;

      // Ide #10: Emit lightweight tire smoke on hard braking / high slip & heavy exhaust
      if (vfx) {
        if (emitSmokeNow && v.speed > 3.0 && ((v.slipRatio ?? 0) > 0.35 || v.brakingHard)) {
          const cosH = Math.cos(pose.heading);
          const sinH = Math.sin(pose.heading);
          const rx = pose.x - cosH * (v.length * 0.38);
          const ry = pose.y - sinH * (v.length * 0.38);
          vfx.spawnParticle(
            'smoke',
            rx,
            ry,
            -cosH * 0.8 + (Math.sin(simTime * 19 + v.id) * 0.55),
            -sinH * 0.8 + (Math.cos(simTime * 17 + v.id) * 0.55),
            v.vClass === 'motor' ? 0.2 : 0.3,
            0.48,
            '#CBD5E1'
          );
        } else if (emitExhaustNow && v.vClass === 'heavy' && v.speed > 1.2) {
          const cosH = Math.cos(pose.heading);
          const sinH = Math.sin(pose.heading);
          const rx = pose.x - cosH * (v.length * 0.46) - sinH * (v.width * 0.26);
          const ry = pose.y - sinH * (v.length * 0.46) + cosH * (v.width * 0.26);
          vfx.spawnParticle(
            'smoke',
            rx,
            ry,
            -cosH * 0.65,
            -sinH * 0.65,
            0.24,
            0.65,
            '#94A3B8'
          );
        }
      }

      if (rainSprayActive && v.speed > 3.5) {
        drawRainTireSpray(ctx, v, pose, simTime, rainIntensity, dimmed);
      }

      drawVehicle(
        ctx,
        v,
        pose,
        simTime,
        sunShadow,
        blinkOn,
        headlightsOn,
        pulseWave,
        resolvedLayers,
        dimmed,
        isPlayer
      );
    }

    // 2b. Ide #6: Pedestrians (top-down architectural figures above road/markings)
    if (snap.pedestrians && snap.pedestrians.length > 0) {
      drawPedestrians(ctx, snap.pedestrians, simTime, pulseWave, sunShadow);
    }

    if (snap.pakOgah && snap.pakOgah.active) {
      drawPakOgah(ctx, snap.pakOgah);
    }

    // 2c. Ide #9: Rising smoke/steam wisps for unresolved incidents (above vehicles)
    if (snap.incidents && snap.incidents.length > 0) {
      drawIncidentSmokePlumes(ctx, snap.incidents, simTime);
    }

    // 2d. Ide #10: World-space VFX particles (smoke, spray, sparks, debris, shockwave rings)
    if (vfx) {
      vfx.drawWorldVfx(ctx);
    }

    // 3. Ide #9, #10, #11: Pairwise Social Interaction Vectors Layer
    if (resolvedLayers.socialVectors) {
      drawSocialInteractionVectors(
        ctx,
        vehicles,
        vMap,
        pulseWave,
        focusedArchetype,
        selectedVehicleId,
        pose,
        targetPose,
        interpAlpha
      );
    }

    // 3b. Ide #12: Physics Diagnostics Blocker Lines (dashed rose vector to blockerId)
    if (showDiagnostics) {
      drawDiagnosticsBlockerLines(
        ctx,
        vehicles,
        vMap,
        selectedVehicleId,
        pose,
        targetPose,
        interpAlpha
      );
    }

    // 4. Ide #12: Selected Vehicle Target Reticle & Live Target Relation Vectors
    let selectedVehicleForHud: Vehicle | null = null;
    if (selectedVehicleId !== null) {
      const sel = vMap.get(selectedVehicleId);
      if (sel) {
        selectedVehicleForHud = sel;
        drawSelectedVehicleReticleAndLinks(
          ctx,
          sel,
          vMap,
          pulseWave,
          pose,
          targetPose,
          interpAlpha
        );
      }
    }

    // 5. Traffic Signals (all arms + optional Protected Right-Turn arrows + Countdown Progress Ring)
    const armColors: Record<string, SignalColor> = signal.multiPhase?.armColors ?? signal.armLights;
    const arrowColors: Record<string, SignalColor | undefined> =
      signal.multiPhase?.armRightArrowColors ?? {};
    const sigMode = signal.mode ?? 'auto';

    for (let i = 0; i < sigPositions.length; i++) {
      const sp = sigPositions[i];
      const color: SignalColor = armColors[sp.armId] ?? 'red';
      const rightArrowColor = arrowColors[sp.armId];
      const img = getLoadedAsset(SIGNAL_IMG[color]);
      const isHeldArm = sigMode === 'hold' && signal.holdArmId === sp.armId;

      if (interactionTool === 'signal') {
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 4.2 + pulseWave * 1.1, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(14, 165, 233, ${(0.45 + 0.35 * pulseWave).toFixed(2)})`;
        ctx.lineWidth = 0.32;
        ctx.setLineDash([0.7, 0.45]);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Ide #8: Crisp countdown progress ring around signal head
      const ringR = rightArrowColor ? 3.55 : 2.9;
      const ringCx = rightArrowColor ? sp.x + 1.0 : sp.x;
      ctx.beginPath();
      ctx.arc(ringCx, sp.y, ringR, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
      ctx.lineWidth = 0.34;
      ctx.stroke();

      if (isHeldArm) {
        ctx.beginPath();
        ctx.arc(ringCx, sp.y, ringR, 0, Math.PI * 2);
        ctx.strokeStyle = '#10B981';
        ctx.lineWidth = 0.4;
        ctx.stroke();
      } else if (sigMode === 'flash-yellow') {
        ctx.beginPath();
        ctx.arc(ringCx, sp.y, ringR, 0, Math.PI * 2);
        ctx.strokeStyle = blinkOn ? '#F59E0B' : 'rgba(245, 158, 11, 0.25)';
        ctx.lineWidth = 0.4;
        ctx.stroke();
      } else if (sigMode === 'all-red') {
        ctx.beginPath();
        ctx.arc(ringCx, sp.y, ringR, 0, Math.PI * 2);
        ctx.strokeStyle = '#F43F5E';
        ctx.lineWidth = 0.4;
        ctx.stroke();
      } else if (color !== 'red' || sp.armId === signal.activeArm) {
        let estTotal = Math.max(0.5, signal.phaseElapsed + signal.phaseRemaining);
        if (color === 'green') {
          const armGreen =
            config.armGreenDurations && sp.armId in config.armGreenDurations
              ? config.armGreenDurations[sp.armId as keyof NonNullable<SimConfig['armGreenDurations']>]
              : config.greenDuration;
          estTotal = Math.max(estTotal, armGreen || 1);
        } else if (color === 'yellow') {
          estTotal = Math.max(0.5, config.yellowDuration || estTotal);
        } else {
          estTotal = Math.max(0.5, config.allRedDuration || estTotal);
        }
        const frac = Math.max(0, Math.min(1, signal.phaseRemaining / estTotal));
        ctx.beginPath();
        ctx.arc(ringCx, sp.y, ringR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
        ctx.strokeStyle = SIGNAL_COLORS[color];
        ctx.lineWidth = 0.4;
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.lineCap = 'butt';
      }

      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.strokeStyle = isHeldArm ? '#10B981' : '#CBD5E1';
      ctx.lineWidth = isHeldArm ? 0.3 : 0.22;
      ctx.beginPath();
      ctx.roundRect(sp.x - 1.6, sp.y - 3.0, rightArrowColor ? 5.2 : 3.2, 6.0, 0.6);
      ctx.fill();
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(sp.x, sp.y, 2.2, 0, Math.PI * 2);
      ctx.fillStyle = `${SIGNAL_COLORS[color]}26`;
      ctx.fill();

      if (img) {
        ctx.drawImage(img, sp.x - 1.15, sp.y - 2.5, 2.3, 5.0);
      } else {
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 1.0, 0, Math.PI * 2);
        ctx.fillStyle = SIGNAL_COLORS[color];
        ctx.fill();
      }

      if (rightArrowColor) {
        const ax = sp.x + 2.4;
        ctx.beginPath();
        ctx.arc(ax, sp.y, 0.95, 0, Math.PI * 2);
        ctx.fillStyle = SIGNAL_COLORS[rightArrowColor];
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.font = '700 1.05px "Inter", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('↱', ax, sp.y + 0.05);
      }
    }
    ctx.restore();

    // ================= SCREEN SPACE PASS =================

    // Subtle dusk/night/storm ambient tint
    if (env && env.ambientDarkness > 0.01) {
      ctx.fillStyle = `rgba(15, 23, 42, ${env.ambientDarkness.toFixed(3)})`;
      ctx.fillRect(0, 0, width, height);
    }

    // Lightweight deterministic rain streak overlay (zero allocations, 60 FPS safe)
    if (env && env.rainIntensity > 0.05) {
      const dropCount = Math.round(env.rainIntensity * 95);
      ctx.save();
      ctx.strokeStyle = `rgba(226, 232, 240, ${(0.22 + env.rainIntensity * 0.26).toFixed(2)})`;
      ctx.lineWidth = env.rainIntensity > 0.6 ? 1.25 : 0.9;
      ctx.beginPath();
      const tShift = simTime * (340 + env.rainIntensity * 220);
      for (let i = 0; i < dropCount; i++) {
        const sx = ((i * 97.3 + tShift * 0.22) % (width + 40)) - 20;
        const sy = ((i * 53.7 + tShift) % (height + 40)) - 20;
        const len = 8 + env.rainIntensity * 12;
        ctx.moveTo(sx, sy);
        ctx.lineTo(sx - len * 0.24, sy + len);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Shared shaken viewport so screen-space pills, lock tags, and popups stay locked to vehicles during micro-shake
    const shakeVp: CanvasViewport =
      shakePxX !== 0 || shakePxY !== 0
        ? {
            width: vp.width,
            height: vp.height,
            cx: vp.cx + shakePxX,
            cy: vp.cy + shakePxY,
            pxPerMeter: vp.pxPerMeter,
            zoom: vp.zoom,
            panX: vp.panX + shakePxX,
            panY: vp.panY + shakePxY,
          }
        : vp;

    // Ide #2: Zoom-Adaptive Screen-Space Archetype Micro-Pills (replaces illegible 0.9px world text)
    if (resolvedLayers.identity) {
      drawScreenSpaceArchetypePills(
        ctx,
        shakeVp,
        vehicles,
        focusedArchetype,
        selectedVehicleId,
        pillPosBufRef.current,
        pose,
        interpAlpha
      );
    }

    // Ide #12: Tiny crisp diagnostics lock tag near selected vehicle
    if (showDiagnostics && selectedVehicleForHud) {
      drawSelectedLockTag(ctx, shakeVp, selectedVehicleForHud, pose, interpAlpha);
    }

    // Ide #10: Floating world-anchored VFX popups in crisp screen space
    if (vfx) {
      vfx.drawPopups(ctx, shakeVp);
    }

    // Signal mode micro-badges ('HOLD' / 'ALL-RED' / 'FLASH')
    if (sigMode !== 'auto') {
      ctx.font = '700 9.5px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let i = 0; i < sigPositions.length; i++) {
        const sp = sigPositions[i];
        let badgeText = '';
        let badgeColor = '#F59E0B';
        if (sigMode === 'hold' && signal.holdArmId === sp.armId) {
          badgeText = 'HOLD';
          badgeColor = '#10B981';
        } else if (sigMode === 'all-red') {
          badgeText = 'STOP';
          badgeColor = '#F43F5E';
        } else if (sigMode === 'flash-yellow') {
          badgeText = 'FLASH';
          badgeColor = '#F59E0B';
        }
        if (!badgeText) continue;
        const bx = cx + shakePxX + sp.x * pxPerMeter;
        const by =
          sp.outY < 0
            ? cy + shakePxY + sp.y * pxPerMeter - Math.max(18, 4.0 * pxPerMeter)
            : cy + shakePxY + sp.y * pxPerMeter + Math.max(16, 3.8 * pxPerMeter);
        const bw = ctx.measureText(badgeText).width + 10;
        ctx.fillStyle = '#0F172A';
        ctx.strokeStyle = badgeColor;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.roundRect(bx - bw * 0.5, by - 8, bw, 16, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = badgeColor;
        ctx.fillText(badgeText, bx, by + 0.5);
      }
    }

    // Countdown pills on all currently-green/yellow arms (when auto)
    const activeArmIds = sigPositions.filter((sp) => {
      const c = armColors[sp.armId] ?? 'red';
      const rc = arrowColors[sp.armId];
      return c !== 'red' || (rc !== undefined && rc !== 'red');
    });
    const badgeTargets =
      sigMode !== 'auto'
        ? []
        : activeArmIds.length > 0
          ? activeArmIds
          : sigPositions.filter((sp) => sp.armId === signal.activeArm).slice(0, 1);

    for (let i = 0; i < badgeTargets.length; i++) {
      const activeSig = badgeTargets[i];
      const sx = cx + shakePxX + activeSig.x * pxPerMeter;
      const sy =
        activeSig.outY < 0
          ? cy + shakePxY + activeSig.y * pxPerMeter - Math.max(18, 4.0 * pxPerMeter)
          : cy + shakePxY + activeSig.y * pxPerMeter + Math.max(16, 3.8 * pxPerMeter);
      const label = `${Math.ceil(Math.max(0, signal.phaseRemaining))}s`;
      ctx.font = '700 11px "JetBrains Mono", monospace';
      const tw = ctx.measureText(label).width + 10;
      ctx.fillStyle = '#0F172A';
      ctx.strokeStyle = SIGNAL_COLORS[signal.activeColor];
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(sx - tw / 2, sy - 8, tw, 17, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, sx, sy + 0.5);
    }

    const compassImg = getLoadedAsset('/assets/infra/compass-north.svg');
    if (compassImg) {
      ctx.drawImage(compassImg, width - 58, 14, 44, 44);
    } else {
      drawVectorCompassFallback(ctx, width - 36, 36);
    }

    const scaleMeters = [10, 5, 2, 1, 20, 50].find((m) => {
      const px = m * pxPerMeter;
      return px > 18 && px < 200;
    });
    if (scaleMeters !== undefined) {
      const barPx = scaleMeters * pxPerMeter;
      const bx = 16;
      const by = height - 18;
      ctx.strokeStyle = '#0F172A';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(bx, by - 4);
      ctx.lineTo(bx, by);
      ctx.lineTo(bx + barPx, by);
      ctx.lineTo(bx + barPx, by - 4);
      ctx.stroke();
      ctx.fillStyle = '#0F172A';
      ctx.font = '600 11px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(`${scaleMeters} m · LHT (ID)`, bx, by - 7);
    }
    ctx.restore();
  }, [
    size,
    zoom,
    pan.x,
    pan.y,
    totalExtent,
    sigPositions,
    snapshotRef,
    resolvedLayers,
    focusedArchetype,
    selectedVehicleId,
    showDiagnostics,
    interactionTool,
    compiledTopology,
    config.greenDuration,
    config.armGreenDurations,
    config.yellowDuration,
    config.allRedDuration,
    physicsAlphaRef,
    vfxRef,
    followVehicleId,
    playerVehicleId,
    running,
    schedulePanUpdate,
  ]);

  const drawFrameRef = useRef(drawFrame);
  drawFrameRef.current = drawFrame;

  useEffect(() => {
    if (!running) return;

    let rafId = 0;
    const tick = () => {
      drawFrameRef.current();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [running]);

  useEffect(() => {
    if (!running) {
      drawFrameRef.current();
    }
  }, [
    running,
    drawTick,
    zoom,
    pan.x,
    pan.y,
    showGrid,
    resolvedLayers,
    focusedArchetype,
    selectedVehicleId,
    showDiagnostics,
    interactionTool,
    size,
    assetVer,
    config,
    compiledTopology,
    drawFrame,
  ]);

  const isViewTransformed =
    Math.abs(pan.x) > 1 || Math.abs(pan.y) > 1 || Math.abs(zoom - 1) > 0.02;

  const liveSnap = uiSnapshot ?? snapshotRef.current;

  const canvasCursorClass = isDragging
    ? 'cursor-grabbing'
    : interactionTool && interactionTool !== 'select'
      ? 'cursor-crosshair'
      : 'cursor-grab';

  return (
    <div
      ref={containerRef}
      className="relative w-full h-full overflow-hidden bg-[#EDF2E7] rounded-lg border border-slate-200 select-none"
    >
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishPointer(e, false)}
        onPointerCancel={(e) => finishPointer(e, true)}
        className={`block w-full h-full touch-none ${canvasCursorClass}`}
        role="img"
        aria-label={
          config.scenarioName
            ? `Traffic intersection simulation: ${config.scenarioName}`
            : 'Traffic intersection simulation canvas'
        }
      />

      <MapHudOverlay
        config={config}
        compiledTopology={compiledTopology}
        liveSnap={liveSnap}
        resolvedLayers={resolvedLayers}
        focusedArchetype={focusedArchetype}
        onSelectArchetype={onSelectArchetype}
        selectedVehicleId={selectedVehicleId}
        onSelectVehicle={onSelectVehicle}
        showResetView={isViewTransformed}
        resetViewLabel={`${Math.round(zoom * 100)}%`}
        onResetView={handleResetView}
        showDiagnostics={showDiagnostics}
        followVehicleId={followVehicleId}
        onToggleFollowVehicle={onToggleFollowVehicle}
        playerVehicleId={playerVehicleId}
        onTogglePlayerDrive={onTogglePlayerDrive}
        onFlagVehicle={onFlagVehicle}
      />
    </div>
  );
});
