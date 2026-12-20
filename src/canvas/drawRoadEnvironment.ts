import { MapBehavioralContext } from '../engine/mapContextAI';
import { CompiledTopology } from '../engine/topologyTypes';
import { SimConfig } from '../engine/types';
import { getLoadedAsset } from './assetLoader';

export interface CornerSpec {
  sx: -1 | 1;
  sy: -1 | 1;
  primary: string;
  secondary: string;
  tertiary: string;
  isPark: boolean;
  label?: string;
  riverEdge?: boolean;
  denseTrees?: boolean;
}

export function resolveEnvironmentKey(config: SimConfig): string {
  if (config.environmentId && config.environmentId !== 'default') {
    return config.environmentId;
  }
  const name = (config.scenarioName ?? '').toLowerCase();
  if (name.includes('brimob')) return 'brimob-yogya';
  if (name.includes('lamper')) return 'lamper-semarang';
  if (name.includes('sulawesi')) return 'sulawesi-banjarmasin';
  if (name.includes('laswi')) return 'laswi-bandung';
  if (name.includes('bondowoso') || name.includes('retawu')) return 'bondowoso-malang';
  return 'default';
}

export function getEnvironmentCorners(envKey: string): CornerSpec[] {
  switch (envKey) {
    case 'brimob-yogya':
      return [
        { sx: -1, sy: -1, primary: '/assets/infra/city/landmark-mako-brimob.svg', secondary: '/assets/infra/city/parking-lot-top.svg', tertiary: '/assets/infra/city/building-roof-2.svg', isPark: false, label: 'Mako Brimob Baciro' },
        { sx: 1, sy: -1, primary: '/assets/infra/city/landmark-pasar-tradisional.svg', secondary: '/assets/infra/city/landmark-ruko-row.svg', tertiary: '/assets/infra/city/building-roof-1.svg', isPark: false, label: 'Taru Martani & Ruko' },
        { sx: -1, sy: 1, primary: '/assets/infra/city/landmark-ruko-row.svg', secondary: '/assets/infra/city/building-roof-3.svg', tertiary: '/assets/infra/city/parking-lot-top.svg', isPark: false, label: 'Ruko Gondosuli' },
        { sx: 1, sy: 1, primary: '/assets/infra/city/landmark-stadion-corner.svg', secondary: '/assets/infra/city/park-plaza.svg', tertiary: '/assets/infra/city/building-terrace-green.svg', isPark: true, label: 'Kawasan Mandala Krida', denseTrees: true },
      ];
    case 'lamper-semarang':
      return [
        { sx: -1, sy: -1, primary: '/assets/infra/city/building-commercial-mall.svg', secondary: '/assets/infra/city/parking-lot-top.svg', tertiary: '/assets/infra/city/landmark-ruko-row.svg', isPark: false, label: 'Eks Lotte Mart Majapahit' },
        { sx: 1, sy: -1, primary: '/assets/infra/city/landmark-ruko-row.svg', secondary: '/assets/infra/city/building-terrace-green.svg', tertiary: '/assets/infra/city/building-roof-2.svg', isPark: false, label: 'Ruko Jl. Gajah Raya' },
        { sx: -1, sy: 1, primary: '/assets/infra/city/helipad-roof.svg', secondary: '/assets/infra/city/building-tower-glass.svg', tertiary: '/assets/infra/city/parking-lot-top.svg', isPark: false, label: 'Kawasan RS Bhayangkara' },
        { sx: 1, sy: 1, primary: '/assets/infra/city/landmark-ruko-row.svg', secondary: '/assets/infra/city/building-roof-1.svg', tertiary: '/assets/infra/city/park-plaza.svg', isPark: false, label: 'Ruko Lamper Tengah' },
      ];
    case 'sulawesi-banjarmasin':
      return [
        { sx: -1, sy: -1, primary: '/assets/infra/city/landmark-pasar-tradisional.svg', secondary: '/assets/infra/city/landmark-ruko-row.svg', tertiary: '/assets/infra/city/parking-lot-top.svg', isPark: false, label: 'Pasar Lama' },
        { sx: 1, sy: -1, primary: '/assets/infra/city/landmark-masjid-jami.svg', secondary: '/assets/infra/city/park-pond.svg', tertiary: '/assets/infra/city/park-plaza.svg', isPark: true, label: 'Kawasan Masjid Jami', riverEdge: true },
        { sx: -1, sy: 1, primary: '/assets/infra/city/building-roof-1.svg', secondary: '/assets/infra/city/building-roof-3.svg', tertiary: '/assets/infra/city/building-roof-2.svg', isPark: false, label: 'Kampung Bugis' },
        { sx: 1, sy: 1, primary: '/assets/infra/city/landmark-ruko-row.svg', secondary: '/assets/infra/city/park-plaza.svg', tertiary: '/assets/infra/city/building-roof-1.svg', isPark: false, label: 'Tepi Sungai & Jembatan', riverEdge: true },
      ];
    case 'laswi-bandung':
      return [
        { sx: -1, sy: -1, primary: '/assets/infra/city/building-tower-glass.svg', secondary: '/assets/infra/city/helipad-roof.svg', tertiary: '/assets/infra/city/parking-lot-top.svg', isPark: false, label: 'Koridor Laswi' },
        { sx: 1, sy: -1, primary: '/assets/infra/city/landmark-spbu-pertamina.svg', secondary: '/assets/infra/city/building-terrace-green.svg', tertiary: '/assets/infra/city/parking-lot-top.svg', isPark: false, label: 'SPBU & Halte TMB' },
        { sx: -1, sy: 1, primary: '/assets/infra/city/building-commercial-mall.svg', secondary: '/assets/infra/city/parking-lot-top.svg', tertiary: '/assets/infra/city/building-tower-glass.svg', isPark: false, label: 'Kawasan Trans Studio' },
        { sx: 1, sy: 1, primary: '/assets/infra/city/building-terrace-green.svg', secondary: '/assets/infra/city/park-plaza.svg', tertiary: '/assets/infra/city/landmark-ruko-row.svg', isPark: false, label: 'Pelajar Pejuang 45' },
      ];
    case 'bondowoso-malang':
      return [
        { sx: -1, sy: -1, primary: '/assets/infra/city/landmark-kampus-wilis.svg', secondary: '/assets/infra/city/parking-lot-top.svg', tertiary: '/assets/infra/city/building-terrace-green.svg', isPark: false, label: 'Kampus Widya Karya', denseTrees: true },
        { sx: 1, sy: -1, primary: '/assets/infra/city/park-plaza.svg', secondary: '/assets/infra/city/park-pond.svg', tertiary: '/assets/infra/city/building-roof-2.svg', isPark: true, label: 'Taman Jl. Retawu', denseTrees: true },
        { sx: -1, sy: 1, primary: '/assets/infra/city/landmark-pasar-tradisional.svg', secondary: '/assets/infra/city/landmark-ruko-row.svg', tertiary: '/assets/infra/city/building-roof-1.svg', isPark: false, label: 'Pasar Buku Wilis', denseTrees: true },
        { sx: 1, sy: 1, primary: '/assets/infra/city/landmark-ruko-row.svg', secondary: '/assets/infra/city/building-terrace-green.svg', tertiary: '/assets/infra/city/park-plaza.svg', isPark: false, label: 'Sentra Kuliner & Kafe', denseTrees: true },
      ];
    default:
      return [
        { sx: -1, sy: -1, primary: '/assets/infra/city/building-tower-glass.svg', secondary: '/assets/infra/city/building-terrace-green.svg', tertiary: '/assets/infra/city/helipad-roof.svg', isPark: false },
        { sx: 1, sy: -1, primary: '/assets/infra/city/park-plaza.svg', secondary: '/assets/infra/city/park-pond.svg', tertiary: '/assets/infra/city/building-roof-2.svg', isPark: true },
        { sx: -1, sy: 1, primary: '/assets/infra/city/building-commercial-mall.svg', secondary: '/assets/infra/city/parking-lot-top.svg', tertiary: '/assets/infra/city/building-roof-3.svg', isPark: false },
        { sx: 1, sy: 1, primary: '/assets/infra/city/building-roof-1.svg', secondary: '/assets/infra/city/building-terrace-green.svg', tertiary: '/assets/infra/city/park-plaza.svg', isPark: false },
      ];
  }
}

