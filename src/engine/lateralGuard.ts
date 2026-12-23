import { effClearanceWidth, getGlobalLat, SimVehicle } from './behaviors';
import { sampleWithLateralOffset } from './geometry';
import {
  buildTrailerOBB,
  buildVehicleOBB,
  OBB2D,
  OBBManifold,
  testOBBOverlapSAT,
} from './obbCollision';
import { SpatialHashGrid } from './spatialHash';
import { CompiledArmGeometry } from './topologyTypes';
import { VehicleClass } from './types';

export const WHEELBASE_BY_CLASS: Record<VehicleClass, number> = {
  motor: 1.32,
  car: 2.7,
  heavy: 5.4,
};

export interface LateralDecisionLike {
  v: SimVehicle;
  nextLat: number;
  nextLatVel: number;
}

/**
 * Computes half-width projected along the lateral axis taking into account steerYaw from lateral velocity.
 */
function effYawedHalfWidth(v: SimVehicle, latVel: number): number {
  const halfW = effClearanceWidth(v) * 0.5;
  if (Math.abs(latVel) <= 0.05 || v.speed <= 0.1) return halfW;
  const speedScale = Math.min(1, v.speed / 1.5);
  const yaw = Math.max(-0.32, Math.min(0.32, Math.atan2(-latVel, Math.max(2.2, v.speed)))) * speedScale;
  return halfW * Math.cos(yaw) + v.length * 0.5 * Math.abs(Math.sin(yaw));
}

/**
 * Fast per-vehicle lateral safety check against nearby traffic (both same-arm approach and 2D world space).
 */
export function isLateralMoveSafeAgainstNeighbors(
  v: SimVehicle,
  candGlobalLat: number,
  curGlobalLat: number,
  lw: number,
  laneCenters: readonly number[] | undefined,
  nearby: readonly SimVehicle[],
  dt: number,
  minClearPad?: number
): boolean {
  const cosH = Math.cos(v.heading);
  const sinH = Math.sin(v.heading);
  const stepSigned = candGlobalLat - curGlobalLat;
  const candLatVel = dt > 1e-4 ? stepSigned / dt : v.lateralVelocity;
  const myYawHalfW = Math.max(effYawedHalfWidth(v, v.lateralVelocity), effYawedHalfWidth(v, candLatVel));
  const estHalfMedian = laneCenters && laneCenters.length > 0 ? Math.max(0, laneCenters[0] - lw * 0.5) : 0;

  for (let i = 0; i < nearby.length; i++) {
    const other = nearby[i];
    if (other.id === v.id) continue;

    if (
      other.originArm === v.originArm &&
      v.distanceAlongPath < v.stopLineDist - 0.5 &&
      other.distanceAlongPath < other.stopLineDist - 0.5
    ) {
      const speedBuf = other.distanceAlongPath > v.distanceAlongPath ? Math.max(0, v.speed - other.speed) * 0.6 : 0;
      const returningAcrossCenter = curGlobalLat < estHalfMedian + 0.25 && stepSigned > 0;
      const longBuf = returningAcrossCenter ? 0.45 : 2.2;
      if (Math.abs(other.distanceAlongPath - v.distanceAlongPath) < (v.length + other.length) * 0.5 + longBuf + speedBuf) {
        const otherG = getGlobalLat(
          other.laneIndex,
          other.lateralOffset + other.lateralVelocity * dt,
          lw,
          laneCenters
        );
        const defaultPad = v.vClass === 'motor' ? 0.18 : 0.42;
        const swingPad = returningAcrossCenter
          ? Math.min(0.04, minClearPad ?? 0.04)
          : minClearPad ?? defaultPad;
        const sumHalfW = myYawHalfW + effYawedHalfWidth(other, other.lateralVelocity);
        const tightParallelMotorPivot =
          v.vClass === 'motor' &&
          v.speed < 1.2 &&
          !returningAcrossCenter &&
          (!v.overtakeState || v.overtakeState === 'none') &&
          !v.crossingMarking &&
          Math.abs(other.distanceAlongPath - v.distanceAlongPath) < (v.length + other.length) * 0.5 + 0.2 &&
          Math.abs(curGlobalLat - otherG) < sumHalfW + 0.08 &&
          Math.abs(candGlobalLat - otherG) < Math.abs(curGlobalLat - otherG);

        if (
          tightParallelMotorPivot ||
          (Math.abs(candGlobalLat - otherG) < sumHalfW + swingPad &&
            Math.abs(candGlobalLat - otherG) < Math.abs(curGlobalLat - otherG))
        ) {
          return false;
        }
      }
    } else {
      const cosO = Math.cos(other.heading);
      const sinO = Math.sin(other.heading);
      const dotHeading = cosH * cosO + sinH * sinO;
      if (dotHeading < 0.35 && !(dotHeading < -0.45 && stepSigned < 0)) continue;

      const dx = other.x - v.x;
      const dy = other.y - v.y;
      const fwd = dx * cosH + dy * sinH;
      const speedBuf = fwd > 0 ? Math.max(0, v.speed - other.speed) * 0.55 : 0;
      const oppExtra = dotHeading < -0.45 ? 1.4 : 0;
      if (Math.abs(fwd) < (v.length + other.length) * 0.5 + 1.8 + speedBuf + oppExtra) {
        const curOtherLat = dx * sinH - dy * cosH;
        const candOtherLat = curOtherLat - stepSigned;
        const oHalfW = effClearanceWidth(other) * 0.5;
        const otherHalfLat =
          other.isSlipLane || v.isSlipLane || dotHeading < 0.92
            ? Math.abs(-cosO * sinH + sinO * cosH) * (other.length * 0.5) +
            Math.abs(sinO * sinH + cosO * cosH) * oHalfW
            : effYawedHalfWidth(other, other.lateralVelocity);
        const minClear = myYawHalfW + otherHalfLat + (minClearPad ?? 0.22) + (dotHeading < -0.45 ? 0.25 : 0);
        if (Math.abs(candOtherLat) < minClear && Math.abs(candOtherLat) < Math.abs(curOtherLat)) {
          return false;
        }
      }
    }
  }

  return true;
}

