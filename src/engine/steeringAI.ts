import { effClearanceWidth, getGlobalLat, SimVehicle } from './behaviors';
import { getDriverTraits } from './driverIntelligence';
import { WeatherPhysicsProfile } from './environmentDynamics';
import { WHEELBASE_BY_CLASS } from './lateralGuard';
import { buildTrailerOBB, OBB2D } from './obbCollision';
import { CompiledArmGeometry, CompiledMovementPath } from './topologyTypes';
import { VehicleClass } from './types';

export {
  WHEELBASE_BY_CLASS,
  isLateralMoveSafeAgainstNeighbors,
  clampCandidateLateralStep,
  resolvePairwiseLateralGuard,
  enforceParallelLateralSeparation,
  resolveAllZoneOBBSeparation,
} from './lateralGuard';
export type { LateralDecisionLike } from './lateralGuard';

export const BASE_LATERAL_ACCEL: Record<VehicleClass, number> = {
  motor: 2.45,
  car: 2.25,
  heavy: 1.4,
};

/**
 * Racing-game style curvature lookahead speed profiler.
 * Scans upcoming spline curvature across the vehicle's braking horizon and computes a smooth
 * cornering speed cap v = sqrt(a_lat_max(mu) / |kappa|) so vehicles brake BEFORE sharp apexes
 * and accelerate cleanly on corner exit.
 */
export function computeCurvatureTargetSpeed(
  v: SimVehicle,
  compiledPath: CompiledMovementPath | undefined,
  baseDesiredV: number,
  weather: WeatherPhysicsProfile
): number {
  if (!compiledPath) return baseDesiredV;

  const effDecel = Math.max(0.8, v.comfortDecel * weather.comfortDecelMult);
  const brakingHorizon = Math.min(34, Math.max(8, (v.speed * v.speed) / (2 * effDecel) + 6.0));
  const sNow = v.distanceAlongPath;
  const maxKappa = compiledPath.maxCurvatureInRange(sNow, sNow + brakingHorizon);
  if (maxKappa < 1e-3) return baseDesiredV;

  const traits = getDriverTraits(v);
  const aLatMax = BASE_LATERAL_ACCEL[v.vClass] * traits.lateralGripComfortMult * weather.lateralGripMult;
  const minCornerV = v.vClass === 'heavy' ? 3.4 : 4.0;
  const cornerV = Math.max(minCornerV, Math.sqrt(aLatMax / maxKappa));

  if (cornerV >= baseDesiredV) return baseDesiredV;

  // Smooth distance-based deceleration envelope into the turn apex
  const distToCurveStart = Math.max(0, compiledPath.stopLineDist - sNow);
  if (distToCurveStart > 0.5) {
    // Kinematic ramp: v_entry = sqrt(v_corner^2 + 2 * b_gentle * dist)
    const gentleB = effDecel * 0.72;
    const rampV = Math.sqrt(cornerV * cornerV + 2 * gentleB * distToCurveStart);
    return Math.min(baseDesiredV, rampV);
  }

  return Math.min(baseDesiredV, cornerV);
}

/**
 * GTA / Racing-style Pure Pursuit smooth lateral + bicycle yaw controller.
 * Computes smooth lateral motion toward `targetLateralOffset` constrained by vehicle wheelbase,
 * max steering angle, and steering rate limit, preventing unnatural jerky lane snaps.
 */
