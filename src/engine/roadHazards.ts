import type { SimVehicle } from './behaviors';
import type { WeatherPhysicsProfile } from './environmentDynamics';
import type { CompiledTopology } from './topologyTypes';
import type { RoadMicroHazard } from './types';

export interface MicroHazardEffect {
  speedCap: number;
  avoidLatOffset: number;
  gripMult: number;
  activeKind: RoadMicroHazard['kind'] | null;
}

const NO_EFFECT: MicroHazardEffect = {
  speedCap: Infinity,
  avoidLatOffset: 0,
  gripMult: 1.0,
  activeKind: null,
};

/**
 * Deterministic zero-GC Road Micro-Hazard generator & physics evaluator.
 * Adds subtle authentic Indonesian surface rhythm: potholes (lubang), puddles (genangan),
 * and speed bumps / raised crossings (polisi tidur) placed safely upstream of the stop line.
 */
export class RoadMicroHazardSystem {
  private hazards: RoadMicroHazard[] = [];
  private effectScratch: MicroHazardEffect = {
    speedCap: Infinity,
    avoidLatOffset: 0,
    gripMult: 1.0,
    activeKind: null,
  };

  public reset(topology: CompiledTopology, enabled: boolean, rng: () => number): void {
    this.hazards.length = 0;
    if (!enabled) return;

    let nextId = 1;
    const armOrder = topology.armOrder;
    for (let i = 0; i < armOrder.length; i++) {
      const armId = armOrder[i];
      const arm = topology.armsById[armId];
      if (!arm || arm.def.length < 34) continue;

      const count = arm.def.length >= 60 ? 2 : 1;
      for (let h = 0; h < count; h++) {
        const distBeforeStop =
          h === 0
            ? 15 + rng() * Math.min(18, arm.def.length * 0.25)
            : 36 + rng() * Math.min(26, Math.max(4, arm.def.length - 44));
        if (distBeforeStop >= arm.def.length - 8) continue;

        const kindRoll = rng();
        const kind: RoadMicroHazard['kind'] =
          kindRoll < 0.42 ? 'pothole' : kindRoll < 0.74 ? 'puddle' : 'speed-bump';
        const laneIndex =
          kind === 'speed-bump'
            ? 0
            : Math.min(arm.def.inLanes - 1, Math.floor(rng() * arm.def.inLanes));
        const laneW = arm.def.inLaneWidths[laneIndex] ?? 3.2;
        const baseLat = arm.inLaneCenters[laneIndex] ?? (laneIndex + 0.5) * laneW;
        // Place potholes slightly off-center (typical wheel-track wear), puddles curb-side
        const latShift =
          kind === 'speed-bump'
            ? arm.halfMedian + arm.inWidth * 0.5 - baseLat
            : kind === 'puddle'
              ? Math.min(0.65, laneW * 0.22)
              : (rng() - 0.5) * Math.min(1.0, laneW * 0.36);
        const globalLat = baseLat + latShift;
        const alongOut = arm.setback + distBeforeStop;

        const radius =
          kind === 'speed-bump'
            ? Math.max(1.2, arm.inWidth * 0.48)
            : kind === 'puddle'
              ? 1.15 + rng() * 0.65
              : 0.52 + rng() * 0.3;
        const severity = 0.45 + rng() * 0.45;

        this.hazards.push({
          id: nextId++,
          armId,
          laneIndex,
          distanceAlongPath: Math.max(0, arm.def.length - distBeforeStop),
          x: arm.outDir.x * alongOut + arm.inLeftNormal.x * globalLat,
          y: arm.outDir.y * alongOut + arm.inLeftNormal.y * globalLat,
          heading: Math.atan2(arm.inDir.y, arm.inDir.x),
          radius,
          kind,
          severity,
        });
      }
    }
  }

  public getHazards(): RoadMicroHazard[] {
    return this.hazards;
  }

