/**
 * Zero-GC Unified Constraint Pipeline Arbitrator for longitudinal speed & gap control.
 *
 * Collects competing proposals (signals, leader following, yellow box, box reservations,
 * pedestrians, side friction, incidents, emergency pullovers, curve grip, GLOSA, etc.)
 * into a reusable slot buffer and resolves:
 *   - The single tightest longitudinal gap constraint (`nearestGap`, `leadSpeed`, `isHardStop`)
 *   - The binding speed cap across all proposals (`desiredV`)
 *   - A crisp human-readable Indonesian `lockReason` and winning `blockerId`
 */

export type ConstraintKind =
  | 'free'
  | 'signal-red'
  | 'signal-yellow'
  | 'leader'
  | 'yield'
  | 'yellow-box'
  | 'box-reservation'
  | 'pedestrian'
  | 'side-friction'
  | 'incident'
  | 'emergency-pullover'
  | 'curve-grip'
  | 'conflict-corridor'
  | 'zipper'
  | 'blinker-pocket'
  | 'glosa';

export interface ConstraintProposal {
  kind: ConstraintKind;
  reason: string;
  maxGap: number;
  leadSpeed: number;
  speedCap: number;
  blockerId?: number;
  isHardStop?: boolean;
}

export interface ArbitrationResult {
  winningKind: ConstraintKind;
  lockReason: string;
  blockerId?: number;
  nearestGap: number;
  leadSpeed: number;
  desiredV: number;
  isHardStop: boolean;
}

const GAP_TIE_EPS = 1e-5;
const INITIAL_BUFFER_CAPACITY = 24;
const DEFAULT_FREE_REASON = 'Melaju Bebas';

const defaultOutResult: ArbitrationResult = {
  winningKind: 'free',
  lockReason: DEFAULT_FREE_REASON,
  blockerId: undefined,
  nearestGap: Infinity,
  leadSpeed: 0,
  desiredV: 0,
  isHardStop: false,
};

/**
 * Formats a compact, human-readable Indonesian status badge for a constraint kind.
 */
export function formatLockReasonBadge(kind: ConstraintKind, blockerId?: number): string {
  switch (kind) {
    case 'free':
      return 'Melaju Bebas';
    case 'signal-red':
      return 'Lampu Merah';
    case 'signal-yellow':
      return 'Lampu Kuning';
    case 'leader':
      return blockerId !== undefined ? `Ikuti #${blockerId}` : 'Ikuti Kendaraan';
    case 'yield':
      return blockerId !== undefined ? `Yield #${blockerId}` : 'Beri Jalan';
    case 'yellow-box':
      return 'Tahan Yellow Box';
    case 'box-reservation':
      return blockerId !== undefined ? `Reservasi Simpang #${blockerId}` : 'Reservasi Simpang';
    case 'pedestrian':
      return blockerId !== undefined ? `Pejalan Kaki #${blockerId}` : 'Pejalan Kaki';
    case 'side-friction':
      return 'Hambatan Samping';
    case 'incident':
      return blockerId !== undefined ? `Insiden #${blockerId}` : 'Insiden Jalan';
    case 'emergency-pullover':
      return 'Buka Jalur Darurat';
    case 'curve-grip':
      return 'Kecepatan Tikungan';
    case 'conflict-corridor':
      return blockerId !== undefined ? `Konflik Lajur #${blockerId}` : 'Konflik Lajur';
    case 'zipper':
      return blockerId !== undefined ? `Zipper #${blockerId}` : 'Gabung Zipper';
    case 'blinker-pocket':
      return 'Antre Belok';
    case 'glosa':
      return 'GLOSA Selaras Hijau';
  }
}

function createEmptyProposal(): ConstraintProposal {
  return {
    kind: 'free',
    reason: '',
    maxGap: Infinity,
    leadSpeed: 0,
    speedCap: Infinity,
    blockerId: undefined,
    isHardStop: false,
  };
}

/**
 * Single-pass, zero-GC arbitration over a slice of constraint proposals.
 */