export function computePurePursuitLateralStep(
  v: SimVehicle,
  dt: number,
  weather: WeatherPhysicsProfile
): { nextLatVel: number; stepLat: number; steerAngle: number } {
  const latDiff = v.targetLateralOffset - v.lateralOffset;
  const returningFromOncoming =
    v.overtakeState === 'merge_back' ||
    v.overtakeState === 'abort' ||
    ((Boolean(v.crossingMarking) || v.lateralOffset < -0.75) &&
      Math.abs(v.targetLateralOffset) < Math.abs(v.lateralOffset) - 0.05);
  if (Math.abs(latDiff) <= 0.008 || (!returningFromOncoming && !v.isReversing && v.speed <= 0.1)) {
    const damped = v.lateralVelocity * Math.max(0, 1 - 12 * dt);
    return { nextLatVel: Math.abs(damped) < 0.01 ? 0 : damped, stepLat: 0, steerAngle: 0 };
  }

  const traits = getDriverTraits(v);
  // If forced to slow/stop while returning from the oncoming lane / crossing marking / reversing, allow low-speed evasive slide
  const effSpeed = returningFromOncoming || v.isReversing ? Math.max(v.speed, 2.4) : v.speed;
  const wheelbase = WHEELBASE_BY_CLASS[v.vClass];
  // Dynamic lookahead scales with speed and driver archetype comfort
  const rawLookahead = effSpeed * (v.vClass === 'heavy' ? 0.68 : 0.52) + wheelbase * 1.1;
  const lookahead = Math.max(
    v.vClass === 'motor' ? 2.0 : 3.0,
    Math.min(15.0, rawLookahead * traits.lookaheadMult)
  );

  // Target point relative to vehicle frame: (lookahead forward, latDiff leftward)
  const alpha = Math.atan2(-latDiff, lookahead); // CCW negative = leftward in Canvas Y-down
  const curvature = (2 * Math.sin(alpha)) / lookahead;
  const maxSteer = v.vClass === 'motor' ? 0.44 : v.vClass === 'car' ? 0.36 : 0.28;
  const desiredSteer = Math.max(-maxSteer, Math.min(maxSteer, Math.atan(curvature * wheelbase)));

  // Steering rate limiter (realistic steering wheel turn speed)
  const prevSteer = v.steerAngle ?? 0;
  const maxSteerRate = (v.vClass === 'motor' ? 3.2 : v.vClass === 'car' ? 2.4 : 1.5) * traits.steerRateMult * weather.friction;
  const steerDelta = Math.max(-maxSteerRate * dt, Math.min(maxSteerRate * dt, desiredSteer - prevSteer));
  const steerAngle = prevSteer + steerDelta;

  // Convert steering angle to lateral velocity capped by wet-road lateral grip
  const maxLatSpeed =
    Math.min(
      v.vClass === 'motor' ? 2.6 : v.vClass === 'car' ? 2.35 : 1.55,
      effSpeed * 0.58
    ) *
    (0.9 + 0.1 * traits.steerRateMult) *
    Math.sqrt(weather.friction);
  const rawLatVel = -Math.sin(steerAngle) * Math.max(effSpeed, 1.5) * 1.35;
  // Blend with proportional damping near target so we never overshoot targetLateralOffset
  const propCap = Math.max(-maxLatSpeed, Math.min(maxLatSpeed, latDiff * 3.4));
  const desiredLatVel =
    Math.abs(latDiff) < 0.45
      ? propCap
      : Math.max(-maxLatSpeed, Math.min(maxLatSpeed, rawLatVel * 0.55 + propCap * 0.45));

  const maxLatAccel = (v.vClass === 'motor' ? 5.2 : 4.2) * (0.85 + 0.15 * traits.steerRateMult) * weather.friction;
  const dvLat = desiredLatVel - v.lateralVelocity;
  const nextLatVel = v.lateralVelocity + Math.sign(dvLat) * Math.min(Math.abs(dvLat), maxLatAccel * dt);
  const stepLat = nextLatVel * dt;

  return { nextLatVel, stepLat, steerAngle };
}

/**
 * Computes intent-aware world velocity (vx, vy) incorporating lateral steering motion
 * and upcoming curve turning tangent when approaching or inside a turning maneuver.
 */
function computeIntendedVelocity(v: SimVehicle, horizonSample: number): { vx: number; vy: number } {
  let effHeading = v.heading;
  if (
    v.compiledPath &&
    v.turn !== 'straight' &&
    v.speed > 1.2 &&
    v.distanceAlongPath > v.stopLineDist - 2.0 &&
    !v.hasExitedIntersection
  ) {
    const lookDist = Math.min(v.exitLineDist, v.distanceAlongPath + Math.max(1.2, v.speed * horizonSample * 0.6));
    const ahead = v.compiledPath.sample(lookDist);
    effHeading = ahead.heading;
  }
  const cosH = Math.cos(effHeading);
  const sinH = Math.sin(effHeading);
  // Canvas LHT outward-left normal of heading is (sin h, -cos h)
  const latVx = sinH * v.lateralVelocity * 0.75;
  const latVy = -cosH * v.lateralVelocity * 0.75;
  return {
    vx: cosH * v.speed + latVx,
    vy: sinH * v.speed + latVy,
  };
}

export interface LateralOffsetBounds {
  minOffsetDelta: number;
  maxOffsetDelta: number;
}

export interface PredictiveConflict2DResult {
  brakeGap: number;
  speedCap: number;
  evasiveLatDelta: number;
  evasiveUrgency: number;
}

const EVASIVE_CLASS_SHARE: Record<VehicleClass, number> = {
  motor: 0.85,
  car: 0.55,
  heavy: 0.22,
};

interface SweptConflictDetails {
  willCollide: boolean;
  ttc: number;
  minDist: number;
  px: number;
  py: number;
  safeR: number;
  forwardAtT: number;
}