/**
 * Clamps a candidate local lateralOffset step against neighboring vehicles, falling back to half-step or zero-step.
 */
export function clampCandidateLateralStep(
  v: SimVehicle,
  candLat: number,
  curLat: number,
  lw: number,
  laneCenters: readonly number[] | undefined,
  nearby: readonly SimVehicle[],
  dt: number,
  minClearPad?: number
): { safeLat: number; blocked: boolean } {
  const curGlobalLat = getGlobalLat(v.laneIndex, curLat, lw, laneCenters);
  const candGlobalLat = getGlobalLat(v.laneIndex, candLat, lw, laneCenters);
  if (
    isLateralMoveSafeAgainstNeighbors(v, candGlobalLat, curGlobalLat, lw, laneCenters, nearby, dt, minClearPad)
  ) {
    return { safeLat: candLat, blocked: false };
  }

  const halfLat = curLat + (candLat - curLat) * 0.5;
  const halfGlobalLat = getGlobalLat(v.laneIndex, halfLat, lw, laneCenters);
  if (
    Math.abs(halfLat - curLat) > 1e-4 &&
    isLateralMoveSafeAgainstNeighbors(v, halfGlobalLat, curGlobalLat, lw, laneCenters, nearby, dt, minClearPad)
  ) {
    return { safeLat: halfLat, blocked: true };
  }

  return { safeLat: curLat, blocked: true };
}

