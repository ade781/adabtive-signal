import { ARCHETYPE_TRAITS } from '../engine/driverIntelligence';
import { getRoadworkTaperPoints } from '../engine/sideFrictionSystem';
import { CompiledTopology } from '../engine/topologyTypes';
import {
  DriverArchetype,
  FrictionHeatmapSnapshot,
  IncidentEvent,
  PakOgahState,
  Pedestrian,
  RoadMicroHazard,
  SideFrictionZone,
  SimSnapshot,
  Vehicle,
} from '../engine/types';
import { RenderPose, SunShadow, writeInterpolatedPose } from './drawVehicle';
import { ARCHETYPE_COLORS } from './MapHudOverlay';
import { CanvasViewport, worldToScreen } from './viewport';

export interface SkidSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  birthTime: number;
  active: boolean;
}

export const MAX_SKID_SEGMENTS = 240;
export const SKID_FADE_SEC = 4.0;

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

export function createSkidRingBuffer(): SkidSegment[] {
  const buf: SkidSegment[] = new Array(MAX_SKID_SEGMENTS);
  for (let i = 0; i < MAX_SKID_SEGMENTS; i++) {
    buf[i] = { x1: 0, y1: 0, x2: 0, y2: 0, birthTime: -100, active: false };
  }
  return buf;
}

export function drawVectorCompassFallback(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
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
export function drawFrictionHeatmap(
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
export function drawSkidMarks(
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
export function drawRainTireSpray(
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
export function drawInductiveDetectorLoops(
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
 * Road surface micro-hazards: potholes (lubang), puddles (genangan), and speed bumps (polisi tidur).
 * Zero shadowBlur for locked 60 FPS rendering.
 */
export function drawMicroHazards(
  ctx: CanvasRenderingContext2D,
  hazards: RoadMicroHazard[]
): void {
  for (let i = 0; i < hazards.length; i++) {
    const hz = hazards[i];
    ctx.save();
    ctx.translate(hz.x, hz.y);
    ctx.rotate(hz.heading + Math.PI / 2);

    if (hz.kind === 'speed-bump') {
      const halfW = hz.radius;
      const halfL = 0.42;
      ctx.fillStyle = '#1E293B';
      ctx.fillRect(-halfW, -halfL, halfW * 2, halfL * 2);
      ctx.fillStyle = '#FACC15';
      const stripeW = 0.65;
      for (let x = -halfW + 0.1; x < halfW - 0.15; x += stripeW * 1.8) {
        ctx.fillRect(x, -halfL + 0.06, Math.min(stripeW, halfW - x), halfL * 2 - 0.12);
      }
    } else if (hz.kind === 'puddle') {
      ctx.fillStyle = 'rgba(14, 165, 233, 0.24)';
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.42)';
      ctx.lineWidth = 0.08;
      ctx.beginPath();
      ctx.ellipse(0, 0, hz.radius * 0.92, hz.radius * 1.15, 0.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = 'rgba(224, 242, 254, 0.28)';
      ctx.beginPath();
      ctx.ellipse(-hz.radius * 0.22, -hz.radius * 0.25, hz.radius * 0.36, hz.radius * 0.22, -0.3, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Pothole: dark cracked asphalt recess
      ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
      ctx.strokeStyle = 'rgba(100, 116, 139, 0.55)';
      ctx.lineWidth = 0.09;
      ctx.beginPath();
      ctx.ellipse(0, 0, hz.radius * 1.05, hz.radius * 0.85, 0.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = 'rgba(2, 6, 23, 0.78)';
      ctx.beginPath();
      ctx.ellipse(hz.radius * 0.08, 0.04, hz.radius * 0.58, hz.radius * 0.46, 0.2, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }
}

/**
 * Side Friction Zones — parked vehicles and roadwork barricades.
 */
export function drawSideFrictionZones(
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
export function drawIncidentGroundLayers(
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
export function drawIncidentSmokePlumes(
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
export function drawPedestrians(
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
export function drawDiagnosticsBlockerLines(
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
export function drawSelectedLockTag(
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
 * Ide #2: Dedicated screen-space pass rendering crisp JetBrains Mono 9px dark micro-pills
 * with zero-GC overlap suppression on crowded/low-zoom scenes.
 */
export function drawScreenSpaceArchetypePills(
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

/**
 * Draws the informal Pak Ogah / Supeltas traffic director during Flash mode.
 */
export function drawPakOgah(ctx: CanvasRenderingContext2D, p: PakOgahState): void {
  if (!p.active) return;
  ctx.save();
  ctx.translate(p.x, p.y);

  // Outer high-contrast safety halo for overview zoom visibility
  ctx.fillStyle = p.switching ? 'rgba(245, 158, 11, 0.22)' : 'rgba(16, 185, 129, 0.20)';
  ctx.beginPath();
  ctx.arc(0, 0, 1.85, 0, Math.PI * 2);
  ctx.fill();

  const angle = p.allowAxis === 'NS' ? 0 : Math.PI * 0.5;
  ctx.save();
  ctx.rotate(angle);

  // Pulsing ground control ring
  ctx.strokeStyle = p.switching ? '#F59E0B' : '#10B981';
  ctx.lineWidth = 0.22;
  ctx.beginPath();
  ctx.arc(0, 0, 1.35, 0, Math.PI * 2);
  ctx.stroke();

  // Animated waving arm holding baton
  const wave = Math.sin(p.wavePhase) * 0.55;
  ctx.strokeStyle = p.switching ? '#EF4444' : '#F97316';
  ctx.lineWidth = 0.26;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(0.3, 0);
  ctx.lineTo(1.25, wave);
  ctx.stroke();

  // High-vis orange vest torso + head
  ctx.fillStyle = '#F97316';
  ctx.beginPath();
  ctx.arc(0, 0, 0.62, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#FEF08A';
  ctx.lineWidth = 0.14;
  ctx.stroke();

  ctx.fillStyle = '#0F172A';
  ctx.beginPath();
  ctx.arc(0, 0, 0.28, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Upright mini axis badge (NS / EW / WAIT)
  ctx.font = '700 0.72px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const label = p.switching ? 'WAIT' : p.allowAxis;
  ctx.fillStyle = '#0F172A';
  ctx.beginPath();
  ctx.roundRect(-1.15, -2.65, 2.3, 0.95, 0.3);
  ctx.fill();
  ctx.fillStyle = p.switching ? '#FBBF24' : '#34D399';
  ctx.fillText(label, 0, -2.16);

  ctx.restore();
}