function computeSweptConflictDetails(
  a: SimVehicle,
  b: SimVehicle,
  maxHorizon: number
): SweptConflictDetails {
  const cosA = Math.cos(a.heading);
  const sinA = Math.sin(a.heading);

  const velA = computeIntendedVelocity(a, maxHorizon);
  const velB = computeIntendedVelocity(b, maxHorizon);

  const rx = b.x - a.x;
  const ry = b.y - a.y;
  const vx = velB.vx - velA.vx;
  const vy = velB.vy - velA.vy;

  const v2 = vx * vx + vy * vy;
  let tStar = 0;
  if (v2 > 1e-4) {
    tStar = Math.max(0, Math.min(maxHorizon, -(rx * vx + ry * vy) / v2));
  }

  const px = rx + vx * tStar;
  const py = ry + vy * tStar;
  const minDist = Math.hypot(px, py);

  const aEffW = effClearanceWidth(a);
  const bEffW = effClearanceWidth(b);
  // Tight lateral-aware collision envelope so parallel lanes never false-trigger swept conflict
  const safeR = (aEffW + bEffW) * 0.5 + 0.45;

  // Check if B is genuinely ahead of A along A's heading at tStar and moving across A's path
  const forwardAtT = px * cosA + py * sinA;
  const willCollide =
    minDist < safeR &&
    forwardAtT > 0.2 &&
    forwardAtT < a.length * 0.5 + b.length * 0.5 + 3.0 &&
    tStar > 0.04;

  return { willCollide, ttc: tStar, minDist, px, py, safeR, forwardAtT };
}

/**
 * Intent-aware predictive swept-position check at horizons up to maxHorizon for proactive 2D collision avoidance.
 * Incorporates lateral velocity, lane-change/turning spline trajectory, and returns predicted time-to-conflict.
 */
export function predictSweptCollisionTTC(
  a: SimVehicle,
  b: SimVehicle,
  maxHorizon = 1.4
): { willCollide: boolean; ttc: number; minDist: number } {
  const res = computeSweptConflictDetails(a, b, maxHorizon);
  return { willCollide: res.willCollide, ttc: res.ttc, minDist: res.minDist };
}

function chooseDeadCenterEscapeSign(
  v: SimVehicle,
  dotHeading: number,
  effMinDelta: number,
  effMaxDelta: number,
  hasBounds: boolean
): number {
  const negRoom = hasBounds ? Math.max(0, -effMinDelta) : 0.85;
  const posRoom = hasBounds ? Math.max(0, effMaxDelta) : 0.85;
  if (negRoom < 0.08 && posRoom >= 0.12) return 1;
  if (posRoom < 0.08 && negRoom >= 0.12) return -1;

  // For opposing head-on alignments in LHT, both keeping to their own outward-left (+1) yields opposite world escapes
  if (dotHeading < -0.35 && posRoom >= 0.12) return 1;

  if (v.turn === 'left') return 1;
  if (v.turn === 'right' || v.turn === 'uturn') return -1;
  return v.id % 2 === 0 ? 1 : -1;
}

/**
 * Proactive 2D predictive collision scan for intersection box crossings, merges, and lane sweeps.
 * Combines intent-aware longitudinal braking with Hybrid ORCA / Asymmetric Velocity-Obstacle
 * 2D lateral evasion in LHT Canvas Y-down coordinates (+lateralOffset = outward-left normal).
 */