function resolveArmBucketLateralGuard(
  bucket: LateralDecisionLike[],
  isApproach: boolean,
  lw: number,
  armsById: Record<string, CompiledArmGeometry>,
  dt: number,
  minClearPad: number
): void {
  if (bucket.length < 2) return;
  bucket.sort((a, b) => a.v.distanceAlongPath - b.v.distanceAlongPath);

  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < bucket.length; i++) {
      const da = bucket[i];
      const a = da.v;
      const armId = isApproach ? a.originArm : a.destArm;
      const armGeom = armsById[armId];
      const laneCenters = isApproach ? armGeom?.inLaneCenters : armGeom?.outLaneCenters;
      const halfMedian = armGeom?.halfMedian ?? 0;
      const laneIdxA = isApproach ? a.laneIndex : (a.destLaneIndex ?? a.laneIndex);
      const lwA = (isApproach ? armGeom?.def.inLaneWidths[laneIdxA] : armGeom?.def.outLaneWidths[laneIdxA]) ?? lw;

      for (let j = i + 1; j < bucket.length; j++) {
        const db = bucket[j];
        const b = db.v;
        // Bucket is sorted by distanceAlongPath; once gaps exceed max vehicle length + step margin, stop scanning
        if (b.distanceAlongPath - a.distanceAlongPath > (a.length + b.length) * 0.5 + 2.5) {
          break;
        }

        const sA = a.distanceAlongPath + (a.isReversing ? -a.speed : a.speed) * dt;
        const sB = b.distanceAlongPath + (b.isReversing ? -b.speed : b.speed) * dt;
        const overlapSpan = (a.length + b.length) * 0.5 + 0.35;
        if (
          Math.abs(a.distanceAlongPath - b.distanceAlongPath) >= overlapSpan &&
          Math.abs(sA - sB) >= overlapSpan
        ) {
          continue;
        }

        const laneIdxB = isApproach ? b.laneIndex : (b.destLaneIndex ?? b.laneIndex);
        const lwB = (isApproach ? armGeom?.def.inLaneWidths[laneIdxB] : armGeom?.def.outLaneWidths[laneIdxB]) ?? lw;

        const curLatA = getGlobalLat(laneIdxA, a.lateralOffset, lwA, laneCenters);
        const curLatB = getGlobalLat(laneIdxB, b.lateralOffset, lwB, laneCenters);
        const candLatA = getGlobalLat(laneIdxA, da.nextLat, lwA, laneCenters);
        const candLatB = getGlobalLat(laneIdxB, db.nextLat, lwB, laneCenters);

        const reqSep = effYawedHalfWidth(a, da.nextLatVel) + effYawedHalfWidth(b, db.nextLatVel) + minClearPad;
        const candSep = Math.abs(candLatA - candLatB);
        const curSep = Math.abs(curLatA - curLatB);
        if (candSep >= reqSep || candSep >= curSep) continue;

        const aIsLower =
          curLatA < curLatB - 1e-6 || (Math.abs(curLatA - curLatB) <= 1e-6 && a.id < b.id);
        const deltaA = da.nextLat - a.lateralOffset;
        const deltaB = db.nextLat - b.lateralOffset;
        const closeA = aIsLower ? Math.max(0, deltaA) : Math.max(0, -deltaA);
        const closeB = aIsLower ? Math.max(0, -deltaB) : Math.max(0, deltaB);
        const totalClose = closeA + closeB;
        if (totalClose <= 1e-6) continue;

        if (curSep >= reqSep) {
          const slack = curSep - reqSep;
          if (totalClose <= slack + 1e-6) continue;

          const aReturning = isApproach && curLatA < halfMedian + 0.25 && deltaA > 0;
          const bReturning = isApproach && curLatB < halfMedian + 0.25 && deltaB > 0;
          let allowedA: number;
          let allowedB: number;
          if (aReturning && !bReturning) {
            allowedA = Math.min(closeA, slack);
            allowedB = Math.max(0, slack - allowedA);
          } else if (bReturning && !aReturning) {
            allowedB = Math.min(closeB, slack);
            allowedA = Math.max(0, slack - allowedB);
          } else {
            const scale = slack / totalClose;
            allowedA = closeA * scale;
            allowedB = closeB * scale;
          }

          if (closeA > 0 && allowedA < closeA) {
            da.nextLat = a.lateralOffset + Math.sign(deltaA) * allowedA;
            da.nextLatVel = 0;
          }
          if (closeB > 0 && allowedB < closeB) {
            db.nextLat = b.lateralOffset + Math.sign(deltaB) * allowedB;
            db.nextLatVel = 0;
          }
        } else {
          // Already tighter than reqSep: block any inward closing step while allowing separation moves
          if (closeA > 0) {
            da.nextLat = a.lateralOffset;
            da.nextLatVel = 0;
          }
          if (closeB > 0) {
            db.nextLat = b.lateralOffset;
            db.nextLatVel = 0;
          }
        }
      }
    }
  }
}

/**
 * Post-decision pairwise lateral guard across all vehicles on the same approach arm or exit leg.
 * Prevents two longitudinally overlapping vehicles from converging laterally into an OBB overlap in one `dt` tick.
 */
