/**
 * Zero-GC 2D Oriented Bounding Box (OBB) collision detection & rigid-body impulse resolution:
 *   - 4-axis Separating Axis Theorem (SAT) overlap test
 *   - Inverse-mass weighted separation + linear & rotational spin impulse exchange
 *   - Articulated trailer OBB builder for heavy vehicles
 */

import { getVehicleMassKg } from './tirePhysics';

type VehicleClassLite = 'motor' | 'car' | 'heavy';

const MOTOR_EFFECTIVE_WIDTH = 0.76;
const MAX_ANGULAR_VEL = 4.0;
const POS_SLOP = 0.005;
const POS_CORRECTION_PCT = 0.88;
const TANGENT_FRICTION_MU = 0.34;

export interface OBB2D {
  x: number;
  y: number;
  halfL: number;
  halfW: number;
  cosH: number;
  sinH: number;
}

export interface OBBManifold {
  nx: number;
  ny: number;
  penetration: number;
  contactX: number;
  contactY: number;
}

export interface ImpulseResult {
  impactSpeed: number;
  impulseMag: number;
  relSpeed: number;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Populates `out` with the oriented bounding box of a vehicle.
 * Uses a slightly narrower effective clearance width (0.76m) for motorcycles.
 */
export function buildVehicleOBB(
  v: {
    x: number;
    y: number;
    heading: number;
    length: number;
    width: number;
    vClass: VehicleClassLite;
  },
  out: OBB2D
): OBB2D {
  const effW = v.vClass === 'motor' ? MOTOR_EFFECTIVE_WIDTH : v.width;
  out.x = v.x;
  out.y = v.y;
  out.halfL = Math.max(0.2, v.length * 0.5);
  out.halfW = Math.max(0.15, effW * 0.5);
  out.cosH = Math.cos(v.heading);
  out.sinH = Math.sin(v.heading);
  return out;
}

/**
 * Populates `out` with the oriented bounding box of a heavy vehicle's articulated trailer.
 * Returns `false` if the vehicle has no active trailer.
 */
export function buildTrailerOBB(
  v: {
    trailerX?: number;
    trailerY?: number;
    trailerHeading?: number;
    trailerLength?: number;
    trailerWidth?: number;
    width: number;
  },
  out: OBB2D
): boolean {
  if (
    v.trailerX === undefined ||
    v.trailerY === undefined ||
    v.trailerHeading === undefined ||
    v.trailerLength === undefined ||
    v.trailerLength <= 0.5 ||
    !Number.isFinite(v.trailerX) ||
    !Number.isFinite(v.trailerY) ||
    !Number.isFinite(v.trailerHeading)
  ) {
    return false;
  }

  const tw =
    v.trailerWidth !== undefined && v.trailerWidth > 0.5
      ? v.trailerWidth
      : Math.max(1.8, v.width * 0.96);

  out.x = v.trailerX;
  out.y = v.trailerY;
  out.halfL = v.trailerLength * 0.5;
  out.halfW = tw * 0.5;
  out.cosH = Math.cos(v.trailerHeading);
  out.sinH = Math.sin(v.trailerHeading);
  return true;
}

/**
 * Computes the deepest corner (or midpoint of two tied deepest corners) of `box`
 * along the direction `(dirX, dirY)`. Zero-GC scalar math.
 */
function findSupportPoint(
  box: OBB2D,
  dirX: number,
  dirY: number
): { x: number; y: number } {
  const ux = box.cosH;
  const uy = box.sinH;
  const vx = -box.sinH;
  const vy = box.cosH;

  const dotU = ux * dirX + uy * dirY;
  const dotV = vx * dirX + vy * dirY;

  const signU = dotU >= 0 ? 1 : -1;
  const signV = dotV >= 0 ? 1 : -1;

  // If face is nearly parallel to the normal, average the two frontmost corners
  if (Math.abs(dotU) < 0.14) {
    return {
      x: box.x + vx * (signV * box.halfW),
      y: box.y + vy * (signV * box.halfW),
    };
  }
  if (Math.abs(dotV) < 0.14) {
    return {
      x: box.x + ux * (signU * box.halfL),
      y: box.y + uy * (signU * box.halfL),
    };
  }

  return {
    x: box.x + ux * (signU * box.halfL) + vx * (signV * box.halfW),
    y: box.y + uy * (signU * box.halfL) + vy * (signV * box.halfW),
  };
}

/**
 * Zero-GC 4-axis Separating Axis Theorem (SAT) overlap test between two 2D OBBs.
 * When overlapping, writes the minimum translation manifold to `out` with normal
 * `(nx, ny)` pointing from `a` toward `b`.
 */
export function testOBBOverlapSAT(a: OBB2D, b: OBB2D, out: OBBManifold): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;