export function evaluatePredictiveConflict2D(
  v: SimVehicle,
  nearby: readonly SimVehicle[],
  weather: WeatherPhysicsProfile,
  bounds?: LateralOffsetBounds
): PredictiveConflict2DResult {
  let brakeGap = Infinity;
  let speedCap = Infinity;
  if (v.speed < 0.4 || v.isReversing) {
    return { brakeGap, speedCap, evasiveLatDelta: 0, evasiveUrgency: 0 };
  }

  const vNearOrInBox = v.distanceAlongPath > v.stopLineDist - 7.0 && !v.hasExitedIntersection;
  const vManeuvering =
    Boolean(v.laneChangeDir) ||
    Boolean(v.overtakeState && v.overtakeState !== 'none') ||
    Boolean(v.crossingMarking);

  if (!vNearOrInBox && !vManeuvering) {
    return { brakeGap, speedCap, evasiveLatDelta: 0, evasiveUrgency: 0 };
  }

  const traits = getDriverTraits(v);
  const cosV = Math.cos(v.heading);
  const sinV = Math.sin(v.heading);
  const baseHorizon = Math.min(1.35, 0.75 + v.speed * 0.04) * weather.reactionMult;
  const allowBraking = v.speed >= 1.1;

  const hasBounds = Boolean(bounds);
  const rawMinB = bounds ? Math.min(bounds.minOffsetDelta, bounds.maxOffsetDelta) : -0.85;
  const rawMaxB = bounds ? Math.max(bounds.minOffsetDelta, bounds.maxOffsetDelta) : 0.85;
  const effMinDelta = Math.max(-0.85, rawMinB);
  const effMaxDelta = Math.min(0.85, rawMaxB);

  let maxUrgency = 0;
  let posPush = 0;
  let negPush = 0;

  for (let i = 0; i < nearby.length; i++) {
    const other = nearby[i];
    if (other.id === v.id || other.isReversing) continue;

    const otherInBox = other.distanceAlongPath >= other.stopLineDist - 2.0 && !other.hasExitedIntersection;
    const minOtherSpeed = otherInBox && vNearOrInBox ? 0.4 : 0.7;
    if (other.speed < minOtherSpeed) continue;

    // Skip vehicles safely parallel in same-arm lanes unless one is changing lanes or crossing markings
    const sameArm = other.originArm === v.originArm;
    const otherHasIntentShift =
      Boolean(other.laneChangeDir) ||
      Math.abs(other.targetLateralOffset - other.lateralOffset) > 0.35;
    const otherManeuvering =
      otherHasIntentShift ||
      Boolean(other.overtakeState && other.overtakeState !== 'none') ||
      Boolean(other.crossingMarking);
    const inBoxMultiLane =
      v.distanceAlongPath > v.stopLineDist - 4.0 &&
      !v.hasExitedIntersection &&
      v.laneIndex !== other.laneIndex;
    if (sameArm && !vManeuvering && !otherManeuvering && v.turn === other.turn && !inBoxMultiLane) continue;

    // Skip diverging turners on approach already separating smoothly away toward their turn side
    if (
      sameArm &&
      v.distanceAlongPath < v.stopLineDist - 3.5 &&
      other.distanceAlongPath < other.stopLineDist - 3.5 &&
      v.turn !== other.turn &&
      !other.laneChangeDir &&
      Math.abs(other.lateralOffset - v.lateralOffset) > 0.55 &&
      Math.sign(other.lateralVelocity) === Math.sign(other.lateralOffset - v.lateralOffset)
    ) {
      continue;
    }

    // Avoid cross-arm false triggers for vehicles still comfortably behind their red stop line
    if (!sameArm && other.distanceAlongPath + other.length * 0.5 < other.stopLineDist - 1.5 && !other.isSlipLane) {
      continue;
    }

    const dx = other.x - v.x;
    const dy = other.y - v.y;
    const fwd = dx * cosV + dy * sinV;
    if (fwd < -0.5 || fwd > 18.0) continue;

    const dot = cosV * Math.cos(other.heading) + sinV * Math.sin(other.heading);
    // For non-merging, non-maneuvering opposite streams, oncoming FSM/defensive yield already handles it
    if (dot < -0.55 && !vManeuvering && !otherManeuvering) continue;

    const scanHorizon = otherHasIntentShift ? Math.min(1.55, baseHorizon * 1.15) : baseHorizon;
    const pred = computeSweptConflictDetails(v, other, scanHorizon);
    const ttcBrakeCap = otherHasIntentShift ? 1.25 : 1.1;
    const hasSweptConflict = pred.willCollide && pred.ttc <= scanHorizon;

    const inBoxOrMerge =
      v.distanceAlongPath > v.stopLineDist - 4.0 ||
      other.distanceAlongPath > other.stopLineDist - 4.0 ||
      !sameArm ||
      v.destArm === other.destArm;
    const shearPred =
      !hasSweptConflict && scanHorizon < 1.35 && inBoxOrMerge
        ? computeSweptConflictDetails(v, other, 1.35)
        : pred;
    const isDiagonalOrShear =
      dot < 0.9 ||
      Boolean(v.laneChangeDir) ||
      otherHasIntentShift ||
      v.turn !== other.turn ||
      shearPred.minDist < shearPred.safeR - 0.1;
    const hasShearConflict =
      inBoxOrMerge &&
      isDiagonalOrShear &&
      shearPred.minDist < shearPred.safeR + 0.55 &&
      shearPred.ttc < 1.35 &&
      shearPred.ttc > 0.04 &&
      shearPred.forwardAtT > -v.length * 0.35;

    if (!hasSweptConflict && !hasShearConflict) continue;

    // Priority tiebreak: straight > right/left, non-maneuvering > maneuvering, closer to exit > farther
    const vPriorityBoost = (v.turn === 'straight' ? 2 : 0) + (vManeuvering ? -1 : 1);
    const oPriorityBoost = (other.turn === 'straight' ? 2 : 0) + (otherManeuvering ? -1 : 1);
    const vRem = v.exitLineDist - v.distanceAlongPath;
    const oRem = other.exitLineDist - other.distanceAlongPath;

    let yieldForBrake = true;
    if (vPriorityBoost > oPriorityBoost && other.speed < v.speed * 1.1) {
      yieldForBrake = false;
    } else if (vPriorityBoost === oPriorityBoost && vRem < oRem - 1.0) {
      yieldForBrake = false;
    }

    if (allowBraking && other.speed >= 0.7 && pred.willCollide && pred.ttc <= ttcBrakeCap && yieldForBrake) {
      const estGap = Math.max(0.3, fwd - (v.length + other.length) * 0.5 - 0.35);
      if (estGap < brakeGap) {
        brakeGap = estGap;
        speedCap = Math.min(speedCap, Math.max(1.8, pred.ttc * 4.5));
      }
    }

    // Hybrid ORCA lateral evasion vector in LHT (+lateralOffset = outward-left normal (sinV, -cosV))
    // Restrict same-arm approach evasion to genuine box entry (> stopLineDist - 2m) or active lane/overtake maneuvers
    const allowOrcaAgainstOther =
      !sameArm ||
      v.distanceAlongPath > v.stopLineDist - 2.0 ||
      v.hasExitedIntersection ||
      vManeuvering;
    if (!allowOrcaAgainstOther) continue;

    const activePred = hasSweptConflict ? pred : shearPred;
    const activeHorizon = hasSweptConflict ? scanHorizon : Math.max(scanHorizon, 1.35);
    const u = Math.max(0, Math.min(1, 1 - activePred.ttc / Math.max(0.1, activeHorizon)));
    if (u <= 0) continue;

    const latAtTStar = activePred.px * sinV - activePred.py * cosV;
    const escapeSign =
      Math.abs(latAtTStar) < 0.08
        ? chooseDeadCenterEscapeSign(v, dot, effMinDelta, effMaxDelta, hasBounds)
        : latAtTStar > 0
          ? -1
          : 1;

    let priorityWeight: number;
    if (vPriorityBoost > oPriorityBoost) {
      priorityWeight = 0.25;
    } else if (vPriorityBoost < oPriorityBoost || vManeuvering) {
      priorityWeight = vPriorityBoost < oPriorityBoost ? 1.0 : 0.9;
    } else if (vRem < oRem - 1.0) {
      priorityWeight = 0.35;
    } else if (oRem < vRem - 1.0) {
      priorityWeight = 0.95;
    } else {
      priorityWeight = 0.65;
    }

    const overlapSeverity = Math.max(0.15, activePred.safeR + 0.4 - activePred.minDist);
    const mag = Math.min(
      0.85,
      EVASIVE_CLASS_SHARE[v.vClass] * traits.evasiveShareMult * priorityWeight * u * overlapSeverity
    );

    if (u > maxUrgency) maxUrgency = u;
    if (escapeSign > 0) {
      if (mag > posPush) posPush = mag;
    } else {
      if (mag > negPush) negPush = mag;
    }
  }

  let evasiveLatDelta = 0;
  let evasiveUrgency = 0;
  if (maxUrgency > 0) {
    const rawDelta = Math.max(-0.85, Math.min(0.85, posPush - negPush));
    if (hasBounds) {
      // Never flip evasion sign into a blocked direction toward the threat
      if ((rawDelta > 0 && effMaxDelta <= 0) || (rawDelta < 0 && effMinDelta >= 0)) {
        evasiveLatDelta = 0;
      } else {
        evasiveLatDelta = Math.max(effMinDelta, Math.min(effMaxDelta, rawDelta));
      }
    } else {
      evasiveLatDelta = rawDelta;
    }

    if (Math.abs(evasiveLatDelta) < 1e-4) {
      evasiveLatDelta = 0;
      evasiveUrgency = 0;
    } else {
      evasiveUrgency = maxUrgency;
    }
  }

  return { brakeGap, speedCap, evasiveLatDelta, evasiveUrgency };
}

