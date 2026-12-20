/**
 * Zero-GC Tire Physics & Powertrain helpers:
 *   - Kamm's friction circle clamping (coupled longitudinal + lateral grip)
 *   - Per-class powertrain with gearing, torque curve, shift cooldown, and load factor
 *   - Vehicle mass helper for impulse collision resolution
 */

type VehicleClassLite = 'motor' | 'car' | 'heavy';

const DEFAULT_GRAVITY = 9.81;

export interface FrictionCircleResult {
  ax: number;
  ay: number;
  slipRatio: number;
  slipAngle: number;
  isSliding: boolean;
  absActive: boolean;
}

export interface PowertrainResult {
  ax: number;
  gear: number;
  rpmRatio: number;
  throttle: number;
  brake: number;
  shifted: boolean;
}

interface GearSpec {
  gears: number;
  shiftCooldown: number;
  ratios: readonly number[];
  /** Fractional speed thresholds (of maxSpeed) for upshifting out of gear i+1 */
  upshiftFracs: readonly number[];
  /** Fractional speed thresholds (of maxSpeed) for downshifting into gear i */
  downshiftFracs: readonly number[];
  throttleRateUp: number;
  throttleRateDown: number;
  brakeRateUp: number;
  brakeRateDown: number;
  shiftTorqueKeep: number;
  isCvtLike: boolean;
}

const MOTOR_SPEC: GearSpec = {
  gears: 4,
  shiftCooldown: 0.12,
  ratios: [1.55, 1.24, 1.04, 0.88],
  upshiftFracs: [0.3, 0.56, 0.8],
  downshiftFracs: [0.22, 0.45, 0.68],
  throttleRateUp: 9.5,
  throttleRateDown: 12.0,
  brakeRateUp: 11.0,
  brakeRateDown: 14.0,
  shiftTorqueKeep: 0.52,
  isCvtLike: true,
};

const CAR_SPEC: GearSpec = {
  gears: 5,
  shiftCooldown: 0.22,
  ratios: [1.68, 1.32, 1.08, 0.9, 0.76],
  upshiftFracs: [0.22, 0.42, 0.62, 0.82],
  downshiftFracs: [0.16, 0.34, 0.52, 0.72],
  throttleRateUp: 6.5,
  throttleRateDown: 9.5,
  brakeRateUp: 8.5,
  brakeRateDown: 11.5,
  shiftTorqueKeep: 0.12,
  isCvtLike: false,
};

const HEAVY_SPEC: GearSpec = {
  gears: 6,
  shiftCooldown: 0.34,
  ratios: [1.85, 1.48, 1.22, 1.02, 0.86, 0.74],
  upshiftFracs: [0.16, 0.31, 0.47, 0.64, 0.82],
  downshiftFracs: [0.11, 0.24, 0.39, 0.55, 0.72],
  throttleRateUp: 3.8,
  throttleRateDown: 6.5,
  brakeRateUp: 5.5,
  brakeRateDown: 8.0,
  shiftTorqueKeep: 0.08,
  isCvtLike: false,
};

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function getGearSpec(vClass: VehicleClassLite): GearSpec {
  if (vClass === 'motor') return MOTOR_SPEC;
  if (vClass === 'heavy') return HEAVY_SPEC;
  return CAR_SPEC;
}

/**
 * Returns approximate vehicle mass in kilograms.
 * Heavy vehicle mass scales with `loadFactor` (clamped to [0.85, 1.35]).
 */
export function getVehicleMassKg(vClass: VehicleClassLite, loadFactor = 1.0): number {
  if (vClass === 'motor') return 180;
  if (vClass === 'car') return 1450;
  const safeLoad = clamp(Number.isFinite(loadFactor) ? loadFactor : 1.0, 0.85, 1.45);
  return 9500 * safeLoad;
}

/**
 * Couples longitudinal acceleration request `axReq` and lateral acceleration request `ayReq`
 * through Kamm's friction circle:
 *   `hypot(ax, ay) <= mu * gravity`
 *
 * Also estimates longitudinal slip ratio (0..1), tire slip angle (radians),
 * sliding state (>92% grip demand), and ABS activation under heavy braking near grip limit.
 */
