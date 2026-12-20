import {
  DriverArchetype,
  MapOverlayLayers,
  Vehicle,
} from '../engine/types';
import { getLoadedAsset } from './assetLoader';
import { ARCHETYPE_COLORS } from './MapHudOverlay';

export interface RenderPose {
  x: number;
  y: number;
  heading: number;
}

export interface SunShadow {
  x: number;
  y: number;
  alpha: number;
}

export const INTERP_ALPHA = 0.55;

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

/**
 * Ide #2 / #5: Sub-frame pose interpolation (prevX, prevY, prevHeading -> x, y, heading)
 * with shortest-angle wraparound protection, teleport guard, and dynamic physics alpha.
 */
export function writeInterpolatedPose(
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

/**
 * Ide #1, #3, #4, #5–#8, #12: Draws a single vehicle with directional sun shadow,
 * articulated heavy trailer & hitch coupler, motorcycle lean scale, emergency strobe,
 * under-chassis archetype capsule, lights/blinkers, tactical cues, and emotion/caution bars.
 * Strictly zero ctx.shadowBlur for locked 60 FPS on 100+ vehicles.
 */
export function drawVehicle(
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

  // 8. Ide #1 & #11: Front AND Rear Turn-Signal Blinkers + Synchronized Dual Hazard Flash
  const isHazard = Boolean(v.isReversing || v.overtakeState === 'abort' || v.hazardActive);
  // Subtle micro-class cue (no angkot): ojol green accent, taxi amber roof bar, slow_utility cargo bar
  if (v.microClass === 'ojol' && v.vClass === 'motor') {
    ctx.fillStyle = '#10B981';
    ctx.beginPath();
    ctx.arc(0, 0, Math.min(0.28, v.width * 0.28), 0, Math.PI * 2);
    ctx.fill();
  } else if (v.microClass === 'taxi' && v.vClass === 'car') {
    ctx.fillStyle = '#FACC15';
    ctx.fillRect(-0.28, -0.1, 0.56, 0.2);
  } else if (v.microClass === 'slow_utility' && v.vClass === 'car') {
    ctx.fillStyle = 'rgba(120, 113, 108, 0.72)';
    ctx.fillRect(-v.width * 0.3, v.length * 0.08, v.width * 0.6, v.length * 0.26);
  }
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
export function drawSocialInteractionVectors(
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
export function drawSelectedVehicleReticleAndLinks(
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
