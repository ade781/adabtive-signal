/**
 * Zero-GC Tile/Zone Conflict Reservation Manager for intersection box arbitration.
 *
 * Prevents permanent face-to-face deadlocks by reserving swept integer grid tiles inside
 * the intersection box, while guaranteeing two hard safety invariants:
 *   1. Vehicles ALREADY physically inside the box (`distanceFromStop > 0.2`) or emergency
 *      vehicles (`priorityScore >= 1000`) are ALWAYS permitted to proceed and clear out.
 *   2. Stale reservations whose owner stopped making progress expire after `STALE_PROGRESS_TIMEOUT`
 *      (2.2 s) so deadlocks can never become permanent.
 *
 * Grid coordinates are packed into a single integer key `(cx + 200) * 1000 + (cy + 200)`
 * for zero string allocation in hot simulation loops.
 */

export interface BoxTileReservation {
  vehicleId: number;
  armId: string;
  priority: number;
  reservedAt: number;
  lastProgressAt: number;
  isInside: boolean;
}

export interface BoxReservationResult {
  allowed: boolean;
  blockerId?: number;
  waitDist?: number;
}

const KEY_OFFSET = 200;
const KEY_STRIDE = 1000;
const KEY_MIN_COORD = -KEY_OFFSET;
const KEY_MAX_COORD = KEY_STRIDE - KEY_OFFSET - 1;

const EMERGENCY_PRIORITY_THRESHOLD = 1000;
const INSIDE_DIST_THRESHOLD = 0.2;
const STALE_PROGRESS_TIMEOUT = 2.2;
const PROGRESS_SPEED_THRESHOLD = 0.3;
const PROGRESS_MOVE_EPS_SQ = 0.0225; // 0.15 m
const PREEMPT_PRIORITY_MARGIN = 5.0;

interface VehicleBoxMeta {
  lastX: number;
  lastY: number;
  lastProgressAt: number;
  reservedAt: number;
  armId: string;
  priority: number;
  isInside: boolean;
  keys: number[];
}

export class BoxReservationManager {
  private readonly cellSize: number;
  private readonly invCellSize: number;

  /** Flat map from packed integer grid key -> active tile reservation. */
  private readonly tiles: Map<number, BoxTileReservation> = new Map();
  /** Reverse index from vehicleId -> owned tile keys & progress metadata for O(tiles) release. */
  private readonly vehicleMeta: Map<number, VehicleBoxMeta> = new Map();

  /** Object & array pools for zero-GC steady-state operation. */
  private readonly tilePool: BoxTileReservation[] = [];
  private readonly metaPool: VehicleBoxMeta[] = [];
  private readonly keyArrayPool: number[][] = [];

  /** Reusable scratch buffers for hot-path methods. */
  private readonly staleKeys: number[] = [];
  private readonly pendingKeys: number[] = [];
  private readonly pendingDist: number[] = [];
  private readonly keepFlags: number[] = [];
  private readonly result: BoxReservationResult = {
    allowed: true,
    blockerId: undefined,
    waitDist: undefined,
  };

  private lastSimTime = 0;

  constructor(cellSize = 2.6) {
    this.cellSize = cellSize > 0.25 ? cellSize : 2.6;
    this.invCellSize = 1 / this.cellSize;
  }

  private packKey(cx: number, cy: number): number {
    const ccx = cx < KEY_MIN_COORD ? KEY_MIN_COORD : cx > KEY_MAX_COORD ? KEY_MAX_COORD : cx;
    const ccy = cy < KEY_MIN_COORD ? KEY_MIN_COORD : cy > KEY_MAX_COORD ? KEY_MAX_COORD : cy;
    return (ccx + KEY_OFFSET) * KEY_STRIDE + (ccy + KEY_OFFSET);
  }

