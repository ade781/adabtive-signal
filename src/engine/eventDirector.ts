import { ActiveDirectorEvent } from './types';

export type DirectorEventKind = ActiveDirectorEvent['kind'];

export interface DirectorAction {
  kind: DirectorEventKind;
  armId?: string;
  event: ActiveDirectorEvent;
}

export interface ComboState {
  comboCount: number;
  comboMultiplier: number;
  maxCombo: number;
  scoreTotal: number;
}

export interface ScoreEventResult {
  delta: number;
  comboCount: number;
  comboMultiplier: number;
  leveledUp: boolean;
}

interface DirectorEventDefinition {
  kind: DirectorEventKind;
  label: string;
  desc: string;
  durationSec: number;
  needsArm: boolean;
}

const MIN_COOLDOWN_SEC = 18;
const MAX_COOLDOWN_SEC = 30;
const DEFAULT_INITIAL_COOLDOWN_SEC = 18;
const SAFE_STREAK_INTERVAL_SEC = 20;

const DIRECTOR_EVENT_CATALOG: ReadonlyArray<DirectorEventDefinition> = [
  {
    kind: 'sudden_downpour',
    label: 'Hujan Deras Mendadak',
    desc: 'Curah hujan melonjak drastis; jarak pengereman memanjang dan visibilitas turun.',
    durationSec: 24,
    needsArm: false,
  },
  {
    kind: 'school_crossing',
    label: 'Rombongan Penyeberang Sekolah',
    desc: 'Gelombang pejalan kaki sekolah menyeberang serentak pada zebra cross.',
    durationSec: 16,
    needsArm: true,
  },
  {
    kind: 'emergency_convoy',
    label: 'Konvoi Darurat',
    desc: 'Kendaraan darurat melaju cepat meminta prioritas sinyal segera.',
    durationSec: 18,
    needsArm: true,
  },
  {
    kind: 'truck_breakdown',
    label: 'Truk Mogok di Lajur',
    desc: 'Kendaraan berat mogok sementara dan memicu hambatan samping mendadak.',
    durationSec: 22,
    needsArm: true,
  },
  {
    kind: 'sensor_blackout',
    label: 'Sensor Adaptif Padam',
    desc: 'Detektor loop kehilangan sinyal sementara; lampu kembali ke siklus tetap.',
    durationSec: 18,
    needsArm: false,
  },
];

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function computeComboMultiplier(comboCount: number): number {
  if (comboCount >= 10) return 3.0;
  if (comboCount >= 6) return 2.5;
  if (comboCount >= 4) return 2.0;
  if (comboCount >= 2) return 1.5;
  return 1.0;
}

/**
 * Deterministic, seeded Live Event Director and combo/score tracker.
 * Emits one DirectorAction on the exact tick a dynamic event begins.
 */
export class EventDirector {
  private activeEvent: ActiveDirectorEvent | null = null;
  private cooldownSec = DEFAULT_INITIAL_COOLDOWN_SEC;
  private eventSeq = 0;
  private lastKind: DirectorEventKind | null = null;

  private comboCount = 0;
  private maxCombo = 0;
  private scoreTotal = 0;
  private safeStreakSec = 0;

  public reset(initialCooldownSec?: number): void {
    this.activeEvent = null;
    this.cooldownSec =
      initialCooldownSec !== undefined && Number.isFinite(initialCooldownSec) && initialCooldownSec >= 0
        ? initialCooldownSec
        : DEFAULT_INITIAL_COOLDOWN_SEC;
    this.eventSeq = 0;
    this.lastKind = null;

    this.comboCount = 0;
    this.maxCombo = 0;
    this.scoreTotal = 0;
    this.safeStreakSec = 0;
  }