  /**
   * Evaluates lookahead braking, lateral dodge, and local tire grip reduction
   * for the closest affecting surface hazard on the vehicle's approach arm.
   */
  public evaluate(
    v: SimVehicle,
    weather: WeatherPhysicsProfile,
    enabled: boolean
  ): MicroHazardEffect {
    if (!enabled || this.hazards.length === 0 || v.isReversing || v.isSlipLane) {
      return NO_EFFECT;
    }
    if (v.distanceAlongPath >= v.stopLineDist) {
      return NO_EFFECT;
    }

    const cosH = Math.cos(v.heading);
    const sinH = Math.sin(v.heading);
    const halfW = v.width * 0.5;
    const isRainy = weather.rainIntensity > 0.1;

    let speedCap = Infinity;
    let avoidLatOffset = 0;
    let gripMult = 1.0;
    let activeKind: RoadMicroHazard['kind'] | null = null;
    let bestFwd = Infinity;

    for (let i = 0; i < this.hazards.length; i++) {
      const hz = this.hazards[i];
      if (hz.armId !== v.originArm) continue;

      const dx = hz.x - v.x;
      const dy = hz.y - v.y;
      const fwd = dx * cosH + dy * sinH;
      if (fwd < -(hz.radius + v.length * 0.5) || fwd > 16.0) continue;

      // Canvas Y-down LHT left normal of heading is (sinH, -cosH)
      const latSigned = dx * sinH - dy * cosH;
      const absLat = Math.abs(latSigned);

      if (hz.kind === 'speed-bump') {
        if (absLat > hz.radius + halfW + 1.2) continue;
        // Brake-crawl-accelerate rhythm over raised crossing / polisi tidur
        const bumpV =
          v.vClass === 'heavy' ? 3.2 : v.vClass === 'motor' ? 5.2 : 4.2;
        const distRamp = Math.max(0, fwd - 1.2);
        const cap =
          fwd <= 2.2
            ? bumpV
            : Math.sqrt(bumpV * bumpV + 2 * 2.2 * distRamp);
        if (cap < speedCap) {
          speedCap = cap;
          if (fwd < bestFwd) {
            bestFwd = fwd;
            activeKind = 'speed-bump';
            gripMult = Math.min(gripMult, 0.94);
          }
        }
        continue;
      }

      const dodgeRadius = hz.radius + halfW + 0.45;
      if (absLat > dodgeRadius + 0.3) continue;

      if (hz.kind === 'pothole') {
        const hitV =
          v.vClass === 'motor'
            ? 4.6
            : v.vClass === 'heavy'
              ? 4.0
              : 5.4;
        const cap = hitV * (1.0 - 0.18 * hz.severity);
        const distFactor = Math.max(0, 1 - Math.max(0, fwd - 0.5) / 14.0);
        if (fwd <= 11.0 && cap < speedCap) {
          speedCap = Math.max(2.6, Math.sqrt(cap * cap + 2 * 2.0 * Math.max(0, fwd - 1.0)));
        }
        // Motors swerve sharply around potholes; cars gently dodge; heavy trucks mostly roll slow over
        if (v.vClass !== 'heavy' && distFactor > 0.15) {
          const awaySign = latSigned >= 0 ? -1 : 1; // push away from hazard center
          const mag =
            v.vClass === 'motor'
              ? Math.min(0.68, hz.radius * 0.85) * distFactor
              : Math.min(0.38, hz.radius * 0.48) * distFactor;
          if (Math.abs(awaySign * mag) > Math.abs(avoidLatOffset)) {
            avoidLatOffset = awaySign * mag;
          }
        }
        if (fwd < bestFwd && absLat < hz.radius + halfW) {
          bestFwd = fwd;
          activeKind = 'pothole';
          gripMult = Math.min(gripMult, 0.88);
        }
      } else if (hz.kind === 'puddle') {
        const rainBoost = isRainy ? 1.25 : 1.0;
        const puddleV =
          v.vClass === 'motor' ? 5.2 : v.vClass === 'heavy' ? 6.0 : 6.4;
        const cap = Math.max(3.2, puddleV / rainBoost);
        if (fwd <= 13.0) {
          const ramped = Math.sqrt(cap * cap + 2 * 1.8 * Math.max(0, fwd - 1.5));
          if (ramped < speedCap) speedCap = ramped;
        }
        if (v.vClass === 'motor' && fwd <= 12.0) {
          const awaySign = latSigned >= 0 ? -1 : 1;
          const mag = Math.min(0.55, hz.radius * 0.42);
          if (Math.abs(mag) > Math.abs(avoidLatOffset)) {
            avoidLatOffset = awaySign * mag;
          }
        }
        if (fwd <= hz.radius + v.length * 0.5 && absLat <= hz.radius + halfW) {
          gripMult = Math.min(gripMult, Math.max(0.42, 0.62 - 0.18 * hz.severity));
          if (fwd < bestFwd) {
            bestFwd = fwd;
            activeKind = 'puddle';
          }
        }
      }
    }

    if (activeKind === null && !Number.isFinite(speedCap) && Math.abs(avoidLatOffset) < 1e-4) {
      return NO_EFFECT;
    }

    this.effectScratch.speedCap = speedCap;
    this.effectScratch.avoidLatOffset = avoidLatOffset;
    this.effectScratch.gripMult = gripMult;
    this.effectScratch.activeKind = activeKind;
    return this.effectScratch;
  }
}