  private acquireTile(): BoxTileReservation {
    const pooled = this.tilePool.pop();
    if (pooled) return pooled;
    return {
      vehicleId: 0,
      armId: '',
      priority: 0,
      reservedAt: 0,
      lastProgressAt: 0,
      isInside: false,
    };
  }

  private releaseTile(entry: BoxTileReservation): void {
    entry.vehicleId = 0;
    entry.armId = '';
    entry.priority = 0;
    entry.reservedAt = 0;
    entry.lastProgressAt = 0;
    entry.isInside = false;
    this.tilePool.push(entry);
  }

  private acquireMeta(
    armId: string,
    priority: number,
    simTime: number,
    x: number,
    y: number,
    isInside: boolean
  ): VehicleBoxMeta {
    const pooled = this.metaPool.pop();
    if (pooled) {
      pooled.lastX = x;
      pooled.lastY = y;
      pooled.lastProgressAt = simTime;
      pooled.reservedAt = simTime;
      pooled.armId = armId;
      pooled.priority = priority;
      pooled.isInside = isInside;
      pooled.keys.length = 0;
      return pooled;
    }
    return {
      lastX: x,
      lastY: y,
      lastProgressAt: simTime,
      reservedAt: simTime,
      armId,
      priority,
      isInside,
      keys: this.keyArrayPool.pop() ?? [],
    };
  }

  private releaseMeta(meta: VehicleBoxMeta): void {
    meta.armId = '';
    meta.priority = 0;
    meta.isInside = false;
    meta.keys.length = 0;
    this.metaPool.push(meta);
  }

  /** Removes all active tile reservations and resets clock tracking. */
  public reset(): void {
    this.tiles.forEach((entry) => {
      this.releaseTile(entry);
    });
    this.tiles.clear();

    this.vehicleMeta.forEach((meta) => {
      this.releaseMeta(meta);
    });
    this.vehicleMeta.clear();

    this.staleKeys.length = 0;
    this.pendingKeys.length = 0;
    this.pendingDist.length = 0;
    this.keepFlags.length = 0;
    this.lastSimTime = 0;
  }

  /**
   * Call once at the start of each simulation tick.
   * Expires stale reservations or deadlocks where the holding vehicle has not made
   * progress for longer than `2.2s`.
   */
  public beginTick(simTime: number): void {
    if (simTime < this.lastSimTime - 0.001) {
      this.reset();
      this.lastSimTime = simTime;
      return;
    }
    this.lastSimTime = simTime;

    if (this.tiles.size === 0) return;

    this.staleKeys.length = 0;
    this.tiles.forEach((entry, key) => {
      if (simTime - entry.lastProgressAt > STALE_PROGRESS_TIMEOUT) {
        this.staleKeys.push(key);
      }
    });

    for (let i = 0; i < this.staleKeys.length; i++) {
      const key = this.staleKeys[i];
      const entry = this.tiles.get(key);
      if (!entry) continue;
      this.tiles.delete(key);
      const ownerMeta = this.vehicleMeta.get(entry.vehicleId);
      if (ownerMeta) {
        const keys = ownerMeta.keys;
        for (let j = keys.length - 1; j >= 0; j--) {
          if (keys[j] === key) {
            const last = keys.length - 1;
            keys[j] = keys[last];
            keys.pop();
            break;
          }
        }
        if (keys.length === 0) {
          this.vehicleMeta.delete(entry.vehicleId);
          this.releaseMeta(ownerMeta);
        }
      }
      this.releaseTile(entry);
    }
  }

