/**
 * Zero-GC 2D Vehicle Kinematics helpers:
 *   - Kinematic bicycle model yaw integration
 *   - Physically grounded rear-axle off-tracking inner sweep offset
 *   - Articulated heavy vehicle trailer hitch dynamics (anti-jackknife clamped)
 *   - Spring-damped motorcycle roll/lean angle with low-speed weave damping
 *   - Interpolation pose capture for fixed-timestep rendering
 */

import { computeFrictionCircleClamp } from './tirePhysics';

export interface BicyclePose {
  x: number;
  y: number;
  heading: number;
  wheelAngle: number;
}

export interface Bicycle2DStepResult {
  slipRatio: number;
  slipAngle: number;
  gLat: number;
  gLon: number;
  isSliding: boolean;
  absActive: boolean;
}

type VehicleClassLite = 'motor' | 'car' | 'heavy';

const TWO_PI = Math.PI * 2;
const GRAVITY = 9.81;
const MAX_WHEEL_ANGLE = 0.72; // ~41.2 deg lock
const MAX_SLIP_ANGLE_RAD = 0.55;
const MAX_ARTICULATION_RAD = 0.85; // ~48.7 deg anti-jackknife clamp
const MAX_MOTOR_LEAN_RAD = 0.42; // ~24 deg roll cap
const HEAVY_TRAILER_MIN_LENGTH = 8.0;
const TRAILER_LENGTH_RATIO = 0.42;
const MOTOR_WHEELBASE_M = 1.35;
const CAR_WHEELBASE_M = 2.7;
const HEAVY_WHEELBASE_M = 5.4;

function getWheelbase(vClass: VehicleClassLite): number {
  if (vClass === 'motor') return MOTOR_WHEELBASE_M;
  if (vClass === 'heavy') return HEAVY_WHEELBASE_M;
  return CAR_WHEELBASE_M;
}

