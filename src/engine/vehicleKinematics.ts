/**
 * Zero-GC 2D Vehicle Kinematics helpers:
 *   - Kinematic bicycle model yaw integration
 *   - Physically grounded rear-axle off-tracking inner sweep offset
 *   - Articulated heavy vehicle trailer hitch dynamics (anti-jackknife clamped)
 *   - Spring-damped motorcycle roll/lean angle with low-speed weave damping
 *   - Interpolation pose capture for fixed-timestep rendering
 */

export interface BicyclePose {
  x: number;
  y: number;
  heading: number;
  wheelAngle: number;
}

type VehicleClassLite = 'motor' | 'car' | 'heavy';

const TWO_PI = Math.PI * 2;
const GRAVITY = 9.81;
const MAX_WHEEL_ANGLE = 0.72; // ~41.2 deg lock
const MAX_ARTICULATION_RAD = 0.85; // ~48.7 deg anti-jackknife clamp
const MAX_MOTOR_LEAN_RAD = 0.42; // ~24 deg roll cap
const HEAVY_TRAILER_MIN_LENGTH = 8.0;
const TRAILER_LENGTH_RATIO = 0.42;
const MOTOR_WHEELBASE_M = 1.35;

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
    speed: number;
    isReversing?: boolean;
  },
  enabled: boolean,
  dt: number
): void {
  if (!enabled || v.vClass !== 'heavy' || v.length < HEAVY_TRAILER_MIN_LENGTH) {
    v.trailerLength = 0;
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

  // Subtle low-speed weave damping when creeping or stopped.
  const speedScale = clamp(speed / 2.5, 0.12, 1.0);
  const targetLean = clamp(rawTarget * speedScale, -MAX_MOTOR_LEAN_RAD, MAX_MOTOR_LEAN_RAD);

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
