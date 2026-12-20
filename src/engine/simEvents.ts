/**
 * Zero-GC reusable simulation event queue for decoupled VFX, spatial audio, and HUD feedback.
 * Producers emit events during fixed-timestep physics ticks; consumers drain them once per frame.
 */

export type SimEventKind =
  | 'collision'
  | 'near_miss'
  | 'brake_screech'
  | 'horn'
  | 'siren_pulse'
  | 'pelican_beep'
  | 'signal_change'
  | 'signal_click'
  | 'emergency_cleared'
  | 'combo_up'
  | 'combo_break'
  | 'director_event'
  | 'challenge_result'
  | 'ped_near_miss';

export interface SimEvent {
  kind: SimEventKind;
  x: number;
  y: number;
  intensity: number; // 0..1
  label?: string;
  value?: number;
  vehicleId?: number;
}

const DEFAULT_MAX_EVENTS = 192;

export class SimEventQueue {
  private readonly buffer: SimEvent[] = [];
  private count = 0;
  private readonly maxEvents: number;

  constructor(maxEvents = DEFAULT_MAX_EVENTS) {
    this.maxEvents = Math.max(32, maxEvents);
    for (let i = 0; i < Math.min(64, this.maxEvents); i++) {
      this.buffer.push({
        kind: 'signal_click',
        x: 0,
        y: 0,
        intensity: 0,
      });
    }
  }

  public emit(
    kind: SimEventKind,
    x: number,
    y: number,
    intensity = 0.7,
    label?: string,
    value?: number,
    vehicleId?: number
  ): void {
    if (this.count >= this.maxEvents) {
      // Drop low-priority audio/screech spam when queue is full, preserve high-impact events
      if (kind === 'brake_screech' || kind === 'horn' || kind === 'siren_pulse') {
        return;
      }
      // Overwrite oldest slot
      this.count = this.maxEvents - 1;
    }

    let slot: SimEvent;
    if (this.count < this.buffer.length) {
      slot = this.buffer[this.count];
    } else {
      slot = { kind, x, y, intensity };
      this.buffer.push(slot);
    }
    this.count++;

    slot.kind = kind;
    slot.x = Number.isFinite(x) ? x : 0;
    slot.y = Number.isFinite(y) ? y : 0;
    slot.intensity = Number.isFinite(intensity) ? Math.max(0, Math.min(1, intensity)) : 0.5;
    slot.label = label;
    slot.value = value;
    slot.vehicleId = vehicleId;
  }

  public drain(out: SimEvent[]): SimEvent[] {
    out.length = 0;
    const n = this.count;
    for (let i = 0; i < n; i++) {
      const src = this.buffer[i];
      out.push({
        kind: src.kind,
        x: src.x,
        y: src.y,
        intensity: src.intensity,
        label: src.label,
        value: src.value,
        vehicleId: src.vehicleId,
      });
    }
    this.count = 0;
    return out;
  }

  public getPendingCount(): number {
    return this.count;
  }

  public clear(): void {
    this.count = 0;
  }
}