function wrapAngle(angle: number): number {
  let a = angle % TWO_PI;
  if (a > Math.PI) a -= TWO_PI;
  else if (a <= -Math.PI) a += TWO_PI;
  return a;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function smoothstep01(t: number): number {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

/**
 * Integrates one step of the 2D kinematic bicycle model heading equation:
 *   `dHeading / dt = (speed / wheelbase) * tan(wheelAngle)`
 */
export function stepBicycleHeading(
  curHeading: number,
  wheelAngle: number,
  speed: number,
  wheelbase: number,
  dt: number
): number {
  if (!Number.isFinite(dt) || dt <= 0 || !Number.isFinite(speed)) {
    return wrapAngle(curHeading);
  }
  const safeL = wheelbase > 0.5 && Number.isFinite(wheelbase) ? wheelbase : 2.7;
  const clampedWheel = clamp(wheelAngle, -MAX_WHEEL_ANGLE, MAX_WHEEL_ANGLE);
  const dHeading = (speed / safeL) * Math.tan(clampedWheel) * dt;
  return wrapAngle(curHeading + dHeading);
}

/**
 * Computes a subtle, physically grounded signed rear-axle off-tracking offset (meters)
 * for vehicles negotiating a turn arc, replacing artificial cosine pinch heuristics.
 *
 * Sign follows Canvas Y-down right-hand lane normal:
 *   - `'left'` turn -> negative offset (pulls toward inner/left side of turn)
 *   - `'right'` turn -> positive offset (pulls toward inner/right side of turn)
 *   - `'straight'` or motorcycles -> `0`
 *
 * Magnitude is based on steady-state bicycle off-tracking `R - sqrt(R^2 - L^2)` modulated
 * by an asymmetric smoothstep envelope across entry, apex, and exit recovery.
 */
export function computeRearAxleOffTrackingOffset(
  turn: string,
  distInCurve: number,
  curveLen: number,
  wheelbase: number,
  vClass: VehicleClassLite
): number {
  if (vClass === 'motor' || turn === 'straight') return 0;
  if (!Number.isFinite(curveLen) || curveLen <= 0.5) return 0;
  if (!Number.isFinite(distInCurve) || distInCurve <= 0 || distInCurve >= curveLen) return 0;

  let sign = 0;
  if (turn === 'left') sign = -1;
  else if (turn === 'right') sign = 1;
  else return 0;

  // Approximate mean 90-degree curve radius from arc length: L_arc ≈ (pi / 2) * R
  const radius = Math.max(4.5, (2 * curveLen) / Math.PI);
  const safeL = clamp(wheelbase > 0.5 ? wheelbase : vClass === 'heavy' ? 5.4 : 2.7, 1.0, radius * 0.85);
  const rawOffTrack = radius - Math.sqrt(Math.max(0, radius * radius - safeL * safeL));
  const maxAllowed = vClass === 'heavy' ? 0.58 : 0.22;
  const peakMag = rawOffTrack < maxAllowed ? rawOffTrack : maxAllowed;

  // Asymmetric tractrix-like envelope: ramps smoothly on turn-in, holds near apex, relaxes on exit.
  const u = distInCurve / curveLen;
  const entryEnv = smoothstep01(u / 0.34);
  const exitEnv = smoothstep01((1 - u) / 0.38);
  return sign * peakMag * entryEnv * exitEnv;
}

/**
 * Updates articulated trailer pose for long heavy vehicles (`length >= 8.0m` and `vClass === 'heavy'`).
 *
 * Integrates the standard fifth-wheel hitch kinematic differential equation:
 *   `dTheta_trailer / dt = (v / L_t) * sin(theta_cab - theta_trailer)`
 * with articulation clamped to `±0.85 rad` so the trailer never jackknifes in reverse.
 */
export function updateArticulatedTrailer(
  v: {
    x: number;
    y: number;
    heading: number;
    length: number;
    width: number;
    vClass: VehicleClassLite;
    trailerX?: number;
    trailerY?: number;
    trailerHeading?: number;
    trailerLength?: number;
    trailerWidth?: number;
    speed: number;
    isReversing?: boolean;
  },
  enabled: boolean,
  dt: number
): void {
  if (!enabled || v.vClass !== 'heavy' || v.length < HEAVY_TRAILER_MIN_LENGTH) {
    v.trailerLength = 0;
    v.trailerWidth = undefined;
    v.trailerX = undefined;
    v.trailerY = undefined;
    v.trailerHeading = undefined;
    return;
  }

  const trailerLen =
    v.trailerLength !== undefined && v.trailerLength > 0.5
      ? v.trailerLength
      : v.length * TRAILER_LENGTH_RATIO;
  v.trailerLength = trailerLen;
  v.trailerWidth = Math.max(1.8, v.width * 0.96);

  const halfTrailerLen = trailerLen * 0.5;
  // Cab occupies the front (1 - ratio) of total vehicle length; hitch sits at the rear of the cab.
  const cabLen = v.length - trailerLen;
  const hitchBackFromCenter = cabLen - v.length * 0.5;
  const cosCab = Math.cos(v.heading);
  const sinCab = Math.sin(v.heading);
  const hitchX = v.x - cosCab * hitchBackFromCenter;
  const hitchY = v.y - sinCab * hitchBackFromCenter;

  // Initialize cleanly on first update call.
  if (
    v.trailerHeading === undefined ||
    v.trailerX === undefined ||
    v.trailerY === undefined ||
    !Number.isFinite(v.trailerHeading)
  ) {
    v.trailerHeading = v.heading;
    v.trailerX = hitchX - cosCab * halfTrailerLen;
    v.trailerY = hitchY - sinCab * halfTrailerLen;
    return;
  }

  const clampedDt = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.1);
  const signedSpeed = v.isReversing ? -Math.abs(v.speed) : v.speed;

  if (clampedDt > 0 && Math.abs(signedSpeed) > 0.001) {
    const thetaDiff = wrapAngle(v.heading - v.trailerHeading);
    const dTheta = (signedSpeed / trailerLen) * Math.sin(thetaDiff) * clampedDt;
    const rawTrailerHeading = wrapAngle(v.trailerHeading + dTheta);
    // Clamp articulation angle relative to cab so reversing can never jackknife.
    const nextDiff = clamp(wrapAngle(v.heading - rawTrailerHeading), -MAX_ARTICULATION_RAD, MAX_ARTICULATION_RAD);
    v.trailerHeading = wrapAngle(v.heading - nextDiff);
  } else {
    const currentDiff = clamp(wrapAngle(v.heading - v.trailerHeading), -MAX_ARTICULATION_RAD, MAX_ARTICULATION_RAD);
    v.trailerHeading = wrapAngle(v.heading - currentDiff);
  }

  v.trailerX = hitchX - Math.cos(v.trailerHeading) * halfTrailerLen;
  v.trailerY = hitchY - Math.sin(v.trailerHeading) * halfTrailerLen;
}

/**
 * Computes and stores a smooth, spring-damped motorcycle roll/lean angle in radians:
 *   `target = atan(a_lat / g)` capped to `±0.42 rad`,
 * with gentle low-speed damping when creeping so stationary bikes stay upright.
 */
export function updateMotorcycleLean(
  v: {
    vClass: VehicleClassLite;
    speed: number;
    lateralVelocity: number;
    steerAngle?: number;
    leanAngle?: number;
    wobblePhase?: number;
    stagingAngle?: number;
  },
  dt: number
): number {
  if (v.vClass !== 'motor') {
    v.leanAngle = 0;
    return 0;
  }

  const currentLean = v.leanAngle !== undefined && Number.isFinite(v.leanAngle) ? v.leanAngle : 0;
  const clampedDt = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.1);
  if (clampedDt <= 0) {
    v.leanAngle = clamp(currentLean, -MAX_MOTOR_LEAN_RAD, MAX_MOTOR_LEAN_RAD);
    return v.leanAngle;
  }

  const speed = Math.max(0, Number.isFinite(v.speed) ? v.speed : 0);
  const steer = clamp(v.steerAngle ?? 0, -MAX_WHEEL_ANGLE, MAX_WHEEL_ANGLE);
  const latVel = Number.isFinite(v.lateralVelocity) ? v.lateralVelocity : 0;

  // Estimate lateral acceleration from both steering curvature and lateral weaving velocity.
  const aLatSteer = (speed * speed * Math.tan(steer)) / MOTOR_WHEELBASE_M;
  const aLatVel = latVel * 3.2;
  const rawTarget = Math.atan((aLatSteer + aLatVel) / GRAVITY);

  // Noticeable low-speed balance wobble (0.2..2.8 m/s) so creeping bikes feel alive, not rail-gliding.
  let wobbleLean = 0;
  if (speed >= 0.2 && speed < 2.8) {
    const phase = (v.wobblePhase ?? 0) + clampedDt * (4.4 + speed * 1.15);
    v.wobblePhase = phase > TWO_PI ? phase - TWO_PI : phase;
    const amp = 1 - Math.abs(speed - 1.25) / 1.55;
    wobbleLean = Math.sin(phase) * 0.082 * clamp(amp, 0, 1);
  }

  // Subtle ready-to-launch lean tilt when angled in red-light fan-out staging.
  const stageBias = speed < 0.8 && v.stagingAngle ? clamp(v.stagingAngle * 0.35, -0.08, 0.08) : 0;

  const speedScale = clamp(speed / 2.5, 0.12, 1.0);
  const targetLean = clamp(rawTarget * speedScale + wobbleLean + stageBias, -MAX_MOTOR_LEAN_RAD, MAX_MOTOR_LEAN_RAD);

  // Critically damped exponential smoothing toward target lean angle.
  const stiffness = speed < 2.5 ? 7.5 : 10.5;
  const alpha = 1 - Math.exp(-stiffness * clampedDt);
  const nextLean = clamp(currentLean + (targetLean - currentLean) * alpha, -MAX_MOTOR_LEAN_RAD, MAX_MOTOR_LEAN_RAD);

  v.leanAngle = Math.abs(nextLean) < 0.001 && Math.abs(targetLean) < 0.001 ? 0 : nextLean;
  return v.leanAngle;
}