export function computeFrictionCircleClamp(
  axReq: number,
  ayReq: number,
  mu: number,
  speed: number,
  brakingReq = 0,
  gravity = DEFAULT_GRAVITY
): FrictionCircleResult {
  const safeG = Number.isFinite(gravity) && gravity > 0.1 ? gravity : DEFAULT_GRAVITY;
  const safeMu = clamp(Number.isFinite(mu) ? mu : 0.85, 0.15, 1.4);
  const safeAx = Number.isFinite(axReq) ? axReq : 0;
  const safeAy = Number.isFinite(ayReq) ? ayReq : 0;
  const safeSpeed = Math.max(0, Number.isFinite(speed) ? speed : 0);
  const safeBrake = clamp(Number.isFinite(brakingReq) ? brakingReq : 0, 0, 1);

  const aMax = safeMu * safeG;
  const demand = Math.hypot(safeAx, safeAy);
  const gripRatio = aMax > 1e-4 ? demand / aMax : 0;

  let ax = safeAx;
  let ay = safeAy;
  if (demand > aMax && demand > 1e-6) {
    const scale = aMax / demand;
    ax = safeAx * scale;
    ay = safeAy * scale;
  }

  const isSliding = gripRatio > 0.92 && safeSpeed > 0.25;
  const isHardBrake = safeBrake > 0.55 || safeAx < -3.2;
  const absActive =
    safeSpeed > 1.2 &&
    isHardBrake &&
    ((safeMu < 0.85 && gripRatio > 0.72) || (safeBrake > 0.78 && gripRatio > 0.88));

  // Longitudinal slip ratio in [0, 1]
  const lonRatio = aMax > 1e-4 ? Math.abs(safeAx) / aMax : 0;
  let slipRatio: number;
  if (lonRatio <= 0.85 && gripRatio <= 0.92) {
    slipRatio = clamp(lonRatio * 0.18, 0, 0.18);
  } else {
    const excess = Math.max(lonRatio - 0.85, gripRatio - 0.92);
    slipRatio = clamp(0.18 + excess * 1.15, 0, 1);
  }
  if (absActive) {
    // ABS modulates peak brake slip near the optimal traction band
    slipRatio = Math.min(slipRatio, 0.34);
  }
  if (safeSpeed < 0.15) {
    slipRatio *= safeSpeed / 0.15;
  }

  // Signed lateral slip angle (radians), gently fading to 0 at standstill
  const speedFade = Math.min(1, safeSpeed / 3.0);
  const latNorm = aMax > 1e-4 ? safeAy / aMax : 0;
  let slipAngle = latNorm * 0.1;
  if (gripRatio > 0.92 && Math.abs(safeAy) > 0.05) {
    const over = clamp(gripRatio - 0.92, 0, 1.2);
    slipAngle += Math.sign(safeAy) * over * 0.32;
  }
  slipAngle = clamp(slipAngle * speedFade, -0.55, 0.55);

  return {
    ax,
    ay,
    slipRatio,
    slipAngle,
    isSliding,
    absActive,
  };
}

/**
 * Steps a per-class powertrain model with smooth pedal response, gearing,
 * torque curve, brief upshift torque drop, load scaling, and wet traction cap.
 *
 * Updates `v.gear`, `v.rpmRatio`, `v.shiftCooldown`, `v.throttle`, `v.brake` in place.
 */