  /** Releases every box tile currently held by `vehicleId`. */
  public releaseVehicle(vehicleId: number): void {
    const meta = this.vehicleMeta.get(vehicleId);
    if (!meta) return;

    const keys = meta.keys;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const entry = this.tiles.get(key);
      if (entry && entry.vehicleId === vehicleId) {
        this.tiles.delete(key);
        this.releaseTile(entry);
      }
    }
    this.vehicleMeta.delete(vehicleId);
    this.releaseMeta(meta);
  }

  /**
   * Attempts to reserve the swept grid tiles for a vehicle traversing or approaching
   * the intersection box.
   *
   * Returns a reusable internal result object (read immediately before the next call)
   * with zero heap allocations.
   */
  public tryReservePath(
    vehicleId: number,
    armId: string,
    priorityScore: number,
    sampleX: number,
    sampleY: number,
    heading: number,
    lookaheadDist: number,
    simTime: number,
    speed: number,
    length: number,
    width: number,
    distanceFromStop: number
  ): BoxReservationResult {
    const isInside = distanceFromStop > INSIDE_DIST_THRESHOLD;
    const isEmergency = priorityScore >= EMERGENCY_PRIORITY_THRESHOLD;
    const isExempt = isInside || isEmergency;

    const safeLen = length > 0.5 ? length : 4.0;
    const safeWidth = width > 0.3 ? width : 1.8;
    const halfLen = safeLen * 0.5;
    const halfWidth = Math.max(0.22, safeWidth * 0.45);
    const maxAhead = Math.max(halfLen, lookaheadDist > 0 ? lookaheadDist : 0);

    const fx = Math.cos(heading);
    const fy = Math.sin(heading);
    const rx = -fy;
    const ry = fx;

    const stepS = this.cellSize * 0.72;
    const startS = isInside ? -halfLen : Math.max(-halfLen * 0.25, -0.4);
    const endS = isInside ? Math.max(halfLen, maxAhead) : maxAhead + halfLen * 0.5;

    this.pendingKeys.length = 0;
    this.pendingDist.length = 0;

    let blockedBy = -1;
    let earliestBlockDist = Infinity;

    // Sample left, center, and right rails along the swept vehicle corridor.
    for (let s = startS; s <= endS + 1e-4; s += stepS) {
      const clampedS = s > endS ? endS : s;
      const baseX = sampleX + fx * clampedS;
      const baseY = sampleY + fy * clampedS;

      for (let side = -1; side <= 1; side++) {
        const lat = side * halfWidth;
        const px = baseX + rx * lat;
        const py = baseY + ry * lat;
        const cx = Math.floor(px * this.invCellSize);
        const cy = Math.floor(py * this.invCellSize);
        const key = this.packKey(cx, cy);

        // Deduplicate integer key within this swept corridor (typically 4-16 tiles).
        let seen = false;
        for (let k = 0; k < this.pendingKeys.length; k++) {
          if (this.pendingKeys[k] === key) {
            seen = true;
            break;
          }
        }
        if (seen) continue;

        this.pendingKeys.push(key);
        this.pendingDist.push(clampedS);

        if (isExempt) continue;

        const existing = this.tiles.get(key);
        if (!existing || existing.vehicleId === vehicleId || existing.armId === armId) {
          continue;
        }

        // Approaching vehicles always yield to vehicles already inside the box or emergencies.
        const existingIsEmergency = existing.priority >= EMERGENCY_PRIORITY_THRESHOLD;
        const existingLocked =
          existing.isInside ||
          existingIsEmergency ||
          priorityScore <= existing.priority + PREEMPT_PRIORITY_MARGIN;

        if (existingLocked) {
          const wait = clampedS - halfLen;
          if (wait < earliestBlockDist) {
            earliestBlockDist = wait;
            blockedBy = existing.vehicleId;
          }
        }
      }

      if (clampedS >= endS) break;
    }

    if (!isExempt && blockedBy !== -1) {
      // Release any prior approach tiles held by this vehicle so other arms cannot starve.
      this.releaseVehicle(vehicleId);
      this.result.allowed = false;
      this.result.blockerId = blockedBy;
      this.result.waitDist = earliestBlockDist > 0 ? earliestBlockDist : 0;
      return this.result;
    }

    // Update or create vehicle metadata, preserving `reservedAt` and deadlock timer accurately.
    let meta = this.vehicleMeta.get(vehicleId);
    if (!meta) {
      meta = this.acquireMeta(armId, priorityScore, simTime, sampleX, sampleY, isInside);
      this.vehicleMeta.set(vehicleId, meta);
    } else {
      const dx = sampleX - meta.lastX;
      const dy = sampleY - meta.lastY;
      const movedEnough = dx * dx + dy * dy >= PROGRESS_MOVE_EPS_SQ;
      if (speed > PROGRESS_SPEED_THRESHOLD || movedEnough) {
        meta.lastProgressAt = simTime;
        meta.lastX = sampleX;
        meta.lastY = sampleY;
      }
      meta.armId = armId;
      meta.priority = priorityScore;
      meta.isInside = isInside;
    }

    const oldKeys = meta.keys;
    this.keepFlags.length = oldKeys.length;
    for (let i = 0; i < oldKeys.length; i++) {
      this.keepFlags[i] = 0;
    }

    // Claim or refresh all tiles in `pendingKeys`.
    for (let i = 0; i < this.pendingKeys.length; i++) {
      const key = this.pendingKeys[i];
      let matchedOld = false;
      for (let j = 0; j < oldKeys.length; j++) {
        if (oldKeys[j] === key) {
          this.keepFlags[j] = 1;
          matchedOld = true;
          break;
        }
      }

      const existing = this.tiles.get(key);
      if (existing) {
        if (existing.vehicleId === vehicleId) {
          existing.armId = armId;
          existing.priority = priorityScore;
          existing.lastProgressAt = meta.lastProgressAt;
          existing.isInside = isInside;
        } else if (isEmergency || (!existing.isInside && (isInside || priorityScore > existing.priority + PREEMPT_PRIORITY_MARGIN))) {
          // Detach key from preempted owner's reverse index before claiming.
          const oldOwner = this.vehicleMeta.get(existing.vehicleId);
          if (oldOwner) {
            const ok = oldOwner.keys;
            for (let m = ok.length - 1; m >= 0; m--) {
              if (ok[m] === key) {
                const last = ok.length - 1;
                ok[m] = ok[last];
                ok.pop();
                break;
              }
            }
            if (ok.length === 0) {
              this.vehicleMeta.delete(existing.vehicleId);
              this.releaseMeta(oldOwner);
            }
          }
          existing.vehicleId = vehicleId;
          existing.armId = armId;
          existing.priority = priorityScore;
          existing.reservedAt = meta.reservedAt;
          existing.lastProgressAt = meta.lastProgressAt;
          existing.isInside = isInside;
          if (!matchedOld) {
            oldKeys.push(key);
            this.keepFlags.push(1);
          }
        }
      } else {
        const entry = this.acquireTile();
        entry.vehicleId = vehicleId;
        entry.armId = armId;
        entry.priority = priorityScore;
        entry.reservedAt = meta.reservedAt;
        entry.lastProgressAt = meta.lastProgressAt;
        entry.isInside = isInside;
        this.tiles.set(key, entry);
        if (!matchedOld) {
          oldKeys.push(key);
          this.keepFlags.push(1);
        }
      }
    }

    // Release previously held tiles that are no longer part of the swept corridor.
    for (let i = this.keepFlags.length - 1; i >= 0; i--) {
      if (this.keepFlags[i] === 1) continue;
      const staleKey = oldKeys[i];
      const entry = this.tiles.get(staleKey);
      if (entry && entry.vehicleId === vehicleId) {
        this.tiles.delete(staleKey);
        this.releaseTile(entry);
      }
      const last = oldKeys.length - 1;
      oldKeys[i] = oldKeys[last];
      oldKeys.pop();
    }

    this.result.allowed = true;
    this.result.blockerId = undefined;
    this.result.waitDist = undefined;
    return this.result;
  }

  /** Number of currently locked tiles (useful for debug overlays and telemetry). */
  public get activeTileCount(): number {
    return this.tiles.size;
  }
}