export function resolvePairwiseLateralGuard(
  decisions: LateralDecisionLike[],
  lw: number,
  armsById: Record<string, CompiledArmGeometry>,
  dt: number,
  minClearPad = 0.14
): void {
  if (decisions.length < 2) return;

  const approachByArm = new Map<string, LateralDecisionLike[]>();
  const exitByArm = new Map<string, LateralDecisionLike[]>();

  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i];
    const v = d.v;
    if (v.isSlipLane || v.isUTurn) continue;

    if (v.distanceAlongPath < v.stopLineDist - 0.3) {
      let bucket = approachByArm.get(v.originArm);
      if (!bucket) {
        bucket = [];
        approachByArm.set(v.originArm, bucket);
      }
      bucket.push(d);
    } else if (v.hasExitedIntersection) {
      let bucket = exitByArm.get(v.destArm);
      if (!bucket) {
        bucket = [];
        exitByArm.set(v.destArm, bucket);
      }
      bucket.push(d);
    }
  }

  for (const bucket of approachByArm.values()) {
    resolveArmBucketLateralGuard(bucket, true, lw, armsById, dt, minClearPad);
  }
  for (const bucket of exitByArm.values()) {
    resolveArmBucketLateralGuard(bucket, false, lw, armsById, dt, minClearPad);
  }
}

function resampleVehiclePose(v: SimVehicle): void {
  if (!v.path) return;
  const pt = sampleWithLateralOffset(
    v.path,
    v.distanceAlongPath,
    v.lateralOffset,
    v.isReversing ? -v.lateralVelocity : v.lateralVelocity,
    v.speed,
    WHEELBASE_BY_CLASS[v.vClass],
    v.vClass
  );
  v.x = pt.x;
  v.y = pt.y;
  v.heading = pt.heading;
}

/**
 * Post-step symmetric lateral separation helper for same-arm pre-stop vehicles with longitudinal overlap.
 * Smoothly nudges overlapping parallel vehicles apart within approach carriageway bounds.
 */