/**
 * Combines a baseline lateral target with an ORCA evasive delta and clamps strictly inside road/lane bounds.
 */
export function computeSafeLateralTarget(
  v: SimVehicle,
  baseTargetLat: number,
  evasiveDelta: number,
  minLatBound: number,
  maxLatBound: number
): number {
  const lo = Math.min(minLatBound, maxLatBound);
  const hi = Math.max(minLatBound, maxLatBound);
  if (v.isReversing || v.speed < 0.4) {
    return Math.max(lo, Math.min(hi, baseTargetLat));
  }
  let effDelta = evasiveDelta;
  if ((v.overtakeState === 'merge_back' || v.overtakeState === 'abort') && effDelta < 0) {
    effDelta = 0;
  }
  return Math.max(lo, Math.min(hi, baseTargetLat + effDelta));
}

/**
 * Wide-Turn Off-Tracking & Pre-Swing Kinematics (Phase 4) for long heavy vehicles (bus/truck).
 * Gently swings away from the turn apex 2-15m before the stop line when adjacent lateral space is clear
 * to increase effective turning radius and reduce curb/inner-corner off-tracking, then tapers cleanly
 * back to lane center inside the turning arc.
 */
export function computeHeavyWideTurnTargetOffset(
  v: SimVehicle,
  armGeom: CompiledArmGeometry | undefined,
  nearby: readonly SimVehicle[],
  lw: number
): { wideOffset: number; state: 'none' | 'pre_swing' | 'turning' } {
  if (v.vClass !== 'heavy' || v.isSlipLane || v.isUTurn || (v.turn !== 'left' && v.turn !== 'right')) {
    return { wideOffset: 0, state: 'none' };
  }
  if (v.hasExitedIntersection || v.distanceAlongPath >= v.exitLineDist) {
    return { wideOffset: 0, state: 'none' };
  }

  const distToStop = v.stopLineDist - v.distanceAlongPath;
  if (v.distanceAlongPath >= v.stopLineDist - 1.0) {
    return { wideOffset: 0, state: 'turning' };
  }
  if (distToStop > 16.0 || !armGeom) {
    return { wideOffset: 0, state: 'none' };
  }

  const armLw = armGeom.def.inLaneWidths[v.laneIndex] ?? lw;
  const laneCenter = armGeom.inLaneCenters[v.laneIndex] ?? getGlobalLat(v.laneIndex, 0, armLw);
  const myHalfW = effClearanceWidth(v) * 0.5 + 0.18;
  const minGlobal = armGeom.halfMedian + myHalfW;
  const maxGlobal = armGeom.halfMedian + armGeom.inWidth - myHalfW;
  if (maxGlobal <= minGlobal + 0.25) {
    return { wideOffset: 0, state: 'none' };
  }

  const traits = getDriverTraits(v);
  // Left turn (curb-hugging in LHT) swings slightly inward (-); Right turn swings slightly outward (+)
  const swingDir = v.turn === 'left' ? -1 : 1;
  const desiredSwingMag = (armGeom.def.inLanes >= 2 ? 0.52 : 0.36) * traits.wideSwingScale;
  const ramp =
    distToStop > 4.0
      ? Math.max(0, Math.min(1, (16.0 - distToStop) / 10.0))
      : Math.max(0.25, (distToStop - 1.0) / 3.0);
  const rawGlobalTarget = laneCenter + swingDir * desiredSwingMag * ramp;
  const clampedGlobal = Math.max(minGlobal, Math.min(maxGlobal, rawGlobalTarget));
  const candOffset = clampedGlobal - laneCenter;
  if (Math.abs(candOffset) < 0.08) {
    return { wideOffset: 0, state: 'none' };
  }

  // Verify no nearby same-arm vehicle occupies the swing-out corridor
  const bandMin = Math.min(laneCenter + v.lateralOffset, clampedGlobal);
  const bandMax = Math.max(laneCenter + v.lateralOffset, clampedGlobal);
  for (let i = 0; i < nearby.length; i++) {
    const other = nearby[i];
    if (other.id === v.id || other.originArm !== v.originArm) continue;
    if (other.distanceAlongPath >= other.stopLineDist + 1.0) continue;
    if (Math.abs(other.distanceAlongPath - v.distanceAlongPath) > (v.length + other.length) * 0.5 + 3.5) {
      continue;
    }
    const oLw = armGeom.def.inLaneWidths[other.laneIndex] ?? lw;
    const oGlobal = getGlobalLat(other.laneIndex, other.lateralOffset, oLw, armGeom.inLaneCenters);
    const minSep = (effClearanceWidth(v) + effClearanceWidth(other)) * 0.5 + 0.32;
    if (oGlobal >= bandMin - minSep && oGlobal <= bandMax + minSep) {
      // Keep current partial swing if already shifted, otherwise abort pre-swing cleanly
      return { wideOffset: 0, state: 'none' };
    }
  }

  return { wideOffset: candOffset, state: 'pre_swing' };
}