export function drawImageContain(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  boxW: number,
  boxH: number
): void {
  const nw = img.naturalWidth || boxW;
  const nh = img.naturalHeight || boxH;
  if (nw <= 0 || nh <= 0) {
    ctx.drawImage(img, x, y, boxW, boxH);
    return;
  }
  const scale = Math.min(boxW / nw, boxH / nh);
  const w = nw * scale;
  const h = nh * scale;
  ctx.drawImage(img, x + (boxW - w) / 2, y + (boxH - h) / 2, w, h);
}

export function drawRotatedImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  cx: number,
  cy: number,
  w: number,
  h: number,
  angle: number
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  ctx.restore();
}

/**
 * Renders any arbitrary N-arm, angled, asymmetric IntersectionTopology (with slip lanes,
 * triangular splitter islands, physical medians, U-turn bays, RHK pockets, and Yellow Box).
 * Shared by both Simulator view (when customTopology is active) and the Draw workspace!
 */
export function drawCustomTopologyEnvironment(
  ctx: CanvasRenderingContext2D,
  compiled: CompiledTopology
): void {
  const cwArms = [...compiled.armOrder]
    .map((id) => compiled.armsById[id])
    .sort((a, b) => a.angleRad - b.angleRad);
  const n = cwArms.length;
  if (n < 3) return;

  // 1. Subtle sector lawns & roadside trees between adjacent arms
  const treeAsset1 = getLoadedAsset('/assets/infra/tree-architectural-1.svg');
  const treeAsset2 = getLoadedAsset('/assets/infra/tree-architectural-2.svg');
  const palmAsset = getLoadedAsset('/assets/infra/city/tree-palm-top.svg');

  const fallbackAssets = [
    '/assets/infra/city/building-roof-1.svg',
    '/assets/infra/city/building-commercial-mall.svg',
    '/assets/infra/city/park-plaza.svg',
    '/assets/infra/city/landmark-ruko-row.svg',
    '/assets/infra/city/building-terrace-green.svg',
  ];

  for (let i = 0; i < n; i++) {
    const a = cwArms[i];
    const b = cwArms[(i + 1) % n];
    let diff = b.angleRad - a.angleRad;
    if (diff <= 0) diff += Math.PI * 2;
    const midAngle = a.angleRad + diff * 0.5;
    const ux = Math.cos(midAngle);
    const uy = Math.sin(midAngle);

    // Safe radial distance outside junction box & any slip lane
    const maxW = Math.max(a.inWidth + a.outWidth, b.inWidth + b.outWidth);
    const minDist = Math.max(a.setback, b.setback) + maxW + 18;

    // Roadside trees along sector bisector & flanks
    const treeOffsets = [minDist - 5, minDist + 22, minDist + 46];
    for (let tIdx = 0; tIdx < treeOffsets.length; tIdx++) {
      const r = treeOffsets[tIdx];
      const tx = ux * r + (tIdx % 2 === 0 ? -uy : uy) * 6;
      const ty = uy * r + (tIdx % 2 === 0 ? ux : -ux) * 6;
      const tImg = tIdx === 1 ? palmAsset : tIdx % 2 === 0 ? treeAsset1 : treeAsset2;
      if (tImg) {
        drawRotatedImage(ctx, tImg, tx, ty, 6.2, 6.2, midAngle);
      }
    }

    // If topology doesn't specify explicit landmarks (e.g. Draw custom maps, 3-arm, 5-arm), render clean sector buildings
    if (!compiled.topology.landmarks || compiled.topology.landmarks.length === 0) {
      const bx = ux * (minDist + 10);
      const by = uy * (minDist + 10);
      const img = getLoadedAsset(fallbackAssets[i % fallbackAssets.length]);
      if (img) {
        ctx.save();
        ctx.translate(bx, by);
        ctx.rotate(midAngle + Math.PI * 0.25);
        ctx.fillStyle = '#D7D2C7';
        ctx.strokeStyle = '#B8B0A0';
        ctx.lineWidth = 0.28;
        ctx.beginPath();
        ctx.roundRect(-12, -9, 24, 18, 1.4);
        ctx.fill();
        ctx.stroke();
        drawImageContain(ctx, img, -10.5, -7.5, 21, 15);
        ctx.restore();
      }
    }
  }

  // 2. Render explicit real-world landmarks (e.g. Terminal Giwangan, SPBU, Pos Brimob, Ruko)
  const landmarks = compiled.topology.landmarks ?? [];
  for (const lm of landmarks) {
    const img = getLoadedAsset(lm.assetKey);
    ctx.save();
    ctx.translate(lm.x, lm.y);
    ctx.rotate(lm.rotationRad || 0);

    // Paved compound apron
    ctx.fillStyle = '#D7D2C7';
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = 0.28;
    ctx.beginPath();
    ctx.roundRect(-lm.width * 0.56, -lm.height * 0.58, lm.width * 1.12, lm.height * 1.16, 1.4);
    ctx.fill();
    ctx.stroke();

    if (img) {
      drawImageContain(ctx, img, -lm.width * 0.5, -lm.height * 0.5, lm.width, lm.height);
    }

    if (lm.label) {
      ctx.rotate(-(lm.rotationRad || 0));
      ctx.font = '600 1.45px "Inter", system-ui, sans-serif';
      const tw = ctx.measureText(lm.label).width + 2.0;
      const ly = lm.height * 0.58 + 1.9;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
      ctx.beginPath();
      ctx.roundRect(-tw / 2, ly - 1.1, tw, 2.2, 0.55);
      ctx.fill();
      ctx.fillStyle = '#F8FAFC';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(lm.label, 0, ly + 0.05);
    }
    ctx.restore();
  }
}