export function enforceParallelLateralSeparation(
  vehicles: SimVehicle[],
  lw: number,
  armsById: Record<string, CompiledArmGeometry>,
  spatialHash: SpatialHashGrid,
  queryBuf: SimVehicle[],
  maxPushPerStep = 0.1,
  allowPoseResample = true
): void {
  if (vehicles.length < 2) return;

  for (let pass = 0; pass < 2; pass++) {
    let anyAdjusted = false;
    spatialHash.rebuild(vehicles);

    for (let i = 0; i < vehicles.length; i++) {
      const a = vehicles[i];
      if (a.isSlipLane || a.isUTurn || a.isReversing) continue;
      if (a.distanceAlongPath >= a.stopLineDist - 0.05) continue;

      const armGeom = armsById[a.originArm];
      if (!armGeom) continue;

      const roadMin = armGeom.halfMedian + 0.45;
      const roadMax = armGeom.halfMedian + armGeom.inWidth - 0.38;
      if (roadMax <= roadMin + 0.1) continue;

      const laneCenters = armGeom.inLaneCenters;
      const lwA = armGeom.def.inLaneWidths[a.laneIndex] ?? lw;
      const effWA = effClearanceWidth(a);

      spatialHash.queryRadius(a.x, a.y, Math.max(10.5, a.length + 7.5), queryBuf);

      for (let j = 0; j < queryBuf.length; j++) {
        const b = queryBuf[j];
        if (b.id <= a.id) continue;
        if (b.originArm !== a.originArm || b.isSlipLane || b.isUTurn || b.isReversing) continue;
        if (b.distanceAlongPath >= b.stopLineDist - 0.05) continue;

        if (Math.abs(a.distanceAlongPath - b.distanceAlongPath) >= (a.length + b.length) * 0.5 * 0.88) {
          continue;
        }

        const lwB = armGeom.def.inLaneWidths[b.laneIndex] ?? lw;
        const latA = getGlobalLat(a.laneIndex, a.lateralOffset, lwA, laneCenters);
        const latB = getGlobalLat(b.laneIndex, b.lateralOffset, lwB, laneCenters);
        const latSep = Math.abs(latA - latB);
        const centerSlack =
          a.laneIndex !== b.laneIndex && laneCenters[a.laneIndex] !== undefined && laneCenters[b.laneIndex] !== undefined
            ? Math.abs((laneCenters[a.laneIndex] - laneCenters[b.laneIndex]) - (a.laneIndex - b.laneIndex) * lw)
            : 0;
        const reqSep = (effWA + effClearanceWidth(b)) * 0.5 + 0.12 + centerSlack;
        if (latSep >= reqSep) continue;

        const deficit = reqSep - latSep;
        const pushCap = Number.isFinite(maxPushPerStep) && maxPushPerStep > 0 ? maxPushPerStep : deficit;
        const targetPush = Math.min(deficit, pushCap);

        const aIsLower =
          latA < latB - 1e-4 ||
          (Math.abs(latA - latB) <= 1e-4 &&
            (a.laneIndex < b.laneIndex || (a.laneIndex === b.laneIndex && a.id < b.id)));

        const roomA = aIsLower ? Math.max(0, latA - roadMin) : Math.max(0, roadMax - latA);
        const roomB = aIsLower ? Math.max(0, roadMax - latB) : Math.max(0, latB - roadMin);
        // Clamp non-sneaking motors pushed outside narrow carriageway bounds back inside
        const maxAllowedA = a.shoulderSneakActive ? roadMax + 0.45 : roadMax;
        const maxAllowedB = b.shoulderSneakActive ? roadMax + 0.45 : roadMax;
        if (latA > maxAllowedA && a.vClass === 'motor') {
          const shift = Math.min(latA - maxAllowedA, 0.12);
          a.lateralOffset -= shift;
          if (allowPoseResample) {
            resampleVehiclePose(a);
          } else {
            const sH = Math.sin(a.heading);
            const cH = Math.cos(a.heading);
            a.x -= sH * shift;
            a.y += cH * shift;
          }
          anyAdjusted = true;
        }
        if (latB > maxAllowedB && b.vClass === 'motor') {
          const shift = Math.min(latB - maxAllowedB, 0.12);
          b.lateralOffset -= shift;
          if (allowPoseResample) {
            resampleVehiclePose(b);
          } else {
            const sH = Math.sin(b.heading);
            const cH = Math.cos(b.heading);
            b.x -= sH * shift;
            b.y += cH * shift;
          }
          anyAdjusted = true;
        }

        const wA = a.vClass === 'motor' ? 1.0 : a.vClass === 'car' ? 0.65 : 0.25;
        const wB = b.vClass === 'motor' ? 1.0 : b.vClass === 'car' ? 0.65 : 0.25;
        const totalW = wA + wB;

        let magA = Math.min(roomA, targetPush * (wA / totalW));
        let magB = Math.min(roomB, targetPush * (wB / totalW));
        const rem = targetPush - (magA + magB);
        if (rem > 1e-5) {
          const extraA = Math.min(roomA - magA, rem);
          magA += extraA;
          const rem2 = rem - extraA;
          if (rem2 > 1e-5) {
            magB += Math.min(roomB - magB, rem2);
          }
        }

        const shiftA = aIsLower ? -magA : magA;
        const shiftB = aIsLower ? magB : -magB;

        if (Math.abs(shiftA) > 1e-5) {
          a.lateralOffset += shiftA;
          if (Math.sign(a.lateralVelocity) !== Math.sign(shiftA)) {
            a.lateralVelocity = Number.isFinite(maxPushPerStep) ? a.lateralVelocity * 0.35 : 0;
          }
          if (allowPoseResample) {
            resampleVehiclePose(a);
          } else {
            a.x += Math.sin(a.heading) * shiftA;
            a.y -= Math.cos(a.heading) * shiftA;
          }
          anyAdjusted = true;
        }
        if (Math.abs(shiftB) > 1e-5) {
          b.lateralOffset += shiftB;
          if (Math.sign(b.lateralVelocity) !== Math.sign(shiftB)) {
            b.lateralVelocity = Number.isFinite(maxPushPerStep) ? b.lateralVelocity * 0.35 : 0;
          }
          if (allowPoseResample) {
            resampleVehiclePose(b);
          } else {
            b.x += Math.sin(b.heading) * shiftB;
            b.y -= Math.cos(b.heading) * shiftB;
          }
          anyAdjusted = true;
        }
      }
    }

    if (!anyAdjusted) break;
  }
}

const _obbA: OBB2D = { x: 0, y: 0, halfL: 0, halfW: 0, cosH: 1, sinH: 0 };
const _obbB: OBB2D = { x: 0, y: 0, halfL: 0, halfW: 0, cosH: 1, sinH: 0 };
const _obbTrailer: OBB2D = { x: 0, y: 0, halfL: 0, halfW: 0, cosH: 1, sinH: 0 };
const _obbManifold: OBBManifold = { nx: 0, ny: 0, penetration: 0, contactX: 0, contactY: 0 };