  // Fast broadphase bounding-circle reject
  const rA = a.halfL + a.halfW;
  const rB = b.halfL + b.halfW;
  const rSum = rA + rB;
  if (dx * dx + dy * dy > rSum * rSum) return false;

  // Local axes for A (u=forward, v=right) and B
  const aUx = a.cosH;
  const aUy = a.sinH;
  const aVx = -a.sinH;
  const aVy = a.cosH;

  const bUx = b.cosH;
  const bUy = b.sinH;
  const bVx = -b.sinH;
  const bVy = b.cosH;

  let minOverlap = Infinity;
  let bestNx = 1;
  let bestNy = 0;
  let bestFromA = true;

  // Axis 0: A forward (aU)
  {
    const dist = dx * aUx + dy * aUy;
    const absDist = dist < 0 ? -dist : dist;
    const projB =
      Math.abs(bUx * aUx + bUy * aUy) * b.halfL +
      Math.abs(bVx * aUx + bVy * aUy) * b.halfW;
    const overlap = a.halfL + projB - absDist;
    if (overlap <= 0) return false;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      const sign = dist < 0 ? -1 : 1;
      bestNx = aUx * sign;
      bestNy = aUy * sign;
      bestFromA = true;
    }
  }

  // Axis 1: A lateral (aV)
  {
    const dist = dx * aVx + dy * aVy;
    const absDist = dist < 0 ? -dist : dist;
    const projB =
      Math.abs(bUx * aVx + bUy * aVy) * b.halfL +
      Math.abs(bVx * aVx + bVy * aVy) * b.halfW;
    const overlap = a.halfW + projB - absDist;
    if (overlap <= 0) return false;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      const sign = dist < 0 ? -1 : 1;
      bestNx = aVx * sign;
      bestNy = aVy * sign;
      bestFromA = true;
    }
  }

  // Axis 2: B forward (bU)
  {
    const dist = dx * bUx + dy * bUy;
    const absDist = dist < 0 ? -dist : dist;
    const projA =
      Math.abs(aUx * bUx + aUy * bUy) * a.halfL +
      Math.abs(aVx * bUx + aVy * bUy) * a.halfW;
    const overlap = b.halfL + projA - absDist;
    if (overlap <= 0) return false;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      const sign = dist < 0 ? -1 : 1;
      bestNx = bUx * sign;
      bestNy = bUy * sign;
      bestFromA = false;
    }
  }

  // Axis 3: B lateral (bV)
  {
    const dist = dx * bVx + dy * bVy;
    const absDist = dist < 0 ? -dist : dist;
    const projA =
      Math.abs(aUx * bVx + aUy * bVy) * a.halfL +
      Math.abs(aVx * bVx + aVy * bVy) * a.halfW;
    const overlap = b.halfW + projA - absDist;
    if (overlap <= 0) return false;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      const sign = dist < 0 ? -1 : 1;
      bestNx = bVx * sign;
      bestNy = bVy * sign;
      bestFromA = false;
    }
  }

  // Contact point: midpoint of opposing support points for stable lever arms
  const supA = findSupportPoint(a, bestNx, bestNy);
  const supB = findSupportPoint(b, -bestNx, -bestNy);
  const contactX = bestFromA ? supB.x : supA.x;
  const contactY = bestFromA ? supB.y : supA.y;

  out.nx = bestNx;
  out.ny = bestNy;
  out.penetration = minOverlap;
  out.contactX = (contactX + (bestFromA ? supA.x : supB.x)) * 0.5;
  out.contactY = (contactY + (bestFromA ? supA.y : supB.y)) * 0.5;
  return true;
}

/**
 * Resolves an OBB collision between vehicles `a` and `b` using:
 *   1. Inverse-mass weighted positional separation
 *   2. Normal impulse exchange with restitution
 *   3. Coulomb friction tangent impulse for glancing scrapes
 *   4. Rotational spin impulse (`angularVel` kick) clamped to `[-4.0, 4.0]`
 */