export function stepPowertrain(
  v: {
    vClass: VehicleClassLite;
    speed: number;
    maxSpeed: number;
    maxAccel: number;
    comfortDecel: number;
    gear?: number;
    rpmRatio?: number;
    shiftCooldown?: number;
    loadFactor?: number;
    throttle?: number;
    brake?: number;
    clutchProgress?: number;
  },
  throttleReq: number,
  brakeReq: number,
  dt: number,
  mu: number
): PowertrainResult {
  const spec = getGearSpec(v.vClass);
  const safeDt = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.1);
  const safeMu = clamp(Number.isFinite(mu) ? mu : 0.85, 0.15, 1.4);
  const safeSpeed = Math.max(0, Number.isFinite(v.speed) ? v.speed : 0);
  const safeMaxSpeed = Math.max(2.0, Number.isFinite(v.maxSpeed) ? v.maxSpeed : 12.0);
  const loadFactor =
    v.vClass === 'heavy'
      ? clamp(v.loadFactor !== undefined && Number.isFinite(v.loadFactor) ? v.loadFactor : 1.0, 0.85, 1.45)
      : 1.0;

  const targetThrottle = clamp(Number.isFinite(throttleReq) ? throttleReq : 0, 0, 1);
  const targetBrake = clamp(Number.isFinite(brakeReq) ? brakeReq : 0, 0, 1);

  const curThrottle = clamp(v.throttle ?? 0, 0, 1);
  const curBrake = clamp(v.brake ?? 0, 0, 1);

  // Smooth pedal interpolation
  const tRate = targetThrottle >= curThrottle ? spec.throttleRateUp : spec.throttleRateDown;
  const bRate = targetBrake >= curBrake ? spec.brakeRateUp : spec.brakeRateDown;
  const throttle = safeDt > 0 ? curThrottle + (targetThrottle - curThrottle) * (1 - Math.exp(-tRate * safeDt)) : targetThrottle;
  const brake = safeDt > 0 ? curBrake + (targetBrake - curBrake) * (1 - Math.exp(-bRate * safeDt)) : targetBrake;

  let gear = v.gear !== undefined && Number.isFinite(v.gear) ? Math.round(v.gear) : 1;
  gear = clamp(gear, 1, spec.gears);

  let shiftCooldown = v.shiftCooldown !== undefined && Number.isFinite(v.shiftCooldown) ? Math.max(0, v.shiftCooldown) : 0;
  if (shiftCooldown > 0 && safeDt > 0) {
    shiftCooldown = Math.max(0, shiftCooldown - safeDt);
  }

  const speedFrac = safeSpeed / safeMaxSpeed;
  let shifted = false;

  if (shiftCooldown <= 0) {
    if (gear < spec.gears && speedFrac >= spec.upshiftFracs[gear - 1] && throttle > 0.05) {
      gear += 1;
      shiftCooldown = spec.shiftCooldown;
      shifted = true;
    } else if (gear > 1 && speedFrac <= spec.downshiftFracs[gear - 2]) {
      gear -= 1;
      shiftCooldown = spec.shiftCooldown * 0.65;
      shifted = true;
    }
  }

  // Normalized engine RPM ratio in [0.16, 1.0]
  const lowFrac = gear === 1 ? 0 : spec.downshiftFracs[gear - 2] * 0.85;
  const highFrac = gear === spec.gears ? 1.05 : spec.upshiftFracs[gear - 1];
  const gearSpan = Math.max(0.08, highFrac - lowFrac);
  let targetRpm: number;
  if (spec.isCvtLike) {
    targetRpm = clamp(0.22 + speedFrac * 0.6 + throttle * 0.18, 0.18, 1.0);
  } else {
    targetRpm = clamp(0.18 + ((speedFrac - lowFrac) / gearSpan) * 0.78, 0.16, 1.0);
  }
  const prevRpm = v.rpmRatio !== undefined && Number.isFinite(v.rpmRatio) ? clamp(v.rpmRatio, 0.16, 1.0) : targetRpm;
  const rpmRatio = safeDt > 0 ? prevRpm + (targetRpm - prevRpm) * (1 - Math.exp(-8.0 * safeDt)) : targetRpm;

  // Bell-shaped torque curve peaking around ~0.64 rpmRatio
  const rpmDelta = rpmRatio - 0.64;
  const torqueCurve = clamp(1.0 - 0.85 * rpmDelta * rpmDelta, 0.62, 1.05);
  const gearRatio = spec.ratios[gear - 1];

  // Smooth clutch-bite ramp at launch so starting from standstill feels weighted instead of snapping
  let clutch = v.clutchProgress !== undefined && Number.isFinite(v.clutchProgress) ? clamp(v.clutchProgress, 0, 1) : 1.0;
  if (safeSpeed < 0.15 && targetThrottle <= 0.05) {
    clutch = 0.0;
  } else if (safeSpeed < 2.8 && targetThrottle > 0.05) {
    const engageRate = v.vClass === 'motor' ? 2.6 : v.vClass === 'heavy' ? 0.95 / loadFactor : 1.75;
    clutch = clamp(clutch + engageRate * safeDt, 0.0, 1.0);
  } else if (safeDt > 0) {
    clutch = clamp(clutch + 3.0 * safeDt, 0.0, 1.0);
  }
  const clutchMult = safeSpeed < 2.8 ? 0.35 + 0.65 * (clutch * clutch * (3 - 2 * clutch)) : 1.0;

  // Drive acceleration (scaled by loadFactor for heavy trucks, clutch bite, and brief shift torque drop)
  const shiftMult = shiftCooldown > 0 ? spec.shiftTorqueKeep : 1.0;
  const speedTaper = clamp(1.0 - Math.max(0, speedFrac - 0.82) * 3.2, 0.08, 1.0);
  const rawDriveAx =
    (v.maxAccel / loadFactor) * throttle * gearRatio * torqueCurve * shiftMult * speedTaper * clutchMult;

  // Braking acceleration (comfort-scaled emergency braking capacity up to tire traction limit)
  const maxBrakeByClass = v.vClass === 'motor' ? 8.2 : v.vClass === 'heavy' ? 5.8 : 9.0;
  const loadBrakeScale = 1.0 / (0.85 + 0.15 * loadFactor);
  const fullBrakeDecel = Math.max(v.comfortDecel * 1.45, maxBrakeByClass) * loadBrakeScale;
  const rawBrakeAx = brake * fullBrakeDecel;

  // Net traction-capped longitudinal acceleration
  const tractionMax = safeMu * DEFAULT_GRAVITY;
  const driveCap = tractionMax * 0.88;
  const cappedDrive = Math.min(rawDriveAx, driveCap);
  const cappedBrake = Math.min(rawBrakeAx, tractionMax);

  let ax = cappedDrive - cappedBrake;
  if (safeSpeed <= 0.01 && ax < 0) {
    ax = 0;
  }

  v.gear = gear;
  v.rpmRatio = rpmRatio;
  v.shiftCooldown = shiftCooldown;
  v.throttle = throttle;
  v.brake = brake;
  v.clutchProgress = clutch;

  return {
    ax,
    gear,
    rpmRatio,
    throttle,
    brake,
    shifted,
  };
}