/**
 * Captures the vehicle's current world pose into `prevX/prevY/prevHeading`
 * before a physics tick for smooth fixed-timestep render interpolation.
 */
export function capturePrevPose(v: {
  x: number;
  y: number;
  heading: number;
  prevX?: number;
  prevY?: number;
  prevHeading?: number;
}): void {
  v.prevX = v.x;
  v.prevY = v.y;
  v.prevHeading = v.heading;
}

/**
 * Full 2D kinematic-dynamic bicycle integration step with Kamm's friction circle,
 * rolling/aero drag, steering actuator rate limits, and un-snapped post-impact sliding.
 *
 * Updates `x, y, vx, vy, heading, speed, angularVel, wheelAngle, steerAngle,
 * slipAngle, slipRatio, gLat, gLon` in place.
 */
export function stepBicycle2D(
  v: {
    x: number;
    y: number;
    vx?: number;
    vy?: number;
    heading: number;
    speed: number;
    angularVel?: number;
    steerAngle?: number;
    wheelAngle?: number;
    slipAngle?: number;
    slipRatio?: number;
    gLat?: number;
    gLon?: number;
    vClass: VehicleClassLite;
    isReversing?: boolean;
    impactTimer?: number;
    impactSpin?: number;
    lateralVelocity: number;
    yawLagVel?: number;
    wobblePhase?: number;
  },
  desiredSteer: number,
  axNet: number,
  dt: number,
  mu: number
): Bicycle2DStepResult {
  const safeDt = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.1);
  const safeMu = clamp(Number.isFinite(mu) ? mu : 0.85, 0.15, 1.4);
  const wheelbase = getWheelbase(v.vClass);
  const curHeading = Number.isFinite(v.heading) ? wrapAngle(v.heading) : 0;
  const curSpeed = Math.max(0, Number.isFinite(v.speed) ? v.speed : 0);
  const signDir = v.isReversing ? -1 : 1;

  let vx =
    v.vx !== undefined && Number.isFinite(v.vx)
      ? v.vx
      : Math.cos(curHeading) * curSpeed * signDir;
  let vy =
    v.vy !== undefined && Number.isFinite(v.vy)
      ? v.vy
      : Math.sin(curHeading) * curSpeed * signDir;

  // Steering actuator smoothing (class-dependent rack speed)
  const targetSteer = clamp(Number.isFinite(desiredSteer) ? desiredSteer : 0, -MAX_WHEEL_ANGLE, MAX_WHEEL_ANGLE);
  const curWheel = clamp(
    v.wheelAngle !== undefined && Number.isFinite(v.wheelAngle)
      ? v.wheelAngle
      : v.steerAngle !== undefined && Number.isFinite(v.steerAngle)
        ? v.steerAngle
        : 0,
    -MAX_WHEEL_ANGLE,
    MAX_WHEEL_ANGLE
  );
  const maxSteerRate = v.vClass === 'motor' ? 4.2 : v.vClass === 'heavy' ? 1.55 : 2.65;
  const maxDeltaSteer = maxSteerRate * safeDt;
  const rawWheelAngle =
    safeDt > 0
      ? curWheel + clamp(targetSteer - curWheel, -maxDeltaSteer, maxDeltaSteer)
      : targetSteer;
  // Subtle low-speed motorcycle handlebar balance wobble during creeping maneuvers
  let wheelAngle = rawWheelAngle;
  if (v.vClass === 'motor' && !v.isReversing && curSpeed >= 0.25 && curSpeed < 3.0) {
    const wp = v.wobblePhase ?? 0;
    const wAmp = 0.065 * clamp(1 - Math.abs(curSpeed - 1.2) / 1.8, 0, 1);
    wheelAngle = clamp(rawWheelAngle + Math.sin(wp) * wAmp, -MAX_WHEEL_ANGLE, MAX_WHEEL_ANGLE);
  }

  // Branch 1: Un-snapped free coasting & spinning during post-collision impact window
  if ((v.impactTimer ?? 0) > 0) {
    let angVel =
      v.angularVel !== undefined && Number.isFinite(v.angularVel)
        ? v.angularVel
        : v.impactSpin !== undefined && Number.isFinite(v.impactSpin)
          ? v.impactSpin
          : 0;

    if (safeDt > 0) {
      angVel *= Math.exp(-3.1 * safeDt);
      if (Math.abs(angVel) < 0.002) angVel = 0;
    }

    const nextHeading = wrapAngle(curHeading + angVel * safeDt);
    const velMag = Math.hypot(vx, vy);
    const slideDecel = safeMu * GRAVITY * 0.85;
    let nextAxWorld = 0;
    let nextAyWorld = 0;

    if (velMag > 0.01 && safeDt > 0) {
      const decelStep = Math.min(velMag, slideDecel * safeDt);
      const scale = (velMag - decelStep) / velMag;
      nextAxWorld = ((vx * scale) - vx) / safeDt;
      nextAyWorld = ((vy * scale) - vy) / safeDt;
      vx *= scale;
      vy *= scale;
    } else if (velMag <= 0.01) {
      vx = 0;
      vy = 0;
    }

    const nextSpeed = Math.hypot(vx, vy);
    v.x += vx * safeDt;
    v.y += vy * safeDt;
    v.vx = vx;
    v.vy = vy;
    v.heading = nextHeading;
    v.speed = nextSpeed;
    v.angularVel = clamp(angVel, -4.0, 4.0);
    v.wheelAngle = wheelAngle;
    v.steerAngle = wheelAngle;

    const cosH = Math.cos(nextHeading);
    const sinH = Math.sin(nextHeading);
    const vLong = vx * cosH + vy * sinH;
    const vLat = -vx * sinH + vy * cosH;
    const slipAngle =
      nextSpeed > 0.25
        ? clamp(Math.atan2(vLat, Math.abs(vLong) + 0.35), -MAX_SLIP_ANGLE_RAD, MAX_SLIP_ANGLE_RAD)
        : 0;
    const slipRatio = clamp(nextSpeed > 0.3 ? 0.55 + Math.min(0.45, Math.abs(vLat) * 0.12) : 0, 0, 1);
    const gLon = (nextAxWorld * cosH + nextAyWorld * sinH) / GRAVITY;
    const gLat = (-nextAxWorld * sinH + nextAyWorld * cosH) / GRAVITY;

    v.slipAngle = slipAngle;
    v.slipRatio = slipRatio;
    v.gLat = gLat;
    v.gLon = gLon;

    return {
      slipRatio,
      slipAngle,
      gLat,
      gLon,
      isSliding: nextSpeed > 0.4,
      absActive: false,
    };
  }

  // Branch 2: Normal 2D bicycle kinematics coupled with Kamm's friction circle
  const safeAxNet = Number.isFinite(axNet) ? axNet : 0;
  const rollRes = 0.14;
  const aeroCoeff = v.vClass === 'heavy' ? 0.0012 : v.vClass === 'motor' ? 0.0011 : 0.00055;
  const dragDecel = curSpeed > 0.02 ? rollRes + aeroCoeff * curSpeed * curSpeed : 0;
  const axReq = safeAxNet - dragDecel;
  const ayReq = (curSpeed * curSpeed * Math.tan(wheelAngle)) / wheelbase;
  const brakingReq = safeAxNet < 0 ? clamp(-safeAxNet / (safeMu * GRAVITY), 0, 1) : 0;

  const fc = computeFrictionCircleClamp(axReq, ayReq, safeMu, curSpeed, brakingReq, GRAVITY);

  // Understeer saturation: reduce effective steering angle when lateral grip is exceeded
  let effWheelAngle = wheelAngle;
  const absAyReq = Math.abs(ayReq);
  if (absAyReq > 1e-4) {
    const latGripRatio = clamp(Math.abs(fc.ay) / absAyReq, 0.25, 1.0);
    if (latGripRatio < 0.999) {
      effWheelAngle = Math.atan(Math.tan(wheelAngle) * latGripRatio);
    }
  }

  const signedSpeed = v.isReversing ? -curSpeed : curSpeed;
  const targetHeading = stepBicycleHeading(curHeading, effWheelAngle, signedSpeed, wheelbase, safeDt);
  // Subtle weight-transfer yaw lag on cars/heavy vehicles so rapid wheel snaps feel weighty
  let nextHeading = targetHeading;
  if (v.vClass !== 'motor' && safeDt > 1e-5) {
    const desiredAngVel = wrapAngle(targetHeading - curHeading) / safeDt;
    const lagTau = v.vClass === 'heavy' ? 11.0 : 18.0;
    const prevAngVel = v.yawLagVel ?? desiredAngVel;
    const smoothedAngVel = prevAngVel + (desiredAngVel - prevAngVel) * (1 - Math.exp(-lagTau * safeDt));
    v.yawLagVel = smoothedAngVel;
    nextHeading = wrapAngle(curHeading + smoothedAngVel * safeDt);
  } else {
    v.yawLagVel = 0;
  }
  const angularVel = safeDt > 1e-5 ? clamp(wrapAngle(nextHeading - curHeading) / safeDt, -4.0, 4.0) : 0;

  // Integrate non-negative speed magnitude (reverse keeps heading inverted via signDir)
  const nextSpeed = Math.max(0, curSpeed + fc.ax * safeDt);
  const nextSignedSpeed = v.isReversing ? -nextSpeed : nextSpeed;

  const slipAngle = clamp(fc.slipAngle, -MAX_SLIP_ANGLE_RAD, MAX_SLIP_ANGLE_RAD);
  const moveAngle = v.isReversing
    ? nextHeading
    : wrapAngle(nextHeading + clamp(slipAngle * 0.45, -0.35, 0.35));

  const nextVx = Math.cos(moveAngle) * nextSignedSpeed;
  const nextVy = Math.sin(moveAngle) * nextSignedSpeed;

  v.x += nextVx * safeDt;
  v.y += nextVy * safeDt;
  v.vx = nextVx;
  v.vy = nextVy;
  v.heading = nextHeading;
  v.speed = nextSpeed;
  v.angularVel = angularVel;
  v.wheelAngle = wheelAngle;
  v.steerAngle = wheelAngle;

  const gLat = fc.ay / GRAVITY;
  const gLon = fc.ax / GRAVITY;
  v.slipAngle = slipAngle;
  v.slipRatio = fc.slipRatio;
  v.gLat = gLat;
  v.gLon = gLon;

  return {
    slipRatio: fc.slipRatio,
    slipAngle,
    gLat,
    gLon,
    isSliding: fc.isSliding,
    absActive: fc.absActive,
  };
}