const INV_MASS_WEIGHT_BY_CLASS: Record<VehicleClass, number> = {
  motor: 1.0,
  car: 0.65,
  heavy: 0.25,
};

/**
 * Zero-GC 2D OBB/SAT separation across ALL vehicles in ALL zones (including intersection box,
 * exit legs, reversing, slip lanes, U-turns, and active heavy vehicle trailer OBBs).
 * Returns count of resolved overlapping pairs.
 */
export function resolveAllZoneOBBSeparation(
  vehicles: SimVehicle[],
  spatialHash: SpatialHashGrid,
  queryBuf: SimVehicle[],
  maxPushPerStep = 0.14,
  armsById?: Record<string, CompiledArmGeometry>
): number {
  const n = vehicles.length;
  if (n < 2) return 0;

  const cap = Number.isFinite(maxPushPerStep) && maxPushPerStep > 0 ? maxPushPerStep : 0.14;
  spatialHash.rebuild(vehicles);

  const getCenterlineMinLat = (v: SimVehicle): number | null => {
    const armGeom = armsById?.[v.originArm];
    if (!armGeom) return -1.55;
    const center = armGeom.inLaneCenters[v.laneIndex];
    if (center === undefined) return null;
    // Exact minimum lateralOffset before body crosses centerline (halfMedian)
    return armGeom.halfMedian - center + Math.min(0.1, v.width * 0.15);
  };

  const getCurbMaxLat = (v: SimVehicle): number | null => {
    const armGeom = armsById?.[v.originArm];
    if (!armGeom) return null;
    const center = armGeom.inLaneCenters[v.laneIndex];
    if (center === undefined) return null;
    // Exact maximum lateralOffset before body climbs onto the outer sidewalk
    return armGeom.halfMedian + armGeom.inWidth - center - Math.min(0.1, v.width * 0.15);
  };

  let resolvedPairs = 0;

  for (let i = 0; i < n; i++) {
    const a = vehicles[i];
    buildVehicleOBB(a, _obbA);
    const hasTrailerA = a.vClass === 'heavy' && buildTrailerOBB(a, _obbTrailer);
    const searchRadius = hasTrailerA
      ? Math.max(14.0, a.length + (a.trailerLength ?? 8.0) + 8.0)
      : Math.max(10.5, a.length + 7.5);

    spatialHash.queryRadius(a.x, a.y, searchRadius, queryBuf);

    for (let j = 0; j < queryBuf.length; j++) {
      const b = queryBuf[j];
      if (b.id === a.id) continue;

      let bObbBuilt = false;

      // 1. Vehicle-vs-vehicle separation (unordered pair checked once)
      if (b.id > a.id) {
        buildVehicleOBB(b, _obbB);
        bObbBuilt = true;
        if (testOBBOverlapSAT(_obbA, _obbB, _obbManifold) && _obbManifold.penetration > 1e-4) {
          let nx = _obbManifold.nx;
          let ny = _obbManifold.ny;
          const dx = _obbB.x - _obbA.x;
          const dy = _obbB.y - _obbA.y;
          if (dx * nx + dy * ny < 0) {
            nx = -nx;
            ny = -ny;
          }

          const push = Math.min(_obbManifold.penetration, cap);
          const wA = INV_MASS_WEIGHT_BY_CLASS[a.vClass];
          const wB = INV_MASS_WEIGHT_BY_CLASS[b.vClass];
          const invSumW = 1 / (wA + wB);
          const magA = push * (wA * invSumW);
          const magB = push * (wB * invSumW);

          const applyClampedObbShift = (
            v: SimVehicle,
            obb: OBB2D,
            sx: number,
            sy: number
          ): void => {
            if (v.isPlayerControlled) {
              v.x += sx;
              v.y += sy;
              return;
            }
            let cx = sx;
            let cy = sy;
            const onApproach =
              !v.hasExitedIntersection &&
              !v.isSlipLane &&
              !v.isUTurn &&
              v.distanceAlongPath < v.stopLineDist - 2.0;
            // Prevent pushing a non-overtaking vehicle deeper across centerline or onto outer sidewalk
            if (
              onApproach &&
              (!v.overtakeState || v.overtakeState === 'none')
            ) {
              const minLat = getCenterlineMinLat(v);
              const maxLat = getCurbMaxLat(v);
              const dLat = cx * obb.sinH - cy * obb.cosH;
              if (minLat !== null && dLat < 0 && v.lateralOffset + dLat < minLat) {
                const allowedDLat = Math.min(0, minLat - v.lateralOffset);
                const removeLat = dLat - allowedDLat;
                cx -= removeLat * obb.sinH;
                cy += removeLat * obb.cosH;
              } else if (maxLat !== null && dLat > 0 && v.lateralOffset + dLat > maxLat) {
                const allowedDLat = Math.max(0, maxLat - v.lateralOffset);
                const removeLat = dLat - allowedDLat;
                cx -= removeLat * obb.sinH;
                cy += removeLat * obb.cosH;
              }
            }
            // Prevent shoving vehicles backward past the spawn edge
            if (onApproach && v.distanceAlongPath <= 1.5) {
              const dFwd = cx * obb.cosH + cy * obb.sinH;
              if (dFwd < 0) {
                cx -= dFwd * obb.cosH;
                cy -= dFwd * obb.sinH;
              }
            }
            v.x += cx;
            v.y += cy;
            v.lateralOffset += cx * obb.sinH - cy * obb.cosH;
          };

          const shiftAX = -nx * magA;
          const shiftAY = -ny * magA;
          const shiftBX = nx * magB;
          const shiftBY = ny * magB;

          applyClampedObbShift(a, _obbA, shiftAX, shiftAY);
          applyClampedObbShift(b, _obbB, shiftBX, shiftBY);

          _obbA.x = a.x;
          _obbA.y = a.y;
          _obbB.x = b.x;
          _obbB.y = b.y;
          resolvedPairs++;
        }
      }

      // 2. Heavy trailer vs intruding vehicle (nudge ONLY the intruding vehicle away)
      if (hasTrailerA) {
        if (!bObbBuilt) {
          buildVehicleOBB(b, _obbB);
        }
        const tdx = _obbB.x - _obbTrailer.x;
        const tdy = _obbB.y - _obbTrailer.y;
        const maxR = _obbTrailer.halfL + _obbTrailer.halfW + _obbB.halfL + _obbB.halfW;
        if (tdx * tdx + tdy * tdy < maxR * maxR) {
          if (testOBBOverlapSAT(_obbTrailer, _obbB, _obbManifold) && _obbManifold.penetration > 1e-4) {
            let nx = _obbManifold.nx;
            let ny = _obbManifold.ny;
            if (tdx * nx + tdy * ny < 0) {
              nx = -nx;
              ny = -ny;
            }
            const push = Math.min(_obbManifold.penetration, cap);
            let shiftBX = nx * push;
            let shiftBY = ny * push;
            if (!b.isPlayerControlled) {
              const bOnApproach =
                !b.hasExitedIntersection &&
                !b.isSlipLane &&
                !b.isUTurn &&
                b.distanceAlongPath < b.stopLineDist - 2.0;
              if (
                bOnApproach &&
                (!b.overtakeState || b.overtakeState === 'none')
              ) {
                const minLatB = getCenterlineMinLat(b);
                const maxLatB = getCurbMaxLat(b);
                const dLat = shiftBX * _obbB.sinH - shiftBY * _obbB.cosH;
                if (minLatB !== null && dLat < 0 && b.lateralOffset + dLat < minLatB) {
                  const allowedDLat = Math.min(0, minLatB - b.lateralOffset);
                  const removeLat = dLat - allowedDLat;
                  shiftBX -= removeLat * _obbB.sinH;
                  shiftBY += removeLat * _obbB.cosH;
                } else if (maxLatB !== null && dLat > 0 && b.lateralOffset + dLat > maxLatB) {
                  const allowedDLat = Math.max(0, maxLatB - b.lateralOffset);
                  const removeLat = dLat - allowedDLat;
                  shiftBX -= removeLat * _obbB.sinH;
                  shiftBY += removeLat * _obbB.cosH;
                }
              }
              b.lateralOffset += shiftBX * _obbB.sinH - shiftBY * _obbB.cosH;
            }
            b.x += shiftBX;
            b.y += shiftBY;
            resolvedPairs++;
          }
        }
      }
    }
  }

  return resolvedPairs;
}