const _tailSwingTrailerOBB: OBB2D = { x: 0, y: 0, halfL: 0, halfW: 0, cosH: 1, sinH: 0 };

/**
 * 2D Pure Pursuit bicycle steering controller along any arc-length parameterized path.
 * Targets a dynamic lookahead point shifted laterally along Canvas Y-down LHT outward-left normal
 * `(sin h, -cos h)`, converts Pure Pursuit curvature `2*sin(alpha)/L_d` to front-wheel angle
 * `atan(kappa * wheelbase)`, and clamps by class max steer & weather-scaled steering rate.
 */
export function computePurePursuit2DSteer(
  v: SimVehicle,
  path: { totalPathLength: number; sample: (d: number) => { x: number; y: number; heading: number } },
  desiredLatOffset: number,
  dt: number,
  weather: WeatherPhysicsProfile
): { steerAngle: number; targetX: number; targetY: number } {
  const traits = getDriverTraits(v);
  const wheelbase = WHEELBASE_BY_CLASS[v.vClass];
  const speed = Math.max(0, v.speed);
  const effSpeed = v.isReversing ? Math.max(speed, 2.0) : speed;

  const rawLookahead =
    effSpeed * (v.vClass === 'heavy' ? 0.68 : v.vClass === 'car' ? 0.56 : 0.48) +
    wheelbase * 1.15;
  const inTightLeftTurn =
    v.turn === 'left' &&
    !v.isSlipLane &&
    !v.isReversing &&
    v.distanceAlongPath > v.stopLineDist - 2.0 &&
    !v.hasExitedIntersection;
  const lookahead = inTightLeftTurn
    ? Math.max(v.vClass === 'motor' ? 1.8 : v.vClass === 'heavy' ? 3.2 : 2.3, Math.min(4.2, rawLookahead * 0.68))
    : Math.max(
        v.vClass === 'motor' ? 2.2 : v.vClass === 'heavy' ? 4.2 : 3.0,
        Math.min(18.0, rawLookahead * traits.lookaheadMult)
      );

  const rawTargetDist = v.distanceAlongPath + (v.isReversing ? -lookahead : lookahead);
  const clampedDist = Math.max(0, Math.min(path.totalPathLength, rawTargetDist));
  const sample = path.sample(clampedDist);
  const overshoot = rawTargetDist - clampedDist;

  // Extend straight along tangent when lookahead runs past path bounds to avoid target collapse
  const baseX = sample.x + Math.cos(sample.heading) * overshoot;
  const baseY = sample.y + Math.sin(sample.heading) * overshoot;
  // Free-arc apex variation so vehicles don't trace identical rails through turns
  let apexShift = 0;
  if (
    !v.isReversing &&
    v.turn !== 'straight' &&
    v.turnApexBias &&
    v.exitLineDist > v.stopLineDist + 1.0 &&
    clampedDist > v.stopLineDist &&
    clampedDist < v.exitLineDist
  ) {
    const turnProg = (clampedDist - v.stopLineDist) / (v.exitLineDist - v.stopLineDist);
    // Motors clip an early apex; heavy trucks swing late to protect rear axle off-tracking
    const shapedProg =
      v.vClass === 'motor'
        ? Math.pow(turnProg, 0.72)
        : v.vClass === 'heavy'
          ? Math.pow(turnProg, 1.38)
          : turnProg;
    apexShift = v.turnApexBias * Math.sin(Math.PI * shapedProg);
  }
  // Subtle OU human steering wander only while cruising straight outside the box
  const wanderShift =
    !v.isReversing && v.turn === 'straight' && v.speed > 2.2 && !v.hasExitedIntersection
      ? (v.wanderOffset ?? 0) * (v.vClass === 'motor' ? 1.15 : v.vClass === 'heavy' ? 0.45 : 0.85)
      : 0;
  const effLatOffset = desiredLatOffset + apexShift + wanderShift;
  // Canvas Y-down LHT outward-left normal of heading is (sin h, -cos h)
  const targetX = baseX + Math.sin(sample.heading) * effLatOffset;
  const targetY = baseY - Math.cos(sample.heading) * effLatOffset;

  const dx = targetX - v.x;
  const dy = targetY - v.y;
  const cosH = Math.cos(v.heading);
  const sinH = Math.sin(v.heading);
  const localFwd = dx * cosH + dy * sinH;
  const localRight = -dx * sinH + dy * cosH; // +right = CW (+steer), -left = CCW (-steer) in Canvas Y-down
  const distToTarget = Math.hypot(localFwd, localRight);

  // Align with MAX_WHEEL_ANGLE (0.72 rad) in vehicleKinematics so tight LHT left turns stay in lane
  const maxSteer = v.vClass === 'motor' ? 0.7 : v.vClass === 'car' ? 0.68 : 0.64;
  let desiredSteer = 0;
  if (distToTarget > 1e-3) {
    const effLd = Math.max(wheelbase * 0.85, distToTarget);
    const alpha = v.isReversing
      ? Math.atan2(localRight, Math.max(0.5, -localFwd))
      : Math.atan2(localRight, localFwd);
    const kappa = (2 * Math.sin(alpha)) / effLd;
    desiredSteer = Math.max(-maxSteer, Math.min(maxSteer, Math.atan(kappa * wheelbase)));
  }

  const prevSteer = v.steerAngle ?? 0;
  const safeDt = dt > 0 && Number.isFinite(dt) ? dt : 0;
  const baseSteerRate = v.vClass === 'motor' ? 4.0 : v.vClass === 'car' ? 3.2 : 2.1;
  const maxSteerRate =
    (inTightLeftTurn ? baseSteerRate * 1.25 : baseSteerRate) *
    traits.steerRateMult *
    Math.max(0.25, weather.friction);
  const maxDelta = maxSteerRate * safeDt;
  const steerDelta = Math.max(-maxDelta, Math.min(maxDelta, desiredSteer - prevSteer));
  const steerAngle = Math.max(-maxSteer, Math.min(maxSteer, prevSteer + steerDelta));

  return { steerAngle, targetX, targetY };
}