function getCautionZoneLabel(envId: string): string {
  if (envId === 'bondowoso-malang') return 'ZONA KAMPUS';
  if (envId === 'lamper-semarang') return 'ZONA RS';
  return 'ZONA TERTIB';
}

function drawUprightLocalText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  parentAngleRad: number,
  color: string,
  font: string
): void {
  let norm = parentAngleRad % (Math.PI * 2);
  if (norm > Math.PI) norm -= Math.PI * 2;
  if (norm <= -Math.PI) norm += Math.PI * 2;
  const flip = norm > Math.PI / 2 || norm <= -Math.PI / 2;

  ctx.save();
  ctx.translate(x, y);
  if (flip) ctx.rotate(Math.PI);
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

export interface ArmContextMarkingParams {
  armId: string;
  armAngleRad: number;
  stopX: number;
  armEnd: number;
  curbY: number;
  curbFlare?: number;
  slipSetback: number;
  mapCtx: MapBehavioralContext;
}

/**
 * Ide #13: Renders subtle Indonesian map-aware architectural markings in arm-local coordinates
 * (+X = outward upstream from stop line, +Y = outer left LHT curb & sidewalk).
 * Shared cleanly by both standard 4-arm and custom N-arm topology renderers.
 */
export function drawArmContextMarkings(ctx: CanvasRenderingContext2D, p: ArmContextMarkingParams): void {
  const { armId, armAngleRad, stopX, armEnd, curbY, curbFlare = 0, slipSetback, mapCtx } = p;
  if (mapCtx.id === 'default') return;

  const hasBusBay = mapCtx.busBayArms.includes(armId);
  const hasCaution = mapCtx.cautionArms.includes(armId);
  const hasMarket = mapCtx.marketArms.includes(armId);
  if (!hasBusBay && !hasCaution && !hasMarket) return;

  const safeUpstreamMin = slipSetback > 0 ? Math.max(22, slipSetback + 5) : 16;

  // 1. Bus Shelter / Terminal Bay Markings (e.g. Laswi TMB, Giwangan Terminal, Lamper Trans Semarang)
  if (hasBusBay) {
    const x0 = stopX + safeUpstreamMin;
    const x1 = Math.min(armEnd - 2.5, x0 + 18);
    if (x1 - x0 >= 7) {
      const bayDepth = 1.15;
      const taper = 1.6;
      const yOuter = curbY - 0.06;
      const yInner = curbY - bayDepth;

      ctx.save();
      // Subtle recessed indigo bay tint
      ctx.fillStyle = 'rgba(99, 102, 241, 0.16)';
      ctx.beginPath();
      ctx.moveTo(x0, yOuter);
      ctx.lineTo(x0 + taper, yInner);
      ctx.lineTo(x1 - taper, yInner);
      ctx.lineTo(x1, yOuter);
      ctx.closePath();
      ctx.fill();

      // Dashed amber inner bay boundary
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.88)';
      ctx.lineWidth = 0.22;
      ctx.setLineDash([1.25, 0.85]);
      ctx.beginPath();
      ctx.moveTo(x0, yOuter);
      ctx.lineTo(x0 + taper, yInner);
      ctx.lineTo(x1 - taper, yInner);
      ctx.lineTo(x1, yOuter);
      ctx.stroke();
      ctx.setLineDash([]);

      // Indigo accent bar directly along outer curb
      ctx.strokeStyle = 'rgba(99, 102, 241, 0.82)';
      ctx.lineWidth = 0.16;
      ctx.beginPath();
      ctx.moveTo(x0 + 0.5, yOuter - 0.04);
      ctx.lineTo(x1 - 0.5, yOuter - 0.04);
      ctx.stroke();

      drawUprightLocalText(
        ctx,
        'HALTE / BUS',
        (x0 + x1) * 0.5,
        (yInner + yOuter) * 0.5,
        armAngleRad,
        'rgba(254, 243, 199, 0.92)',
        '700 0.78px "JetBrains Mono", monospace'
      );
      ctx.restore();
    }
  }

  // 2. Market Friction Curb Edge (e.g. Sulawesi Banjarmasin Pasar Lama, Wilis)
  if (hasMarket) {
    const x0 = stopX + (slipSetback > 0 ? Math.max(20, slipSetback + 4) : 12);
    const x1 = Math.min(armEnd - 2.5, x0 + 24);
    if (x1 - x0 >= 6) {
      ctx.save();
      // Subtle terracotta asphalt edge wash
      ctx.fillStyle = 'rgba(194, 65, 12, 0.16)';
      ctx.fillRect(x0, curbY - 0.58, x1 - x0, 0.52);

      // Terracotta dashed curb-edge line
      ctx.strokeStyle = 'rgba(234, 88, 12, 0.84)';
      ctx.lineWidth = 0.2;
      ctx.setLineDash([1.15, 0.85]);
      ctx.beginPath();
      ctx.moveTo(x0, curbY - 0.56);
      ctx.lineTo(x1, curbY - 0.56);
      ctx.stroke();

      // Secondary warm amber guide near curb
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.72)';
      ctx.lineWidth = 0.12;
      ctx.setLineDash([0.65, 0.95]);
      ctx.beginPath();
      ctx.moveTo(x0 + 0.4, curbY - 0.14);
      ctx.lineTo(x1 - 0.4, curbY - 0.14);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }
  }

  // 3. Campus / Hospital / Enforcement Caution Sidewalk Border Accent
  if (hasCaution) {
    const x0 = stopX + (slipSetback > 0 ? Math.max(22, slipSetback + 5) : 14);
    const x1 = Math.min(armEnd - 2.5, x0 + 18);
    if (x1 - x0 >= 6) {
      const bandY = curbY + curbFlare * 0.55 + 0.46;
      const bandH = 0.74;
      const label = getCautionZoneLabel(mapCtx.id);

      ctx.save();
      // Subtle base tint on sidewalk border
      ctx.fillStyle = 'rgba(15, 23, 42, 0.06)';
      ctx.fillRect(x0, bandY, x1 - x0, bandH);

      // Twin alternating diagonal amber & emerald caution stripes
      ctx.lineWidth = 0.22;
      let stripeIdx = 0;
      for (let sx = x0 + 0.4; sx < x1 - 0.6; sx += 1.5) {
        ctx.strokeStyle =
          stripeIdx % 2 === 0 ? 'rgba(245, 158, 11, 0.82)' : 'rgba(16, 185, 129, 0.82)';
        ctx.beginPath();
        ctx.moveTo(sx, bandY + bandH);
        ctx.lineTo(sx + 0.62, bandY);
        ctx.stroke();
        stripeIdx++;
      }

      // Crisp architectural hairline borders
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.22)';
      ctx.lineWidth = 0.09;
      ctx.strokeRect(x0, bandY, x1 - x0, bandH);

      // Clean micro-text badge on outer sidewalk edge
      const cx = (x0 + x1) * 0.5;
      const cy = bandY + bandH + 0.82;
      ctx.font = '700 0.74px "JetBrains Mono", monospace';
      const tw = ctx.measureText(label).width + 1.1;
      const th = 1.25;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.strokeStyle =
        mapCtx.id === 'bondowoso-malang'
          ? 'rgba(16, 185, 129, 0.72)'
          : mapCtx.id === 'lamper-semarang'
            ? 'rgba(245, 158, 11, 0.78)'
            : 'rgba(14, 165, 233, 0.65)';
      ctx.lineWidth = 0.12;
      ctx.beginPath();
      ctx.roundRect(cx - tw / 2, cy - th / 2, tw, th, 0.3);
      ctx.fill();
      ctx.stroke();

      drawUprightLocalText(
        ctx,
        label,
        cx,
        cy + 0.03,
        armAngleRad,
        '#0F172A',
        '700 0.74px "JetBrains Mono", monospace'
      );
      ctx.restore();
    }
  }
}
