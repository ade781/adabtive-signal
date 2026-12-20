import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ARCHETYPE_TRAITS,
  MAP_OVERLAY_PRESETS,
} from '../engine/driverIntelligence';
import { getEffectiveRoadWidth } from '../engine/geometry';
import { CompiledTopology } from '../engine/topologyTypes';
import {
  DriverArchetype,
  FrictionHeatmapSnapshot,
  IncidentEvent,
  MapOverlayLayers,
  Pedestrian,
  SideFrictionZone,
  SignalColor,
  SimConfig,
  SimSnapshot,
  Vehicle,
} from '../engine/types';
import { getLoadedAsset, onAssetsLoaded, preloadSimulationAssets } from './assetLoader';
import { drawStaticRoadLayer } from './drawStaticRoad';
import { ARCHETYPE_COLORS, MapHudOverlay } from './MapHudOverlay';
import { getRoadworkTaperPoints } from '../engine/sideFrictionSystem';
import { VfxSystem } from './vfxSystem';
import {
  CanvasViewport,
  computeViewport,
  screenToWorld,
  worldToScreen,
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
}

interface SkidSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  birthTime: number;
  active: boolean;
}

interface RenderPose {
  x: number;
  y: number;
  heading: number;
}

interface SunShadow {
  x: number;
  y: number;
  alpha: number;
}

const MAX_SKID_SEGMENTS = 240;
const SKID_FADE_SEC = 4.0;
const SKID_SAMPLE_INTERVAL_SEC = 0.075;
const INTERP_ALPHA = 0.55;

const PED_SHIRT_COLORS = [
  '#3B82F6',
  '#10B981',
  '#F59E0B',
  '#EC4899',
  '#6366F1',
  '#0EA5E9',
  '#14B8A6',
  '#64748B',
] as const;

function createSkidRingBuffer(): SkidSegment[] {
  const buf: SkidSegment[] = new Array(MAX_SKID_SEGMENTS);
  for (let i = 0; i < MAX_SKID_SEGMENTS; i++) {
    buf[i] = { x1: 0, y1: 0, x2: 0, y2: 0, birthTime: -100, active: false };
  }
  return buf;
}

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

/**
 * Ide #2 / #5: Sub-frame pose interpolation (prevX, prevY, prevHeading -> x, y, heading)
 * with shortest-angle wraparound protection, teleport guard, and dynamic physics alpha.
 */
function writeInterpolatedPose(
  v: Vehicle,
  out: RenderPose,
  alpha = INTERP_ALPHA
): void {
  if (
    v.prevX !== undefined &&
    v.prevY !== undefined &&
    v.speed >= 0.08
  ) {
    const dx = v.x - v.prevX;
    const dy = v.y - v.prevY;
    if (dx * dx + dy * dy < 16.0) {
      const a = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
      out.x = v.prevX + dx * a;
      out.y = v.prevY + dy * a;
      if (v.prevHeading !== undefined) {
        let dH = v.heading - v.prevHeading;
        while (dH > Math.PI) dH -= Math.PI * 2;
        while (dH < -Math.PI) dH += Math.PI * 2;
        out.heading =
          Math.abs(dH) < 1.2 ? v.prevHeading + dH * a : v.heading;
      } else {
        out.heading = v.heading;
      }
      return;
    }
  }
  out.x = v.x;
  out.y = v.y;
  out.heading = v.heading;
}

const ARCHETYPE_CAPSULE_FILL: Record<DriverArchetype, string> = {
  defensive: 'rgba(16, 185, 129, 0.30)',
  commuter: 'rgba(14, 165, 233, 0.30)',
  hurried: 'rgba(244, 63, 94, 0.32)',
  courier: 'rgba(245, 158, 11, 0.32)',
  transit: 'rgba(99, 102, 241, 0.32)',
  logistics: 'rgba(71, 85, 105, 0.34)',
};

const ARCHETYPE_CAPSULE_STROKE: Record<DriverArchetype, string> = {
  defensive: 'rgba(16, 185, 129, 0.72)',
  commuter: 'rgba(14, 165, 233, 0.72)',
  hurried: 'rgba(244, 63, 94, 0.78)',
  courier: 'rgba(245, 158, 11, 0.78)',
  transit: 'rgba(99, 102, 241, 0.76)',
  logistics: 'rgba(100, 116, 139, 0.78)',
};

const HEATMAP_OUTER_COLORS = [
  'rgba(251, 191, 36, 0.12)',
  'rgba(245, 158, 11, 0.16)',
  'rgba(249, 115, 22, 0.20)',
  'rgba(244, 63, 94, 0.24)',
  'rgba(225, 29, 72, 0.28)',
] as const;

const HEATMAP_INNER_COLORS = [
  'rgba(251, 191, 36, 0.22)',
  'rgba(245, 158, 11, 0.28)',
  'rgba(249, 115, 22, 0.34)',
  'rgba(244, 63, 94, 0.40)',
  'rgba(225, 29, 72, 0.46)',
] as const;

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

    // 1c. Ide #7: Side Friction Zones (angkot-stop, parked, roadwork)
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
      />
    </div>
  );
});

function drawVectorCompassFallback(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, 18, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.fill();
  ctx.strokeStyle = '#CBD5E1';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx, cy - 13);
  ctx.lineTo(cx - 4.5, cy - 5);
  ctx.lineTo(cx + 4.5, cy - 5);
  ctx.closePath();
  ctx.fillStyle = '#EF4444';
  ctx.fill();

  ctx.fillStyle = '#0F172A';
  ctx.font = '700 11px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('N', cx, cy + 5);
  ctx.restore();
}

/**
 * Ide #14: Zero-GC, zero-shadowBlur Geospatial Driver Friction Heatmap.
 */