  public step(
    dt: number,
    enabled: boolean,
    armOrder: readonly string[],
    rng: () => number
  ): DirectorAction | null {
    const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;

    if (this.activeEvent !== null) {
      this.activeEvent.remainingSec -= safeDt;
      if (this.activeEvent.remainingSec <= 0) {
        this.activeEvent = null;
        this.cooldownSec = this.nextCooldown(rng);
      }
      return null;
    }

    if (!enabled) {
      return null;
    }

    this.cooldownSec -= safeDt;
    if (this.cooldownSec > 0) {
      return null;
    }

    let idx = Math.floor(clamp01(rng()) * DIRECTOR_EVENT_CATALOG.length);
    if (idx >= DIRECTOR_EVENT_CATALOG.length) {
      idx = DIRECTOR_EVENT_CATALOG.length - 1;
    }

    let def = DIRECTOR_EVENT_CATALOG[idx];
    if (this.lastKind !== null && def.kind === this.lastKind && DIRECTOR_EVENT_CATALOG.length > 1) {
      def = DIRECTOR_EVENT_CATALOG[(idx + 1) % DIRECTOR_EVENT_CATALOG.length];
    }

    let armId: string | undefined;
    if (def.needsArm && armOrder.length > 0) {
      let armIdx = Math.floor(clamp01(rng()) * armOrder.length);
      if (armIdx >= armOrder.length) {
        armIdx = armOrder.length - 1;
      }
      armId = armOrder[armIdx];
    }

    this.eventSeq += 1;
    this.lastKind = def.kind;
    this.activeEvent = {
      id: `dir-${this.eventSeq}-${def.kind}`,
      kind: def.kind,
      label: def.label,
      desc: def.desc,
      remainingSec: def.durationSec,
      durationSec: def.durationSec,
    };

    return {
      kind: def.kind,
      armId,
      event: { ...this.activeEvent },
    };
  }

  public getActiveEvent(): ActiveDirectorEvent | null {
    return this.activeEvent ? { ...this.activeEvent } : null;
  }

  public isDownpourForced(): boolean {
    return this.activeEvent !== null && this.activeEvent.kind === 'sudden_downpour';
  }

  public isSensorBlackout(): boolean {
    return this.activeEvent !== null && this.activeEvent.kind === 'sensor_blackout';
  }

  public recordScoreEvent(points: number, incrementsCombo: boolean): ScoreEventResult {
    const safePoints = Number.isFinite(points) ? points : 0;
    const prevMultiplier = computeComboMultiplier(this.comboCount);

    if (incrementsCombo) {
      this.comboCount += 1;
      if (this.comboCount > this.maxCombo) {
        this.maxCombo = this.comboCount;
      }
    }

    const comboMultiplier = computeComboMultiplier(this.comboCount);
    const leveledUp = incrementsCombo && comboMultiplier > prevMultiplier;
    const delta = Math.round(safePoints * comboMultiplier);
    this.scoreTotal = Math.max(0, this.scoreTotal + delta);

    return {
      delta,
      comboCount: this.comboCount,
      comboMultiplier,
      leveledUp,
    };
  }

  public breakCombo(): boolean {
    const wasActive = this.comboCount >= 2;
    this.comboCount = 0;
    this.safeStreakSec = 0;
    return wasActive;
  }

  public recordSafeTick(dt: number, hasNearMissOrCrash: boolean): boolean {
    if (hasNearMissOrCrash) {
      this.safeStreakSec = 0;
      return false;
    }

    const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    this.safeStreakSec += safeDt;

    if (this.safeStreakSec >= SAFE_STREAK_INTERVAL_SEC) {
      this.safeStreakSec -= SAFE_STREAK_INTERVAL_SEC;
      return true;
    }
    return false;
  }

  public getComboState(): ComboState {
    return {
      comboCount: this.comboCount,
      comboMultiplier: computeComboMultiplier(this.comboCount),
      maxCombo: this.maxCombo,
      scoreTotal: this.scoreTotal,
    };
  }

  private nextCooldown(rng: () => number): number {
    return MIN_COOLDOWN_SEC + clamp01(rng()) * (MAX_COOLDOWN_SEC - MIN_COOLDOWN_SEC);
  }
}