function resolveSlice(
  baseDesiredV: number,
  proposals: readonly ConstraintProposal[],
  count: number,
  out: ArbitrationResult
): ArbitrationResult {
  const safeBaseV = baseDesiredV > 0 && Number.isFinite(baseDesiredV) ? baseDesiredV : 0;

  let desiredV = safeBaseV;
  let nearestGap = Infinity;
  let leadSpeed = safeBaseV;
  let isHardStop = false;

  let bestGapIdx = -1;
  let bestCapIdx = -1;
  let bestCapV = safeBaseV;

  for (let i = 0; i < count; i++) {
    const p = proposals[i];

    // 1. Speed cap binding (GLOSA, curve grip, side friction, emergency slow-down, etc.)
    const cap = p.speedCap;
    if (Number.isFinite(cap) && cap >= 0) {
      if (cap < desiredV) {
        desiredV = cap;
      }
      if (cap < bestCapV - GAP_TIE_EPS) {
        bestCapV = cap;
        bestCapIdx = i;
      }
    }

    // 2. Longitudinal gap binding
    const gap = p.maxGap;
    if (!Number.isNaN(gap) && gap < Infinity) {
      const pHard = p.isHardStop === true;
      const pLeadV = Number.isFinite(p.leadSpeed) && p.leadSpeed > 0 ? p.leadSpeed : 0;

      const isTighterGap = gap < nearestGap - GAP_TIE_EPS;
      const isTieWinner =
        Math.abs(gap - nearestGap) <= GAP_TIE_EPS &&
        ((pHard && !isHardStop) || (pHard === isHardStop && pLeadV < leadSpeed));

      if (bestGapIdx === -1 || isTighterGap || isTieWinner) {
        bestGapIdx = i;
        nearestGap = gap;
        leadSpeed = pLeadV;
        isHardStop = pHard;
      }
    }
  }

  // Pick winning constraint identity for HUD telemetry & explanation badge.
  let winnerIdx = -1;
  if (bestGapIdx !== -1) {
    // Prefer a zero-speed cap stop only if the gap obstacle is still farther than 2m ahead.
    if (bestCapIdx !== -1 && bestCapV <= 0.05 && nearestGap > 2.0) {
      winnerIdx = bestCapIdx;
    } else {
      winnerIdx = bestGapIdx;
    }
  } else if (bestCapIdx !== -1) {
    winnerIdx = bestCapIdx;
  }

  if (winnerIdx === -1) {
    out.winningKind = 'free';
    out.lockReason = DEFAULT_FREE_REASON;
    out.blockerId = undefined;
    out.nearestGap = Infinity;
    out.leadSpeed = safeBaseV;
    out.desiredV = desiredV;
    out.isHardStop = false;
    return out;
  }

  const winner = proposals[winnerIdx];
  out.winningKind = winner.kind;
  out.blockerId = winner.blockerId;
  out.lockReason =
    winner.reason.length > 0
      ? winner.reason
      : formatLockReasonBadge(winner.kind, winner.blockerId);
  out.nearestGap = nearestGap;
  out.leadSpeed = bestGapIdx !== -1 ? leadSpeed : desiredV;
  out.desiredV = desiredV;
  out.isHardStop = isHardStop || desiredV <= 0.01;
  return out;
}

/**
 * Functional helper for zero-GC constraint arbitration.
 * Writes directly into `out` when provided; otherwise reuses a module-level result object.
 */
export function arbitrateConstraints(
  baseDesiredV: number,
  proposals: readonly ConstraintProposal[],
  out?: ArbitrationResult
): ArbitrationResult {
  return resolveSlice(baseDesiredV, proposals, proposals.length, out ?? defaultOutResult);
}

/**
 * Stateful reusable constraint arbitrator backed by a pre-allocated slot buffer.
 * Zero heap allocations per vehicle tick after warm-up.
 */
export class ConstraintArbitrator {
  private readonly buffer: ConstraintProposal[] = [];
  private count = 0;
  private baseDesiredV = 0;
  private readonly result: ArbitrationResult = {
    winningKind: 'free',
    lockReason: DEFAULT_FREE_REASON,
    blockerId: undefined,
    nearestGap: Infinity,
    leadSpeed: 0,
    desiredV: 0,
    isHardStop: false,
  };

  constructor(initialCapacity = INITIAL_BUFFER_CAPACITY) {
    const cap = initialCapacity > 4 ? initialCapacity : INITIAL_BUFFER_CAPACITY;
    for (let i = 0; i < cap; i++) {
      this.buffer.push(createEmptyProposal());
    }
  }

  /** Clears the buffered proposals for the next vehicle tick. */
  public reset(baseDesiredV: number): void {
    this.count = 0;
    this.baseDesiredV = baseDesiredV > 0 && Number.isFinite(baseDesiredV) ? baseDesiredV : 0;
  }

  /** Copies a proposal into the internal zero-GC buffer. */
  public propose(p: ConstraintProposal): void {
    let slot: ConstraintProposal;
    if (this.count < this.buffer.length) {
      slot = this.buffer[this.count];
    } else {
      slot = createEmptyProposal();
      this.buffer.push(slot);
    }
    this.count++;

    slot.kind = p.kind;
    slot.reason = p.reason;
    slot.maxGap = p.maxGap;
    slot.leadSpeed = p.leadSpeed;
    slot.speedCap = p.speedCap;
    slot.blockerId = p.blockerId;
    slot.isHardStop = p.isHardStop === true;
  }

  /**
   * Direct field-based proposal helper so callers avoid allocating temporary
   * `ConstraintProposal` object literals in hot simulation loops.
   */
  public proposeValues(
    kind: ConstraintKind,
    reason: string,
    maxGap: number,
    leadSpeed: number,
    speedCap: number,
    blockerId?: number,
    isHardStop = false
  ): void {
    let slot: ConstraintProposal;
    if (this.count < this.buffer.length) {
      slot = this.buffer[this.count];
    } else {
      slot = createEmptyProposal();
      this.buffer.push(slot);
    }
    this.count++;

    slot.kind = kind;
    slot.reason = reason;
    slot.maxGap = maxGap;
    slot.leadSpeed = leadSpeed;
    slot.speedCap = speedCap;
    slot.blockerId = blockerId;
    slot.isHardStop = isHardStop;
  }

  /** Resolves all proposals recorded since `reset()` and returns the winning arbitration result. */
  public arbitrate(out?: ArbitrationResult): ArbitrationResult {
    return resolveSlice(this.baseDesiredV, this.buffer, this.count, out ?? this.result);
  }

  /** Number of proposals currently buffered since the last `reset()`. */
  public get proposalCount(): number {
    return this.count;
  }
}