export function resolveOBBImpulse(
  a: {
    x: number;
    y: number;
    vx?: number;
    vy?: number;
    heading: number;
    speed: number;
    angularVel?: number;
    length: number;
    width: number;
    vClass: VehicleClassLite;
    loadFactor?: number;
  },
  b: {
    x: number;
    y: number;
    vx?: number;
    vy?: number;
    heading: number;
    speed: number;
    angularVel?: number;
    length: number;
    width: number;
    vClass: VehicleClassLite;
    loadFactor?: number;
  },
  manifold: OBBManifold,
  restitution = 0.22
): ImpulseResult {
  const mA = getVehicleMassKg(a.vClass, a.loadFactor);
  const mB = getVehicleMassKg(b.vClass, b.loadFactor);
  const invMa = 1 / mA;
  const invMb = 1 / mB;
  const invMassSum = invMa + invMb;

  // Box moments of inertia about Z: I = (1/12) * m * (L^2 + W^2)
  const wA = a.vClass === 'motor' ? MOTOR_EFFECTIVE_WIDTH : a.width;
  const wB = b.vClass === 'motor' ? MOTOR_EFFECTIVE_WIDTH : b.width;
  const invIa = 12 / (mA * Math.max(0.5, a.length * a.length + wA * wA));
  const invIb = 12 / (mB * Math.max(0.5, b.length * b.length + wB * wB));

  const nx = manifold.nx;
  const ny = manifold.ny;
  const e = clamp(Number.isFinite(restitution) ? restitution : 0.22, 0, 0.9);

  // Positional separation weighted by inverse mass
  const corrMag = Math.max(0, manifold.penetration - POS_SLOP) * POS_CORRECTION_PCT / invMassSum;
  if (corrMag > 0) {
    a.x -= nx * corrMag * invMa;
    a.y -= ny * corrMag * invMa;
    b.x += nx * corrMag * invMb;
    b.y += ny * corrMag * invMb;
  }

  let avx = a.vx !== undefined && Number.isFinite(a.vx) ? a.vx : Math.cos(a.heading) * a.speed;
  let avy = a.vy !== undefined && Number.isFinite(a.vy) ? a.vy : Math.sin(a.heading) * a.speed;
  let bvx = b.vx !== undefined && Number.isFinite(b.vx) ? b.vx : Math.cos(b.heading) * b.speed;
  let bvy = b.vy !== undefined && Number.isFinite(b.vy) ? b.vy : Math.sin(b.heading) * b.speed;

  let wa = a.angularVel !== undefined && Number.isFinite(a.angularVel) ? a.angularVel : 0;
  let wb = b.angularVel !== undefined && Number.isFinite(b.angularVel) ? b.angularVel : 0;

  const raX = manifold.contactX - a.x;
  const raY = manifold.contactY - a.y;
  const rbX = manifold.contactX - b.x;
  const rbY = manifold.contactY - b.y;

  // Point velocities including spin (omega x r = (-omega * ry, omega * rx))
  const vax = avx - wa * raY;
  const vay = avy + wa * raX;
  const vbx = bvx - wb * rbY;
  const vby = bvy + wb * rbX;

  const rvx = vbx - vax;
  const rvy = vby - vay;
  const relSpeed = Math.hypot(rvx, rvy);
  const velAlongNormal = rvx * nx + rvy * ny;
  const impactSpeed = velAlongNormal < 0 ? -velAlongNormal : 0;

  let impulseMag = 0;

  if (velAlongNormal < 0) {
    const raCrossN = raX * ny - raY * nx;
    const rbCrossN = rbX * ny - rbY * nx;
    const denom = invMassSum + raCrossN * raCrossN * invIa + rbCrossN * rbCrossN * invIb;

    if (denom > 1e-9) {
      const j = (-(1 + e) * velAlongNormal) / denom;
      impulseMag = j;

      const ix = j * nx;
      const iy = j * ny;
      avx -= ix * invMa;
      avy -= iy * invMa;
      bvx += ix * invMb;
      bvy += iy * invMb;

      wa -= raCrossN * j * invIa;
      wb += rbCrossN * j * invIb;

      // Tangential friction impulse for realistic glancing scrapes
      const txRaw = rvx - velAlongNormal * nx;
      const tyRaw = rvy - velAlongNormal * ny;
      const tLen = Math.hypot(txRaw, tyRaw);
      if (tLen > 1e-4) {
        const tx = txRaw / tLen;
        const ty = tyRaw / tLen;
        const raCrossT = raX * ty - raY * tx;
        const rbCrossT = rbX * ty - rbY * tx;
        const denomT = invMassSum + raCrossT * raCrossT * invIa + rbCrossT * rbCrossT * invIb;
        if (denomT > 1e-9) {
          const jtUnclamped = -(rvx * tx + rvy * ty) / denomT;
          const maxJt = j * TANGENT_FRICTION_MU;
          const jt = clamp(jtUnclamped, -maxJt, maxJt);

          const fx = jt * tx;
          const fy = jt * ty;
          avx -= fx * invMa;
          avy -= fy * invMa;
          bvx += fx * invMb;
          bvy += fy * invMb;

          wa -= raCrossT * jt * invIa;
          wb += rbCrossT * jt * invIb;
        }
      }
    }
  }

  a.vx = avx;
  a.vy = avy;
  a.speed = Math.hypot(avx, avy);
  a.angularVel = clamp(wa, -MAX_ANGULAR_VEL, MAX_ANGULAR_VEL);

  b.vx = bvx;
  b.vy = bvy;
  b.speed = Math.hypot(bvx, bvy);
  b.angularVel = clamp(wb, -MAX_ANGULAR_VEL, MAX_ANGULAR_VEL);

  return {
    impactSpeed,
    impulseMag,
    relSpeed,
  };
}