/**
 * Projects a free 2D world pose back onto its reference path progress (`distanceAlongPath`)
 * and signed `lateralOffset` (LHT Indonesia sign: + = left/curb, - = right/median/oncoming)
 * using an O(1) windowed search (`±14m`, 2.0m coarse step + local tangent refinement)
 * without snapping the vehicle's world coordinates.
 */
export function projectPoseToPathProgress(
  v: {
    x: number;
    y: number;
    distanceAlongPath: number;
    lateralOffset: number;
    totalPathLength: number;
  },
  path: {
    totalPathLength: number;
    sample: (d: number) => { x: number; y: number; heading: number };
  },
  prevDistHint?: number
): { distanceAlongPath: number; lateralOffset: number } {
  const totalLen = Math.max(0.01, path.totalPathLength);
  const hint =
    prevDistHint !== undefined && Number.isFinite(prevDistHint)
      ? prevDistHint
      : Number.isFinite(v.distanceAlongPath)
        ? v.distanceAlongPath
        : 0;
  const center = clamp(hint, 0, totalLen);
  const minD = Math.max(0, center - 14.0);
  const maxD = Math.min(totalLen, center + 14.0);

  let bestD = center;
  let bestDistSq = Infinity;

  // Coarse pass with 2.0m steps
  for (let d = minD; d <= maxD; d += 2.0) {
    const s = path.sample(d);
    const dx = v.x - s.x;
    const dy = v.y - s.y;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestD = d;
    }
  }
  // Ensure upper endpoint is always checked
  if (maxD > minD) {
    const sEnd = path.sample(maxD);
    const dxEnd = v.x - sEnd.x;
    const dyEnd = v.y - sEnd.y;
    const dSqEnd = dxEnd * dxEnd + dyEnd * dyEnd;
    if (dSqEnd < bestDistSq) {
      bestDistSq = dSqEnd;
      bestD = maxD;
    }
  }

  // Fine local tangent projection (2 passes handle tight curves accurately)
  let projD = bestD;
  for (let iter = 0; iter < 2; iter++) {
    const s = path.sample(projD);
    const cosH = Math.cos(s.heading);
    const sinH = Math.sin(s.heading);
    const dx = v.x - s.x;
    const dy = v.y - s.y;
    const along = dx * cosH + dy * sinH;
    projD = clamp(projD + clamp(along, -2.5, 2.5), 0, totalLen);
  }

  const finalSample = path.sample(projD);
  const cosH = Math.cos(finalSample.heading);
  const sinH = Math.sin(finalSample.heading);
  const dx = v.x - finalSample.x;
  const dy = v.y - finalSample.y;
  // LHT Indonesia left-hand normal in Canvas Y-down: (sinH, -cosH) -> + = left/curb
  const lateralOffset = dx * sinH - dy * cosH;

  return {
    distanceAlongPath: projD,
    lateralOffset: Number.isFinite(lateralOffset) ? lateralOffset : v.lateralOffset,
  };
}