/**
 * Computes extra lateral clearance buffer and gentle speed cap when near a turning heavy vehicle
 * with an active articulated trailer, helping adjacent traffic avoid swinging tail clips.
 */
export function computeTrailerTailSwingHazard(
  v: SimVehicle,
  neighbors: readonly SimVehicle[]
): { latBuffer: number; speedCap: number } {
  let latBuffer = 0;
  let speedCap = Infinity;
  if (neighbors.length === 0) return { latBuffer, speedCap };

  const myHalfW = effClearanceWidth(v) * 0.5;
  const myHalfL = v.length * 0.5;

  for (let i = 0; i < neighbors.length; i++) {
    const other = neighbors[i];
    if (other.id === v.id || other.vClass !== 'heavy') continue;
    if (!buildTrailerOBB(other, _tailSwingTrailerOBB)) continue;

    const steerMag = Math.abs(other.steerAngle ?? 0);
    const cosO = Math.cos(other.heading);
    const sinO = Math.sin(other.heading);
    const articAngle = Math.abs(
      Math.atan2(
        sinO * _tailSwingTrailerOBB.cosH - cosO * _tailSwingTrailerOBB.sinH,
        cosO * _tailSwingTrailerOBB.cosH + sinO * _tailSwingTrailerOBB.sinH
      )
    );
    const inTurnArc =
      other.turn !== 'straight' &&
      other.distanceAlongPath > other.stopLineDist - 4.0 &&
      !other.hasExitedIntersection;

    if (steerMag <= 0.08 && articAngle <= 0.07 && !inTurnArc) continue;

    const rdx = v.x - _tailSwingTrailerOBB.x;
    const rdy = v.y - _tailSwingTrailerOBB.y;
    const maxDist = _tailSwingTrailerOBB.halfL + myHalfL + 5.5;
    if (rdx * rdx + rdy * rdy > maxDist * maxDist) continue;

    const fwdT = rdx * _tailSwingTrailerOBB.cosH + rdy * _tailSwingTrailerOBB.sinH;
    if (fwdT > _tailSwingTrailerOBB.halfL + myHalfL + 1.5 || fwdT < -(_tailSwingTrailerOBB.halfL + myHalfL + 3.2)) {
      continue;
    }

    const latT = Math.abs(-rdx * _tailSwingTrailerOBB.sinH + rdy * _tailSwingTrailerOBB.cosH);
    const baseSide = _tailSwingTrailerOBB.halfW + myHalfW;
    if (latT >= baseSide + 2.8) continue;

    const turnIntensity = Math.min(1, Math.max(steerMag / 0.28, articAngle / 0.45, inTurnArc ? 0.45 : 0));
    const proxFactor = Math.max(0, Math.min(1, 1 - Math.max(0, latT - baseSide) / 2.8));
    const hazard = turnIntensity * (0.45 + 0.55 * proxFactor);

    const candLatBuf = Math.min(1.35, 0.35 + hazard * 0.95);
    const candSpeedCap = Math.max(2.6, 8.5 - hazard * 5.2);
    if (candLatBuf > latBuffer) latBuffer = candLatBuf;
    if (candSpeedCap < speedCap) speedCap = candSpeedCap;
  }

  return { latBuffer, speedCap };
}