function drawFrictionHeatmap(
  ctx: CanvasRenderingContext2D,
  grid: FrictionHeatmapSnapshot,
  focusedArchetype: DriverArchetype | null
): void {
  const cells = focusedArchetype ? grid.byArchetype[focusedArchetype] : grid.total;
  if (!cells || cells.length === 0) return;

  const n = grid.gridSize;
  const extent = grid.extentMeters;
  const cellSize = (2 * extent) / n;

  let peak = focusedArchetype ? 0.8 : Math.max(1.2, grid.maxVal);
  if (focusedArchetype) {
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] > peak) peak = cells[i];
    }
  }

  const outerR = cellSize * 0.92;
  const innerR = cellSize * 0.52;

  for (let gy = 0; gy < n; gy++) {
    const rowOff = gy * n;
    const wy = -extent + (gy + 0.5) * cellSize;
    for (let gx = 0; gx < n; gx++) {
      const val = cells[rowOff + gx];
      if (val < 0.06) continue;
      const norm = Math.min(1, val / peak);
      const bucket = Math.min(4, Math.floor(norm * 4.99));
      const wx = -extent + (gx + 0.5) * cellSize;

      ctx.fillStyle = HEATMAP_OUTER_COLORS[bucket];
      ctx.beginPath();
      ctx.arc(wx, wy, outerR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = HEATMAP_INNER_COLORS[bucket];
      ctx.beginPath();
      ctx.arc(wx, wy, innerR, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

/**
 * Ide #12: Renders fading dark tire skid streaks from the pre-allocated ring buffer.
 */
function drawSkidMarks(
  ctx: CanvasRenderingContext2D,
  skidBuf: SkidSegment[],
  simTime: number
): void {
  ctx.save();
  ctx.lineWidth = 0.22;
  ctx.lineCap = 'round';
  for (let i = 0; i < MAX_SKID_SEGMENTS; i++) {
    const seg = skidBuf[i];
    if (!seg.active) continue;
    const age = simTime - seg.birthTime;
    if (age < 0 || age > SKID_FADE_SEC) {
      seg.active = false;
      continue;
    }
    const alpha = (1 - age / SKID_FADE_SEC) * 0.34;
    ctx.strokeStyle = `rgba(15, 23, 42, ${alpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.moveTo(seg.x1, seg.y1);
    ctx.lineTo(seg.x2, seg.y2);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Ide #12: Faint white translucent tire water-spray droplets behind fast vehicles in rain.
 */
function drawRainTireSpray(
  ctx: CanvasRenderingContext2D,
  v: Vehicle,
  pose: RenderPose,
  simTime: number,
  rainIntensity: number,
  dimmed: boolean
): void {
  ctx.save();
  if (dimmed) ctx.globalAlpha = 0.22;
  ctx.translate(pose.x, pose.y);
  ctx.rotate(pose.heading + Math.PI / 2);

  const halfL = v.length * 0.5;
  const trackX = v.vClass === 'motor' ? 0 : v.width * 0.34;
  const speedNorm = Math.min(1, (v.speed - 3.0) / 10.0);
  const sprayAlpha = (0.14 + rainIntensity * 0.2 + speedNorm * 0.14);
  const baseLen = 0.75 + speedNorm * 1.4;

  ctx.fillStyle = `rgba(241, 245, 249, ${sprayAlpha.toFixed(2)})`;
  const phase = (simTime * 14 + v.id * 1.37) % 1;
  const sideCount = v.vClass === 'motor' ? 1 : 2;
  for (let s = 0; s < sideCount; s++) {
    const sx = sideCount === 1 ? 0 : s === 0 ? -trackX : trackX;
    for (let k = 0; k < 3; k++) {
      const f = ((k / 3) + phase) % 1;
      const spread = (k - 1) * 0.16 + (s === 0 ? -0.05 : 0.05);
      const dy = halfL + 0.1 + f * baseLen;
      const r = (0.12 + f * 0.19) * (v.vClass === 'motor' ? 0.8 : 1.0);
      ctx.beginPath();
      ctx.arc(sx + spread * f, dy, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

/**
 * Ide #8: Inductive Detector Loops on every approach arm asphalt.
 * Near loop: 0..8m upstream of stop line; Far loop: 25..40m upstream of stop line.
 * Pulses emerald/cyan when vehicle presence activates the loop.
 */
function drawInductiveDetectorLoops(
  ctx: CanvasRenderingContext2D,
  compiledTopology: CompiledTopology,
  detectorLoops: SimSnapshot['signal']['detectorLoops'],
  pulseWave: number
): void {
  const armOrder = compiledTopology.armOrder;
  for (let i = 0; i < armOrder.length; i++) {
    const armId = armOrder[i];
    const arm = compiledTopology.armsById[armId];
    if (!arm) continue;

    const state = detectorLoops?.[armId];
    const nearActive = Boolean(state?.near);
    const farActive = Boolean(state?.far);
    const occupancy = Math.max(0, Math.min(1, state?.occupancy ?? 0));

    const latCenter = arm.halfMedian + arm.inWidth * 0.5;
    const loopWidth = Math.max(1.8, arm.inWidth - 0.5);
    const rot = Math.atan2(arm.inDir.y, arm.inDir.x) + Math.PI / 2;

    // Helper to draw a single recessed / glowing inductive loop rectangle
    const drawLoop = (
      distStart: number,
      distEnd: number,
      active: boolean,
      activeRgb: string,
      activeHex: string,
      showOccBar: boolean
    ) => {
      if (distEnd <= distStart + 1.0 || arm.def.length < distStart + 2.0) return;
      const clampedEnd = Math.min(distEnd, arm.def.length - 1.5);
      const len = clampedEnd - distStart;
      if (len < 1.5) return;
      const distMid = distStart + len * 0.5;
      const alongOut = arm.setback + distMid;
      const wx = arm.outDir.x * alongOut + arm.inLeftNormal.x * latCenter;
      const wy = arm.outDir.y * alongOut + arm.inLeftNormal.y * latCenter;
      const hw = loopWidth * 0.5;
      const hl = len * 0.5;

      ctx.save();
      ctx.translate(wx, wy);
      ctx.rotate(rot);

      if (active) {
        ctx.fillStyle = `rgba(${activeRgb}, ${(0.12 + 0.14 * pulseWave).toFixed(3)})`;
        ctx.strokeStyle = activeHex;
        ctx.lineWidth = 0.22;
      } else {
        ctx.fillStyle = 'rgba(15, 23, 42, 0.05)';
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.34)';
        ctx.lineWidth = 0.12;
      }

      ctx.beginPath();
      ctx.roundRect(-hw, -hl, loopWidth, len, 0.35);
      ctx.fill();
      ctx.stroke();

      // Inner wire coil echo
      ctx.strokeStyle = active
        ? `rgba(${activeRgb}, ${(0.45 + 0.35 * pulseWave).toFixed(3)})`
        : 'rgba(100, 116, 139, 0.2)';
      ctx.lineWidth = 0.08;
      ctx.setLineDash([0.55, 0.35]);
      ctx.beginPath();
      ctx.roundRect(-hw + 0.35, -hl + 0.35, Math.max(0.6, loopWidth - 0.7), Math.max(0.6, len - 0.7), 0.2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Tiny occupancy micro-bar on curb edge of near loop
      if (showOccBar && occupancy > 0.04) {
        const barH = len * occupancy;
        ctx.fillStyle = activeHex;
        ctx.fillRect(hw + 0.14, hl - barH, 0.22, barH);
      }

      ctx.restore();
    };

    // Near loop: 0..8m upstream of stop line (emerald)
    drawLoop(0.3, 7.7, nearActive, '16, 185, 129', '#10B981', true);
    // Far loop: 25..40m upstream of stop line (cyan)
    drawLoop(25.0, 40.0, farActive, '6, 182, 212', '#06B6D4', false);
  }
}

/**
 * Ide #7: Side Friction Zones — angkot ngetem stops, parked cars, and roadwork barricades.
 */
function drawSideFrictionZones(
  ctx: CanvasRenderingContext2D,
  zones: SideFrictionZone[],
  blinkOn: boolean,
  sunShadow: SunShadow
): void {
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    const hw = Math.max(0.9, z.width * 0.5);
    const hl = Math.max(1.5, z.length * 0.5);

    // Ide #7: Render roadwork diagonal cone taper in world space
    if (z.kind === 'roadwork') {
      const taperPts = getRoadworkTaperPoints(z);
      if (taperPts.length >= 2) {
        ctx.save();
        ctx.strokeStyle = 'rgba(234, 88, 12, 0.72)';
        ctx.lineWidth = 0.15;
        ctx.setLineDash([0.45, 0.32]);
        ctx.beginPath();
        ctx.moveTo(taperPts[0].x, taperPts[0].y);
        for (let k = 1; k < taperPts.length; k++) {
          ctx.lineTo(taperPts[k].x, taperPts[k].y);
        }
        ctx.stroke();
        ctx.setLineDash([]);

        for (let k = 0; k < taperPts.length; k++) {
          const pt = taperPts[k];
          ctx.fillStyle = '#F97316';
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 0.28, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#FFFFFF';
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 0.12, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    ctx.save();
    ctx.translate(z.x, z.y);
    ctx.rotate(z.heading + Math.PI / 2);

    if (z.kind === 'angkot-stop') {
      const isBoarding = z.phase === 'boarding';
      const showHazard = z.hazardBlink !== undefined ? z.hazardBlink : blinkOn;

      // Amber-dashed curb bay (intensified during boarding)
      ctx.fillStyle = isBoarding ? 'rgba(245, 158, 11, 0.24)' : 'rgba(245, 158, 11, 0.14)';
      ctx.strokeStyle = isBoarding ? '#D97706' : '#F59E0B';
      ctx.lineWidth = isBoarding ? 0.22 : 0.16;
      ctx.setLineDash([0.55, 0.35]);
      ctx.beginPath();
      ctx.roundRect(-hw - 0.3, -hl - 0.35, z.width + 0.6, z.length + 0.7, 0.4);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);

      // Subtle boarding passenger dots along curb side
      if (isBoarding) {
        const curbX = -hw - 0.45;
        ctx.fillStyle = '#FEF3C7';
        ctx.strokeStyle = '#92400E';
        ctx.lineWidth = 0.06;
        for (let p = -1; p <= 1; p++) {
          ctx.beginPath();
          ctx.arc(curbX, p * 0.75, 0.17, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }

      // Shadow
      ctx.fillStyle = `rgba(15, 23, 42, ${sunShadow.alpha.toFixed(2)})`;
      ctx.beginPath();
      ctx.roundRect(-hw * 0.82 + sunShadow.x * 0.7, -hl * 0.86 + sunShadow.y * 0.7, hw * 1.64, hl * 1.72, 0.35);
      ctx.fill();

      // Compact stopped angkot/microbus body
      ctx.fillStyle = '#0EA5E9';
      ctx.strokeStyle = '#0C4A6E';
      ctx.lineWidth = 0.12;
      ctx.beginPath();
      ctx.roundRect(-hw * 0.78, -hl * 0.84, hw * 1.56, hl * 1.68, 0.35);
      ctx.fill();
      ctx.stroke();

      // Roof cabin tint + front windshield
      ctx.fillStyle = '#E0F2FE';
      ctx.beginPath();
      ctx.roundRect(-hw * 0.56, -hl * 0.55, hw * 1.12, hl * 1.18, 0.22);
      ctx.fill();
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(-hw * 0.56, -hl * 0.68, hw * 1.12, hl * 0.18);

      // Pulsing amber corner hazard lights driven by z.hazardBlink
      if (showHazard) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.34)';
        ctx.beginPath();
        ctx.arc(-hw * 0.62, -hl * 0.76, 0.42, 0, Math.PI * 2);
        ctx.arc(hw * 0.62, -hl * 0.76, 0.42, 0, Math.PI * 2);
        ctx.arc(-hw * 0.62, hl * 0.76, 0.42, 0, Math.PI * 2);
        ctx.arc(hw * 0.62, hl * 0.76, 0.42, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#F59E0B';
        ctx.beginPath();
        ctx.arc(-hw * 0.62, -hl * 0.76, 0.18, 0, Math.PI * 2);
        ctx.arc(hw * 0.62, -hl * 0.76, 0.18, 0, Math.PI * 2);
        ctx.arc(-hw * 0.62, hl * 0.76, 0.18, 0, Math.PI * 2);
        ctx.arc(hw * 0.62, hl * 0.76, 0.18, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (z.kind === 'parked') {
      // Subtle slate bay
      ctx.fillStyle = 'rgba(100, 116, 139, 0.12)';
      ctx.strokeStyle = 'rgba(71, 85, 105, 0.65)';
      ctx.lineWidth = 0.12;
      ctx.setLineDash([0.45, 0.35]);
      ctx.beginPath();
      ctx.roundRect(-hw - 0.2, -hl - 0.25, z.width + 0.4, z.length + 0.5, 0.3);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);

      // Ground shadow
      ctx.fillStyle = `rgba(15, 23, 42, ${(sunShadow.alpha * 0.9).toFixed(2)})`;
      ctx.beginPath();
      ctx.roundRect(-hw * 0.78 + sunShadow.x * 0.6, -hl * 0.8 + sunShadow.y * 0.6, hw * 1.56, hl * 1.6, 0.32);
      ctx.fill();

      // Parked slate car box
      ctx.fillStyle = '#64748B';
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 0.11;
      ctx.beginPath();
      ctx.roundRect(-hw * 0.76, -hl * 0.8, hw * 1.52, hl * 1.6, 0.32);
      ctx.fill();
      ctx.stroke();

      // Windshield & rear glass
      ctx.fillStyle = '#CBD5E1';
      ctx.fillRect(-hw * 0.52, -hl * 0.42, hw * 1.04, hl * 0.8);
      ctx.fillStyle = '#1E293B';
      ctx.fillRect(-hw * 0.54, -hl * 0.56, hw * 1.08, hl * 0.16);

      // Subtle hazard dots
      if (blinkOn) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.9)';
        ctx.beginPath();
        ctx.arc(-hw * 0.58, hl * 0.72, 0.13, 0, Math.PI * 2);
        ctx.arc(hw * 0.58, hl * 0.72, 0.13, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      // 'roadwork': orange-white striped barricade + traffic cones + label
      ctx.fillStyle = 'rgba(249, 115, 22, 0.16)';
      ctx.strokeStyle = '#EA580C';
      ctx.lineWidth = 0.16;
      ctx.setLineDash([0.5, 0.35]);
      ctx.beginPath();
      ctx.roundRect(-hw - 0.25, -hl - 0.25, z.width + 0.5, z.length + 0.5, 0.28);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);

      // Striped barricade slab
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(-hw * 0.84, -hl * 0.76, hw * 1.68, hl * 1.52, 0.18);
      ctx.clip();
      ctx.fillStyle = '#F97316';
      ctx.fillRect(-hw, -hl, hw * 2, hl * 2);
      ctx.fillStyle = '#FFFFFF';
      for (let sy = -hl - hw; sy < hl + hw; sy += 0.95) {
        ctx.beginPath();
        ctx.moveTo(-hw, sy);
        ctx.lineTo(hw, sy + 0.65);
        ctx.lineTo(hw, sy + 1.08);
        ctx.lineTo(-hw, sy + 0.43);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();

      ctx.strokeStyle = '#9A3412';
      ctx.lineWidth = 0.12;
      ctx.beginPath();
      ctx.roundRect(-hw * 0.84, -hl * 0.76, hw * 1.68, hl * 1.52, 0.18);
      ctx.stroke();

      // Traffic cones at corners
      const cxOff = hw * 0.92;
      const cyOff = hl * 0.88;
      for (const sx of [-cxOff, cxOff]) {
        for (const sy of [-cyOff, cyOff]) {
          ctx.fillStyle = '#F97316';
          ctx.beginPath();
          ctx.arc(sx, sy, 0.26, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#FFFFFF';
          ctx.beginPath();
          ctx.arc(sx, sy, 0.11, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.restore();

    // Upright compact label for roadwork + GO/STOP flagman badge
    if (z.kind === 'roadwork') {
      const label = z.label || 'Galian Jalan';
      ctx.save();
      ctx.font = '700 0.78px "Inter", sans-serif';
      const tw = ctx.measureText(label).width + 0.65;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
      ctx.beginPath();
      ctx.roundRect(z.x - tw * 0.5, z.y - 0.55, tw, 1.1, 0.25);
      ctx.fill();
      ctx.fillStyle = '#FDBA74';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, z.x, z.y + 0.02);

      // Small circular GO / STOP flagman indicator next to roadwork zone
      if (z.flagmanState) {
        const isGo = z.flagmanState === 'go';
        const fx = Math.cos(z.heading);
        const fy = Math.sin(z.heading);
        const lx = fy;
        const ly = -fx;
        const flagX = z.x - fx * (hl + 0.85) - lx * (hw + 0.65);
        const flagY = z.y - fy * (hl + 0.85) - ly * (hw + 0.65);

        ctx.fillStyle = isGo ? '#10B981' : '#F43F5E';
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 0.14;
        ctx.beginPath();
        ctx.arc(flagX, flagY, 0.78, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = '#FFFFFF';
        ctx.font = '800 0.52px "JetBrains Mono", monospace';
        ctx.fillText(isGo ? 'GO' : 'STOP', flagX, flagY + 0.03);
      }
      ctx.restore();
    }
  }
}

/**
 * Ide #9: Active Incident ground layers (dark skid halo & flashing double-hazard perimeter ring).
 */
function drawIncidentGroundLayers(
  ctx: CanvasRenderingContext2D,
  incidents: IncidentEvent[],
  pulseWave: number,
  blinkOn: boolean
): void {
  for (let i = 0; i < incidents.length; i++) {
    const inc = incidents[i];
    if (inc.resolved) continue;
    const baseR = Math.max(2.2, inc.radius);

    ctx.save();
    ctx.translate(inc.x, inc.y);

    // Dark skid halo around incident
    ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
    ctx.beginPath();
    ctx.arc(0, 0, baseR * 0.85, 0, Math.PI * 2);
    ctx.fill();

    // Inner amber flashing ring
    ctx.strokeStyle = blinkOn ? 'rgba(245, 158, 11, 0.92)' : 'rgba(244, 63, 94, 0.72)';
    ctx.lineWidth = 0.22;
    ctx.setLineDash([0.65, 0.4]);
    ctx.beginPath();
    ctx.arc(0, 0, baseR + 0.35, 0, Math.PI * 2);
    ctx.stroke();

    // Outer pulsing hazard ring
    ctx.setLineDash([]);
    ctx.strokeStyle = `rgba(245, 158, 11, ${(0.22 + 0.32 * pulseWave).toFixed(2)})`;
    ctx.lineWidth = 0.16;
    ctx.beginPath();
    ctx.arc(0, 0, baseR + 0.9 + pulseWave * 0.75, 0, Math.PI * 2);
    ctx.stroke();

    ctx.restore();
  }
}

/**
 * Ide #9: Rising translucent smoke/steam circles above unresolved incidents.
 */
function drawIncidentSmokePlumes(
  ctx: CanvasRenderingContext2D,
  incidents: IncidentEvent[],
  simTime: number
): void {
  for (let i = 0; i < incidents.length; i++) {
    const inc = incidents[i];
    if (inc.resolved) continue;
    ctx.save();
    for (let k = 0; k < 4; k++) {
      const life = ((simTime * 0.45 + k * 0.25 + inc.id * 0.17) % 1);
      const driftX = Math.sin(simTime * 1.4 + k * 2.1 + inc.id) * 0.45 * life + life * 0.65;
      const driftY = -life * 2.4;
      const r = 0.38 + life * 0.85;
      const alpha = (1 - life) * (inc.severity === 'fender-bender' ? 0.3 : 0.22);
      ctx.fillStyle =
        inc.severity === 'fender-bender'
          ? `rgba(71, 85, 105, ${alpha.toFixed(3)})`
          : `rgba(226, 232, 240, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(inc.x + driftX, inc.y + driftY, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}

/**
 * Ide #6: Architectural top-down pedestrians (head + shoulder pill, amber ring if jaywalking, stride bob).
 */
function drawPedestrians(
  ctx: CanvasRenderingContext2D,
  pedestrians: Pedestrian[],
  simTime: number,
  pulseWave: number,
  sunShadow: SunShadow
): void {
  for (let i = 0; i < pedestrians.length; i++) {
    const p = pedestrians[i];
    if (p.state === 'done') continue;

    const bob = p.state === 'crossing' ? Math.sin(simTime * 11 + p.id * 1.7) * 0.08 : 0;
    const shirt = PED_SHIRT_COLORS[Math.abs(p.id) % PED_SHIRT_COLORS.length];

    ctx.save();
    ctx.translate(p.x, p.y);

    // Amber alert ring when jaywalking
    if (p.isJaywalking) {
      ctx.strokeStyle = `rgba(245, 158, 11, ${(0.55 + 0.38 * pulseWave).toFixed(2)})`;
      ctx.lineWidth = 0.14;
      ctx.beginPath();
      ctx.arc(0, 0, 0.72 + pulseWave * 0.18, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Tiny ground shadow
    ctx.fillStyle = `rgba(15, 23, 42, ${(sunShadow.alpha * 0.9).toFixed(2)})`;
    ctx.beginPath();
    ctx.ellipse(sunShadow.x * 0.45, sunShadow.y * 0.45, 0.36, 0.24, p.heading + Math.PI / 2, 0, Math.PI * 2);
    ctx.fill();

    ctx.rotate(p.heading + Math.PI / 2);

    // Subtle alternating stride sway
    ctx.fillStyle = '#1E293B';
    ctx.beginPath();
    ctx.arc(-0.14, bob * 1.4, 0.1, 0, Math.PI * 2);
    ctx.arc(0.14, -bob * 1.4, 0.1, 0, Math.PI * 2);
    ctx.fill();

    // Shoulder pill
    ctx.fillStyle = shirt;
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.65)';
    ctx.lineWidth = 0.07;
    ctx.beginPath();
    ctx.roundRect(-0.34, -0.18 + bob * 0.2, 0.68, 0.36, 0.18);
    ctx.fill();
    ctx.stroke();

    // Head circle
    ctx.fillStyle = '#FDE68A';
    ctx.beginPath();
    ctx.arc(0, -0.02 + bob * 0.15, 0.19, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Dark hair/cap top accent
    ctx.fillStyle = '#1E293B';
    ctx.beginPath();
    ctx.arc(0, 0.02 + bob * 0.15, 0.14, 0, Math.PI);
    ctx.fill();

    ctx.restore();
  }
}

/**
 * Ide #12: Physics diagnostics dashed rose vector lines pointing stopped vehicles to their blockerId.
 */
function drawDiagnosticsBlockerLines(
  ctx: CanvasRenderingContext2D,
  vehicles: Vehicle[],
  vMap: Map<number, Vehicle>,
  selectedVehicleId: number | null,
  pose: RenderPose,
  targetPose: RenderPose,
  interpAlpha: number
): void {
  ctx.save();
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (v.blockerId === undefined) continue;
    const isSelected = selectedVehicleId !== null && v.id === selectedVehicleId;
    if (!isSelected && v.speed >= 0.8) continue;
    const blocker = vMap.get(v.blockerId);
    if (!blocker || blocker.id === v.id) continue;

    writeInterpolatedPose(v, pose, interpAlpha);
    writeInterpolatedPose(blocker, targetPose, interpAlpha);
    const dx = targetPose.x - pose.x;
    const dy = targetPose.y - pose.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.4 || dist > 65) continue;

    ctx.strokeStyle = isSelected ? '#F43F5E' : 'rgba(244, 63, 94, 0.55)';
    ctx.lineWidth = isSelected ? 0.24 : 0.14;
    ctx.setLineDash([0.5, 0.35]);
    ctx.beginPath();
    ctx.moveTo(pose.x, pose.y);
    ctx.lineTo(targetPose.x, targetPose.y);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = isSelected ? '#F43F5E' : 'rgba(244, 63, 94, 0.72)';
    ctx.beginPath();
    ctx.arc(targetPose.x, targetPose.y, isSelected ? 0.34 : 0.2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/**
 * Ide #12: Crisp screen-space physics lockReason tag near the selected vehicle.
 */
function drawSelectedLockTag(
  ctx: CanvasRenderingContext2D,
  vp: CanvasViewport,
  sel: Vehicle,
  pose: RenderPose,
  interpAlpha: number
): void {
  const hasLock = Boolean(sel.lockReason) || sel.blockerId !== undefined;
  if (!hasLock) return;
  writeInterpolatedPose(sel, pose, interpAlpha);
  const pt = worldToScreen(vp, pose.x, pose.y);
  const parts: string[] = [];
  if (sel.lockReason) parts.push(sel.lockReason);
  if (sel.blockerId !== undefined) parts.push(`#${sel.blockerId}`);
  const text = `LOCK: ${parts.join(' · ')}`;

  ctx.save();
  ctx.font = '700 9.5px "JetBrains Mono", monospace';
  const tw = ctx.measureText(text).width + 10;
  const footprintPx = Math.max(sel.length, sel.width) * 0.5 * vp.pxPerMeter;
  const tx = pt.x;
  const ty = pt.y + Math.min(30, Math.max(14, footprintPx + 11));
  ctx.fillStyle = 'rgba(136, 19, 55, 0.94)';
  ctx.strokeStyle = '#FB7185';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.roundRect(tx - tw * 0.5, ty - 8, tw, 16, 4);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#FFE4E6';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, tx, ty + 0.5);
  ctx.restore();
}

/**
 * Ide #1, #3, #4, #5–#8, #12: Draws a single vehicle with directional sun shadow,
 * articulated heavy trailer & hitch coupler, motorcycle lean scale, emergency strobe,
 * under-chassis archetype capsule, lights/blinkers, tactical cues, and emotion/caution bars.
 * Strictly zero ctx.shadowBlur for locked 60 FPS on 100+ vehicles.
 */
function drawVehicle(
  ctx: CanvasRenderingContext2D,
  v: Vehicle,
  pose: RenderPose,
  simTime: number,
  sunShadow: SunShadow,
  blinkOn: boolean,
  headlightsOn: boolean,
  pulseWave: number,
  layers: MapOverlayLayers,
  dimmed: boolean,
  isPlayer = false
): void {
  const halfW = v.width * 0.5;
  const halfL = v.length * 0.5;

  // 0a-player. Ide #10: Crisp emerald/cyan highlight ring for player-controlled vehicle
  if (isPlayer) {
    const pr = Math.max(halfW, halfL) + 0.85 + pulseWave * 0.35;
    ctx.save();
    ctx.translate(pose.x, pose.y);
    ctx.strokeStyle = 'rgba(16, 185, 129, 0.92)';
    ctx.lineWidth = 0.28;
    ctx.beginPath();
    ctx.arc(0, 0, pr, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = `rgba(6, 182, 212, ${(0.45 + 0.38 * pulseWave).toFixed(2)})`;
    ctx.lineWidth = 0.16;
    ctx.beginPath();
    ctx.arc(0, 0, pr + 0.45, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // 0a. Ide #5: Articulated heavy trailer & dark hitch coupler (drawn in world space below cab)
  if (
    v.trailerX !== undefined &&
    v.trailerY !== undefined &&
    v.trailerHeading !== undefined &&
    v.trailerLength !== undefined &&
    v.trailerLength > 0.5
  ) {
    const tLen = v.trailerLength;
    const tHalfL = tLen * 0.5;
    const tHalfW = halfW * 0.96;

    const cabRearX = pose.x - Math.cos(pose.heading) * (halfL * 0.88);
    const cabRearY = pose.y - Math.sin(pose.heading) * (halfL * 0.88);
    const trailerFrontX = v.trailerX + Math.cos(v.trailerHeading) * (tHalfL * 0.92);
    const trailerFrontY = v.trailerY + Math.sin(v.trailerHeading) * (tHalfL * 0.92);

    ctx.save();
    if (dimmed) ctx.globalAlpha = 0.22;

    // Hitch coupler bar connecting cab rear to trailer front
    ctx.strokeStyle = '#1E293B';
    ctx.lineWidth = Math.max(0.28, v.width * 0.14);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cabRearX, cabRearY);
    ctx.lineTo(trailerFrontX, trailerFrontY);
    ctx.stroke();

    // Hitch pin dot
    ctx.fillStyle = '#94A3B8';
    ctx.beginPath();
    ctx.arc(cabRearX, cabRearY, 0.16, 0, Math.PI * 2);
    ctx.fill();

    // Trailer sun shadow (world space offset so direction stays true to sun!)
    ctx.save();
    ctx.translate(v.trailerX + sunShadow.x, v.trailerY + sunShadow.y);
    ctx.rotate(v.trailerHeading + Math.PI / 2);
    ctx.fillStyle = `rgba(15, 23, 42, ${sunShadow.alpha.toFixed(2)})`;
    ctx.beginPath();
    ctx.roundRect(-tHalfW, -tHalfL, tHalfW * 2, tLen, 0.28);
    ctx.fill();
    ctx.restore();

    // Trailer body at its own world pose
    ctx.save();
    ctx.translate(v.trailerX, v.trailerY);
    ctx.rotate(v.trailerHeading + Math.PI / 2);

    ctx.fillStyle = '#E2E8F0';
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 0.14;
    ctx.beginPath();
    ctx.roundRect(-tHalfW, -tHalfL, tHalfW * 2, tLen, 0.25);
    ctx.fill();
    ctx.stroke();

    // Container roof ribs
    ctx.strokeStyle = 'rgba(100, 116, 139, 0.45)';
    ctx.lineWidth = 0.08;
    const ribStep = Math.max(0.75, tLen / 6);
    for (let ry = -tHalfL + ribStep; ry < tHalfL - 0.35; ry += ribStep) {
      ctx.beginPath();
      ctx.moveTo(-tHalfW + 0.16, ry);
      ctx.lineTo(tHalfW - 0.16, ry);
      ctx.stroke();
    }

    // Rear amber/red reflectors + brake bars
    if (v.brakingHard) {
      ctx.fillStyle = '#FF1E42';
      ctx.fillRect(-tHalfW + 0.14, tHalfL - 0.24, tHalfW * 0.52, 0.2);
      ctx.fillRect(tHalfW - 0.14 - tHalfW * 0.52, tHalfL - 0.24, tHalfW * 0.52, 0.2);
    } else if (v.speed < 0.8) {
      ctx.fillStyle = 'rgba(220, 38, 38, 0.78)';
      ctx.fillRect(-tHalfW + 0.16, tHalfL - 0.2, tHalfW * 0.46, 0.16);
      ctx.fillRect(tHalfW - 0.16 - tHalfW * 0.46, tHalfL - 0.2, tHalfW * 0.46, 0.16);
    }

    ctx.restore();
    ctx.restore();
  }

  // 0b. Ide #8: Emergency preemption pulsing priority ring in world space
  if (v.isEmergency) {
    const strobeRed = Math.floor(simTime * 10) % 2 === 0;
    const ringR = Math.max(halfW, halfL) + 1.1 + pulseWave * 1.1;
    ctx.save();
    if (dimmed) ctx.globalAlpha = 0.35;
    ctx.translate(pose.x, pose.y);
    ctx.strokeStyle = strobeRed
      ? `rgba(239, 68, 68, ${(0.38 + 0.34 * pulseWave).toFixed(2)})`
      : `rgba(37, 99, 235, ${(0.38 + 0.34 * pulseWave).toFixed(2)})`;
    ctx.lineWidth = 0.24;
    ctx.beginPath();
    ctx.arc(0, 0, ringR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // 0c. Ide #12: Directional ground shadow (world-space offset so sun direction stays consistent!)
  const lean =
    v.vClass === 'motor' && v.leanAngle
      ? Math.max(-0.6, Math.min(0.6, v.leanAngle))
      : 0;
  ctx.save();
  if (dimmed) ctx.globalAlpha = 0.12;
  ctx.translate(
    pose.x + sunShadow.x * (v.vClass === 'motor' ? 0.72 : 1.0),
    pose.y + sunShadow.y * (v.vClass === 'motor' ? 0.72 : 1.0)
  );
  ctx.rotate(pose.heading + Math.PI / 2);
  if (lean !== 0) {
    ctx.translate(lean * 0.24, 0);
    ctx.scale(1 - Math.abs(lean) * 0.1, 1);
  }
  ctx.fillStyle = `rgba(15, 23, 42, ${sunShadow.alpha.toFixed(2)})`;
  ctx.beginPath();
  ctx.roundRect(
    -halfW * 0.96,
    -halfL * 0.94,
    v.width * 0.96,
    v.length * 0.94,
    v.vClass === 'motor' ? 0.24 : 0.36
  );
  ctx.fill();
  ctx.restore();

  ctx.save();
  if (dimmed) {
    ctx.globalAlpha = 0.22;
  }
  ctx.translate(pose.x, pose.y);
  ctx.rotate(pose.heading + Math.PI / 2);

  // Ide #5: Subtle top-down motorcycle lean scale & lateral shift
  if (lean !== 0) {
    ctx.translate(lean * 0.14, 0);
    ctx.scale(1 - Math.abs(lean) * 0.12, 1);
  }

  // 1. Subtle headlight cones during rain or dusk/night
  if (headlightsOn) {
    ctx.fillStyle = 'rgba(254, 249, 195, 0.22)';
    ctx.beginPath();
    ctx.moveTo(-v.width * 0.3, -halfL * 0.96);
    ctx.lineTo(-v.width * 0.85, -halfL * 0.96 - 4.5);
    ctx.lineTo(v.width * 0.85, -halfL * 0.96 - 4.5);
    ctx.lineTo(v.width * 0.3, -halfL * 0.96);
    ctx.closePath();
    ctx.fill();
  }

  // 2. Ide #6 (part): Occlusion Peek forward sight-cone (drawn below chassis)
  if (layers.tacticalCues && v.occlusionPeekActive) {
    ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
    ctx.beginPath();
    ctx.moveTo(0, -halfL);
    ctx.lineTo(-1.85, -halfL - 4.5);
    ctx.lineTo(1.85, -halfL - 4.5);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = 'rgba(245, 158, 11, 0.62)';
    ctx.lineWidth = 0.11;
    ctx.setLineDash([0.38, 0.28]);
    ctx.beginPath();
    ctx.moveTo(-0.2, -halfL);
    ctx.lineTo(-1.85, -halfL - 4.5);
    ctx.moveTo(0.2, -halfL);
    ctx.lineTo(1.85, -halfL - 4.5);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 3. Ide #7: Heavy Wide-Swing Swept Rear-Corner Arc (BUS / TRK)
  if (
    layers.tacticalCues &&
    v.vClass === 'heavy' &&
    (v.wideSwingState === 'pre_swing' || v.wideSwingState === 'turning')
  ) {
    const swingSide = v.turn === 'left' ? 1 : -1; // outer rear corner opposite turn apex
    const isPre = v.wideSwingState === 'pre_swing';
    ctx.fillStyle = isPre ? 'rgba(245, 158, 11, 0.13)' : 'rgba(100, 116, 139, 0.15)';
    ctx.beginPath();
    ctx.moveTo(swingSide * halfW, halfL * 0.1);
    ctx.quadraticCurveTo(
      swingSide * (halfW + 1.35),
      halfL * 0.55,
      swingSide * (halfW + 0.95),
      halfL + 0.85
    );
    ctx.lineTo(swingSide * (halfW * 0.35), halfL);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = isPre ? 'rgba(245, 158, 11, 0.88)' : 'rgba(148, 163, 184, 0.90)';
    ctx.lineWidth = 0.16;
    ctx.setLineDash([0.55, 0.35]);
    ctx.beginPath();
    ctx.moveTo(swingSide * (halfW + 0.08), halfL * 0.12);
    ctx.quadraticCurveTo(
      swingSide * (halfW + 1.35),
      halfL * 0.55,
      swingSide * (halfW + 0.95),
      halfL + 0.85
    );
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 4. Ide #1: Under-Chassis Archetype Ground Accent Capsule + Rear Directional Pip (NO boxy strokeRect!)
  if (layers.identity && v.archetype) {
    const padX = v.vClass === 'motor' ? 0.17 : 0.22;
    const padY = v.vClass === 'motor' ? 0.18 : 0.22;
    const capW = v.width + padX * 2;
    const capH = v.length + padY * 2;
    const capR = Math.min(capW * 0.46, 0.56);

    ctx.fillStyle = ARCHETYPE_CAPSULE_FILL[v.archetype] ?? 'rgba(100, 116, 139, 0.28)';
    ctx.strokeStyle = ARCHETYPE_CAPSULE_STROKE[v.archetype] ?? 'rgba(100, 116, 139, 0.65)';
    ctx.lineWidth = 0.11;
    ctx.beginPath();
    ctx.roundRect(-capW * 0.5, -capH * 0.5, capW, capH, capR);
    ctx.fill();
    ctx.stroke();

    // Tiny rear directional pip at rear capsule apex
    const pipR = v.vClass === 'motor' ? 0.13 : 0.17;
    ctx.fillStyle = ARCHETYPE_COLORS[v.archetype] ?? '#64748B';
    ctx.beginPath();
    ctx.arc(0, halfL + padY, pipR, 0, Math.PI * 2);
    ctx.fill();
  }

  // 5. Ide #8 (part): Subtle dashed amber flank underline when crossing lane/centerline marking
  if (layers.tacticalCues && v.crossingMarking) {
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.88)';
    ctx.lineWidth = 0.15;
    ctx.setLineDash([0.38, 0.28]);
    ctx.beginPath();
    ctx.moveTo(-halfW - 0.16, -halfL * 0.78);
    ctx.lineTo(-halfW - 0.16, halfL * 0.78);
    ctx.moveTo(halfW + 0.16, -halfL * 0.78);
    ctx.lineTo(halfW + 0.16, halfL * 0.78);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 6. Vehicle Sprite
  const img = getLoadedAsset(v.spriteKey);
  if (img) {
    ctx.drawImage(img, -halfW, -halfL, v.width, v.length);
  } else {
    ctx.fillStyle =
      v.vClass === 'motor' ? '#F59E0B' : v.vClass === 'heavy' ? '#475569' : '#1E293B';
    ctx.fillRect(-halfW, -halfL, v.width, v.length);
  }

  // 6b. Ide #8: Emergency roof lightbar alternating red/blue strobe (zero shadowBlur!)
  if (v.isEmergency) {
    const strobeRed = Math.floor(simTime * 10) % 2 === 0;
    const barW = Math.min(1.5, v.width * 0.72);
    const barY = -halfL * 0.18;
    const leftColor = strobeRed ? '#EF4444' : '#1E3A8A';
    const rightColor = strobeRed ? '#7F1D1D' : '#2563EB';
    const haloColor = strobeRed
      ? 'rgba(239, 68, 68, 0.34)'
      : 'rgba(37, 99, 235, 0.34)';

    // Translucent directional strobe wash
    ctx.fillStyle = haloColor;
    ctx.beginPath();
    ctx.arc(strobeRed ? -barW * 0.26 : barW * 0.26, barY, barW * 0.95, 0, Math.PI * 2);
    ctx.fill();

    // Lightbar housing
    ctx.fillStyle = '#0F172A';
    ctx.beginPath();
    ctx.roundRect(-barW * 0.52, barY - 0.18, barW * 1.04, 0.36, 0.1);
    ctx.fill();

    // Left / Right lenses
    ctx.fillStyle = leftColor;
    ctx.fillRect(-barW * 0.46, barY - 0.12, barW * 0.42, 0.24);
    ctx.fillStyle = rightColor;
    ctx.fillRect(barW * 0.04, barY - 0.12, barW * 0.42, 0.24);
  }

  // 7. Ide #1: Reverse Lights, Hard-Brake Bloom vs Ordinary Idle Stop Bars
  if (v.isReversing) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.98)';
    if (v.vClass === 'motor') {
      ctx.fillRect(-0.09, v.length * 0.4, 0.18, 0.13);
    } else {
      const rw = Math.max(0.16, v.width * 0.16);
      const rh = Math.max(0.12, v.length * 0.045);
      ctx.fillRect(-v.width * 0.3, v.length * 0.42, rw, rh);
      ctx.fillRect(v.width * 0.3 - rw, v.length * 0.42, rw, rh);
    }
  } else if (v.brakingHard) {
    // Translucent crimson rear bloom polygon (zero shadowBlur!)
    const bloomLen = v.vClass === 'motor' ? 0.95 : 1.55;
    ctx.fillStyle = 'rgba(244, 63, 94, 0.26)';
    ctx.beginPath();
    ctx.moveTo(-v.width * 0.42, halfL * 0.94);
    ctx.lineTo(-v.width * 0.72, halfL + bloomLen);
    ctx.lineTo(v.width * 0.72, halfL + bloomLen);
    ctx.lineTo(v.width * 0.42, halfL * 0.94);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = 'rgba(239, 68, 68, 0.42)';
    ctx.beginPath();
    ctx.moveTo(-v.width * 0.34, halfL * 0.94);
    ctx.lineTo(-v.width * 0.5, halfL + bloomLen * 0.55);
    ctx.lineTo(v.width * 0.5, halfL + bloomLen * 0.55);
    ctx.lineTo(v.width * 0.34, halfL * 0.94);
    ctx.closePath();
    ctx.fill();

    // Brighter crimson twin brake bars
    ctx.fillStyle = '#FF1E42';
    if (v.vClass === 'motor') {
      ctx.fillRect(-0.14, v.length * 0.39, 0.28, 0.16);
    } else {
      const bw = Math.max(0.22, v.width * 0.22);
      const bh = Math.max(0.15, v.length * 0.055);
      ctx.fillRect(-v.width * 0.38, v.length * 0.41, bw, bh);
      ctx.fillRect(v.width * 0.38 - bw, v.length * 0.41, bw, bh);
    }
  } else if (v.speed < 0.8) {
    // Compact muted red brake bars for ordinary idle stop
    ctx.fillStyle = 'rgba(220, 38, 38, 0.72)';
    if (v.vClass === 'motor') {
      ctx.fillRect(-0.09, v.length * 0.41, 0.18, 0.11);
    } else {
      const bw = Math.max(0.15, v.width * 0.15);
      const bh = Math.max(0.1, v.length * 0.036);
      ctx.fillRect(-v.width * 0.32, v.length * 0.42, bw, bh);
      ctx.fillRect(v.width * 0.32 - bw, v.length * 0.42, bw, bh);
    }
  }

  // 8. Ide #1: Front AND Rear Turn-Signal Blinkers + Synchronized Dual Hazard Flash
  const isHazard = Boolean(v.isReversing || v.overtakeState === 'abort');
  const rawTurnDir =
    v.turn === 'uturn'
      ? 'right'
      : v.turn !== 'straight' && v.distanceAlongPath < v.exitLineDist
        ? v.turn
        : null;
  const signalDir = v.turnSignal ?? v.laneChangeDir ?? v.pendingLaneChangeDir ?? rawTurnDir;

  if (blinkOn && (isHazard || signalDir)) {
    ctx.fillStyle = '#F59E0B';
    const r =
      v.vClass === 'motor'
        ? Math.max(0.06, v.width * 0.08)
        : Math.min(0.14, v.width * 0.08);
    const xOff = v.width * (v.vClass === 'motor' ? 0.3 : 0.37);
    const yFront = -v.length * (v.vClass === 'motor' ? 0.37 : 0.43);
    const yRear = v.length * (v.vClass === 'motor' ? 0.37 : 0.43);

    if (isHazard) {
      ctx.beginPath();
      ctx.arc(-xOff, yFront, r, 0, Math.PI * 2);
      ctx.arc(xOff, yFront, r, 0, Math.PI * 2);
      ctx.arc(-xOff, yRear, r, 0, Math.PI * 2);
      ctx.arc(xOff, yRear, r, 0, Math.PI * 2);
      ctx.fill();
    } else if (signalDir) {
      const sx = (signalDir === 'left' ? -1 : 1) * xOff;
      ctx.beginPath();
      ctx.arc(sx, yFront, r, 0, Math.PI * 2);
      ctx.arc(sx, yRear, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 9. Ide #5, #6, #8: Event-Driven Forward Tactical Cues
  if (layers.tacticalCues) {
    // 9a. Overtake / Lane-Change Intent Arc
    const hasOvertake = Boolean(v.overtakeState && v.overtakeState !== 'none');
    const hasPendingLC = v.pendingLaneChangeDir != null;
    if (hasOvertake || hasPendingLC) {
      const isAbort = v.overtakeState === 'abort';
      const dirSign =
        v.pendingLaneChangeDir != null
          ? v.pendingLaneChangeDir === 'left'
            ? -1
            : 1
          : v.laneChangeDir != null
            ? v.laneChangeDir === 'left'
              ? -1
              : 1
            : v.overtakeState === 'merge_back' || isAbort
              ? -1
              : 1;

      const startY = -halfL - 0.1;
      const endX = dirSign * (v.width * 0.85 + 0.95);
      const endY = startY - 2.6;
      const ctrlX = dirSign * 0.25;
      const ctrlY = startY - 1.55;

      ctx.strokeStyle = isAbort ? 'rgba(244, 63, 94, 0.95)' : 'rgba(14, 165, 233, 0.90)';
      ctx.lineWidth = 0.18;
      ctx.setLineDash([0.45, 0.28]);
      ctx.beginPath();
      ctx.moveTo(0, startY);
      ctx.quadraticCurveTo(ctrlX, ctrlY, endX, endY);
      ctx.stroke();
      ctx.setLineDash([]);

      // Arrowhead tip
      const ang = Math.atan2(endY - ctrlY, endX - ctrlX);
      const headLen = 0.48;
      ctx.fillStyle = isAbort ? '#F43F5E' : '#0EA5E9';
      ctx.beginPath();
      ctx.moveTo(endX, endY);
      ctx.lineTo(endX - headLen * Math.cos(ang - 0.55), endY - headLen * Math.sin(ang - 0.55));
      ctx.lineTo(endX - headLen * Math.cos(ang + 0.55), endY - headLen * Math.sin(ang + 0.55));
      ctx.closePath();
      ctx.fill();

      // Crisp '!' micro-indicator on abort
      if (isAbort) {
        const bx = -dirSign * (halfW + 0.45);
        const by = -halfL - 0.45;
        ctx.fillStyle = '#F43F5E';
        ctx.beginPath();
        ctx.arc(bx, by, 0.46, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(bx - 0.07, by - 0.26, 0.14, 0.30);
        ctx.fillRect(bx - 0.07, by + 0.11, 0.14, 0.13);
      }
    }

    // 9b. Yield Chevron (give-way chevron in front of nose bumper)
    if (v.isYielding) {
      const cy = -halfL - 0.62;
      const cw = Math.min(0.85, Math.max(0.45, v.width * 0.42));
      ctx.strokeStyle = 'rgba(14, 165, 233, 0.88)';
      ctx.lineWidth = 0.18;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(-cw, cy - 0.28);
      ctx.lineTo(0, cy + 0.25);
      ctx.lineTo(cw, cy - 0.28);
      ctx.stroke();
    }

    // 9c. Yellow Box Hold Bar (compact amber-black stop bar ticks ahead of bumper)
    if (v.holdingYellowBox) {
      const barY = -halfL - 0.46;
      const barW = v.width + 0.45;
      ctx.fillStyle = '#FACC15';
      ctx.fillRect(-barW * 0.5, barY - 0.14, barW, 0.28);
      ctx.strokeStyle = '#0F172A';
      ctx.lineWidth = 0.12;
      ctx.beginPath();
      for (let tx = -barW * 0.5 + 0.22; tx < barW * 0.5 - 0.1; tx += 0.42) {
        ctx.moveTo(tx, barY + 0.14);
        ctx.lineTo(tx + 0.2, barY - 0.14);
      }
      ctx.stroke();
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.72)';
      ctx.lineWidth = 0.07;
      ctx.strokeRect(-barW * 0.5, barY - 0.14, barW, 0.28);
    }

    // 9d. V2V / CAV Radar (2 thin concentric cyan arcs ahead of bumper)
    if (v.isConnected) {
      const noseY = -halfL + 0.1;
      const r1 = halfW + 0.58;
      const r2 = halfW + 1.12;
      ctx.strokeStyle = 'rgba(6, 182, 212, 0.76)';
      ctx.lineWidth = 0.12;
      ctx.beginPath();
      ctx.arc(0, noseY, r1, -Math.PI * 0.72, -Math.PI * 0.28);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(6, 182, 212, 0.44)';
      ctx.lineWidth = 0.10;
      ctx.beginPath();
      ctx.arc(0, noseY, r2, -Math.PI * 0.69, -Math.PI * 0.31);
      ctx.stroke();
    }

    // 9e. RHK Cross-Yellow Anticipation (small bright emerald/amber launch chevron ahead of front-row motor)
    if (v.rhkAnticipating) {
      const ly = -halfL - 0.52 - pulseWave * 0.15;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#10B981';
      ctx.lineWidth = 0.16;
      ctx.beginPath();
      ctx.moveTo(-0.34, ly + 0.24);
      ctx.lineTo(0, ly - 0.14);
      ctx.lineTo(0.34, ly + 0.24);
      ctx.stroke();

      ctx.strokeStyle = '#F59E0B';
      ctx.lineWidth = 0.13;
      ctx.beginPath();
      ctx.moveTo(-0.26, ly - 0.04);
      ctx.lineTo(0, ly - 0.36);
      ctx.lineTo(0.26, ly - 0.04);
      ctx.stroke();
    }

    // 9f. Reversing directional rear chevron
    if (v.isReversing) {
      const ry = halfL + 0.55;
      ctx.strokeStyle = 'rgba(249, 115, 22, 0.90)';
      ctx.lineWidth = 0.18;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-0.42, ry - 0.22);
      ctx.lineTo(0, ry + 0.22);
      ctx.lineTo(0.42, ry - 0.22);
      ctx.stroke();
    }
  }

  // 10. Ide #3: Salient-Only Emotion (>= 0.48) & Post-Incident Caution Recovery (> 0.2s)
  if (layers.emotionBars) {
    const frust = v.frustration ?? 0;
    const caution = v.cautionTimer ?? 0;
    const barW = Math.max(1.25, v.width + 0.24);
    let nextBarY = halfL + 0.36;

    if (frust >= 0.48) {
      const clamped = Math.min(1, frust);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
      ctx.beginPath();
      ctx.roundRect(-barW * 0.5, nextBarY, barW, 0.24, 0.1);
      ctx.fill();

      ctx.fillStyle = clamped >= 0.82 ? '#F43F5E' : clamped >= 0.65 ? '#F97316' : '#F59E0B';
      ctx.beginPath();
      ctx.roundRect(-barW * 0.5, nextBarY, barW * clamped, 0.24, 0.1);
      ctx.fill();
      nextBarY += 0.3;
    }

    if (caution > 0.2) {
      const cRatio = Math.min(1, caution / 6.0);
      const pulseAlpha = 0.45 + 0.35 * pulseWave;

      // Calming recovery bar
      ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
      ctx.beginPath();
      ctx.roundRect(-barW * 0.5, nextBarY, barW, 0.2, 0.08);
      ctx.fill();

      ctx.fillStyle = '#10B981';
      ctx.beginPath();
      ctx.roundRect(-barW * 0.5, nextBarY, barW * cRatio, 0.2, 0.08);
      ctx.fill();

      // Subtle emerald/sky calming pulse arc around front bumper
      ctx.strokeStyle = `rgba(16, 185, 129, ${pulseAlpha.toFixed(2)})`;
      ctx.lineWidth = 0.13;
      ctx.beginPath();
      ctx.arc(0, -halfL + 0.2, halfW + 0.42 + pulseWave * 0.14, -Math.PI * 0.82, -Math.PI * 0.18);
      ctx.stroke();
    }
  }

  ctx.restore();
}

/**
 * Ide #9, #10, #11: Pairwise Social Interaction Vectors Layer
 * - Tailgate Pressure behind pressured vehicle (tailgatePressure > 0.55)
 * - Cooperative Handshake / Yield dashed emerald-sky line
 * - Defensive Flanking Cushion soft emerald side-arc on DEF/BUS when flankingHazard > 0.1
 */
function drawSocialInteractionVectors(
  ctx: CanvasRenderingContext2D,
  vehicles: Vehicle[],
  vMap: Map<number, Vehicle>,
  pulseWave: number,
  focusedArchetype: DriverArchetype | null,
  selectedVehicleId: number | null,
  pose: RenderPose,
  targetPose: RenderPose,
  interpAlpha: number
): void {
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    const isSelected = selectedVehicleId !== null && v.id === selectedVehicleId;
    const dimmed = focusedArchetype !== null && v.archetype !== focusedArchetype && !isSelected;
    writeInterpolatedPose(v, pose, interpAlpha);

    // Ide #9: Tailgate Pressure (> 0.55) behind pressured vehicle
    const tg = v.tailgatePressure ?? 0;
    if (tg > 0.55) {
      ctx.save();
      if (dimmed) ctx.globalAlpha = 0.24;
      ctx.translate(pose.x, pose.y);
      ctx.rotate(pose.heading + Math.PI / 2);

      const halfL = v.length * 0.5;
      const linkLen = 1.45 + tg * 1.15;
      const isHot = tg > 0.78;
      ctx.strokeStyle = isHot
        ? `rgba(244, 63, 94, ${(0.58 + 0.34 * pulseWave).toFixed(2)})`
        : `rgba(245, 158, 11, ${(0.55 + 0.32 * pulseWave).toFixed(2)})`;
      ctx.lineWidth = 0.2;
      ctx.setLineDash([0.38, 0.24]);
      ctx.beginPath();
      ctx.moveTo(0, halfL + 0.25);
      ctx.lineTo(0, halfL + linkLen);
      ctx.stroke();
      ctx.setLineDash([]);

      // Forward-pointing pressure chevron pushing toward rear bumper
      const cy = halfL + 0.55 + (1 - pulseWave) * 0.35;
      ctx.lineWidth = 0.18;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-0.42, cy + 0.34);
      ctx.lineTo(0, cy);
      ctx.lineTo(0.42, cy + 0.34);
      ctx.stroke();
      ctx.restore();
    }

    // Ide #10: Cooperative Handshake / Yield Vector connecting v -> partner
    const partnerId = v.handshakePartnerId ?? v.yieldTargetId;
    if (partnerId != null && partnerId !== v.id) {
      const target = vMap.get(partnerId);
      if (target) {
        // Avoid double-drawing symmetric handshakes
        const isMutualDup =
          v.handshakePartnerId != null &&
          target.handshakePartnerId === v.id &&
          v.id > target.id;
        if (!isMutualDup) {
          writeInterpolatedPose(target, targetPose, interpAlpha);
          const dx = targetPose.x - pose.x;
          const dy = targetPose.y - pose.y;
          const dist = Math.hypot(dx, dy);
          if (dist > 0.8 && dist < 34) {
            ctx.save();
            if (dimmed) ctx.globalAlpha = 0.22;
            const isHandshake = v.handshakePartnerId != null;
            ctx.strokeStyle = isHandshake
              ? 'rgba(16, 185, 129, 0.82)'
              : 'rgba(14, 165, 233, 0.72)';
            ctx.lineWidth = 0.16;
            ctx.setLineDash([0.62, 0.42]);
            ctx.beginPath();
            ctx.moveTo(pose.x, pose.y);
            ctx.lineTo(targetPose.x, targetPose.y);
            ctx.stroke();
            ctx.setLineDash([]);

            // Subtle midpoint node pip
            const mx = (pose.x + targetPose.x) * 0.5;
            const my = (pose.y + targetPose.y) * 0.5;
            ctx.fillStyle = isHandshake ? '#10B981' : '#0EA5E9';
            ctx.beginPath();
            ctx.arc(mx, my, 0.24, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }
    }

    // Ide #11: Defensive Flanking Cushion soft emerald side-arc on DEF / BUS when flankingHazard > 0.1
    const flank = v.flankingHazard ?? 0;
    if (flank > 0.1 && (v.archetype === 'defensive' || v.archetype === 'transit')) {
      ctx.save();
      if (dimmed) ctx.globalAlpha = 0.22;
      ctx.translate(pose.x, pose.y);
      ctx.rotate(pose.heading + Math.PI / 2);

      const halfW = v.width * 0.5;
      const halfL = v.length * 0.5;
      const cushion = 0.42 + Math.min(0.45, flank * 0.42);
      const alpha = 0.42 + Math.min(0.4, flank * 0.45);

      ctx.strokeStyle = `rgba(16, 185, 129, ${alpha.toFixed(2)})`;
      ctx.fillStyle = 'rgba(16, 185, 129, 0.11)';
      ctx.lineWidth = 0.15;

      // Soft protective emerald arcs along both flanks
      for (const side of [-1, 1] as const) {
        ctx.beginPath();
        ctx.moveTo(side * (halfW + 0.12), -halfL * 0.72);
        ctx.quadraticCurveTo(
          side * (halfW + cushion + 0.32),
          0,
          side * (halfW + 0.12),
          halfL * 0.72
        );
        ctx.stroke();
        ctx.fill();
      }
      ctx.restore();
    }
  }
}

/**
 * Ide #12: Crisp architectural target reticle + live target relation vectors for selected vehicle.
 */
function drawSelectedVehicleReticleAndLinks(
  ctx: CanvasRenderingContext2D,
  sel: Vehicle,
  vMap: Map<number, Vehicle>,
  pulseWave: number,
  pose: RenderPose,
  targetPose: RenderPose,
  interpAlpha: number
): void {
  writeInterpolatedPose(sel, pose, interpAlpha);
  const drawLink = (
    targetId: number | undefined,
    color: string,
    dash: [number, number]
  ) => {
    if (targetId == null || targetId === sel.id) return;
    const t = vMap.get(targetId);
    if (!t) return;
    writeInterpolatedPose(t, targetPose, interpAlpha);
    const dx = targetPose.x - pose.x;
    const dy = targetPose.y - pose.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.5 || dist > 60) return;

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 0.17;
    ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.moveTo(pose.x, pose.y);
    ctx.lineTo(targetPose.x, targetPose.y);
    ctx.stroke();
    ctx.setLineDash([]);

    // Small target ring
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(targetPose.x, targetPose.y, 0.34, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  // Relation vectors: Leader (slate), Overtake Target (sky), Yield / Handshake (emerald)
  drawLink(sel.leaderId, '#64748B', [0.55, 0.4]);
  drawLink(sel.overtakeTargetId, '#0EA5E9', [0.75, 0.35]);
  const coopId = sel.handshakePartnerId ?? sel.yieldTargetId;
  drawLink(coopId, '#10B981', [0.6, 0.35]);
  if (sel.yieldTargetId != null && sel.yieldTargetId !== coopId) {
    drawLink(sel.yieldTargetId, '#10B981', [0.6, 0.35]);
  }

  // Architectural 4-corner target reticle around selected vehicle
  const r = Math.max(sel.length, sel.width) * 0.5 + 0.68 + pulseWave * 0.14;
  const arm = Math.min(1.1, Math.max(0.55, r * 0.36));

  ctx.save();
  ctx.translate(pose.x, pose.y);

  const strokeCorners = () => {
    ctx.beginPath();
    // Top-Left
    ctx.moveTo(-r, -r + arm);
    ctx.lineTo(-r, -r);
    ctx.lineTo(-r + arm, -r);
    // Top-Right
    ctx.moveTo(r - arm, -r);
    ctx.lineTo(r, -r);
    ctx.lineTo(r, -r + arm);
    // Bottom-Right
    ctx.moveTo(r, r - arm);
    ctx.lineTo(r, r);
    ctx.lineTo(r - arm, r);
    // Bottom-Left
    ctx.moveTo(-r + arm, r);
    ctx.lineTo(-r, r);
    ctx.lineTo(-r, r - arm);
    ctx.stroke();
  };

  ctx.lineCap = 'square';
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.85)';
  ctx.lineWidth = 0.34;
  strokeCorners();

  ctx.strokeStyle = '#38BDF8';
  ctx.lineWidth = 0.18;
  strokeCorners();
  ctx.restore();
}

/**
 * Ide #2: Dedicated screen-space pass rendering crisp JetBrains Mono 9px dark micro-pills
 * with zero-GC overlap suppression on crowded/low-zoom scenes.
 */
function drawScreenSpaceArchetypePills(
  ctx: CanvasRenderingContext2D,
  vp: CanvasViewport,
  vehicles: Vehicle[],
  focusedArchetype: DriverArchetype | null,
  selectedVehicleId: number | null,
  posBuf: Float32Array,
  pose: RenderPose,
  interpAlpha: number
): void {
  const allowAllByZoom = vp.pxPerMeter >= 5.2;
  if (!allowAllByZoom && focusedArchetype === null && selectedVehicleId === null) {
    return;
  }

  const pillW = 26;
  const pillH = 13;
  const halfW = pillW * 0.5;
  const halfH = pillH * 0.5;
  const maxStored = posBuf.length >> 1;
  let placed = 0;

  ctx.save();
  ctx.font = '700 9px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1.2;

  // Draw selected vehicle first so its pill is guaranteed never to be culled by overlap
  const drawOnePill = (v: Vehicle, isSelected: boolean) => {
    if (!v.archetype) return;
    writeInterpolatedPose(v, pose, interpAlpha);
    const pt = worldToScreen(vp, pose.x, pose.y);
    if (pt.x < -30 || pt.x > vp.width + 30 || pt.y < -30 || pt.y > vp.height + 30) return;

    const footprintPx = Math.max(v.length, v.width) * 0.5 * vp.pxPerMeter;
    const px = pt.x;
    const py = pt.y - Math.min(26, Math.max(10, footprintPx + 7));

    if (!isSelected) {
      for (let j = 0; j < placed; j++) {
        const ox = posBuf[j * 2];
        const oy = posBuf[j * 2 + 1];
        if (Math.abs(px - ox) < 28 && Math.abs(py - oy) < 14) {
          return;
        }
      }
    }

    if (placed < maxStored) {
      posBuf[placed * 2] = px;
      posBuf[placed * 2 + 1] = py;
      placed++;
    }

    const badge = ARCHETYPE_TRAITS[v.archetype].shortBadge;
    const borderCol = ARCHETYPE_COLORS[v.archetype] ?? '#64748B';

    ctx.fillStyle = isSelected ? '#020617' : 'rgba(15, 23, 42, 0.92)';
    ctx.strokeStyle = isSelected ? '#38BDF8' : borderCol;
    ctx.beginPath();
    ctx.roundRect(px - halfW, py - halfH, pillW, pillH, 3);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#F8FAFC';
    ctx.fillText(badge, px, py + 0.5);
  };

  if (selectedVehicleId !== null) {
    for (let i = 0; i < vehicles.length; i++) {
      if (vehicles[i].id === selectedVehicleId) {
        drawOnePill(vehicles[i], true);
        break;
      }
    }
  }

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (!v.archetype) continue;
    if (selectedVehicleId !== null && v.id === selectedVehicleId) continue;
    if (focusedArchetype !== null) {
      if (v.archetype !== focusedArchetype) continue;
    } else if (!allowAllByZoom) {
      continue;
    }
    drawOnePill(v, false);
  }

  ctx.restore();
}
