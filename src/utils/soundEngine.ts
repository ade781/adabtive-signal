import { SimEvent } from '../engine/simEvents';

type AudioContextCtor = typeof AudioContext;

interface WindowWithWebkitAudio extends Window {
  AudioContext?: AudioContextCtor;
  webkitAudioContext?: AudioContextCtor;
}

const HORN_COOLDOWN_MS = 650;
const SIREN_COOLDOWN_MS = 900;
const BRAKE_COOLDOWN_MS = 520;
const PELICAN_COOLDOWN_MS = 700;
const COLLISION_COOLDOWN_MS = 280;
const COMBO_COOLDOWN_MS = 260;
const CLEAR_COOLDOWN_MS = 600;
const DIRECTOR_COOLDOWN_MS = 800;

const SPATIAL_REF_DISTANCE_M = 45;
const MAX_STEREO_PAN = 0.85;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as WindowWithWebkitAudio;
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/**
 * Zero-asset Web Audio API contextual & spatial sound synthesizer for Adaptive Signal.
 * Starts muted by default so AudioContext is only unlocked after explicit user action.
 */
export class SoundEngine {
  private muted = true;
  private ctx: AudioContext | null = null;
  private lastHornMs = 0;
  private lastSirenMs = 0;
  private lastBrakeMs = 0;
  private lastPelicanMs = 0;
  private lastCollisionMs = 0;
  private lastComboMs = 0;
  private lastClearMs = 0;
  private lastDirectorMs = 0;

  private rainSource: AudioBufferSourceNode | null = null;
  private rainGain: GainNode | null = null;
  private rainIntensity = 0;

  private citySource: AudioBufferSourceNode | null = null;
  private cityFilter: BiquadFilterNode | null = null;
  private cityGain: GainNode | null = null;
  private cityDensity = 0;

  private noiseBuffer: AudioBuffer | null = null;

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(muted: boolean): void {
    this.muted = Boolean(muted);
    if (this.muted) {
      this.silenceRainNode();
      this.silenceCityNode();
      return;
    }
    const ctx = this.ensureContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    this.applyRainAmbience(this.rainIntensity);
    this.applyCityAmbience(this.cityDensity);
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      this.ctx = new Ctor();
      return this.ctx;
    } catch {
      return null;
    }
  }

  private ensureNoiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBuffer && this.noiseBuffer.sampleRate === ctx.sampleRate) {
      return this.noiseBuffer;
    }
    const length = ctx.sampleRate * 2;
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = buffer;
    return buffer;
  }

  private computeSpatial(
    worldX: number,
    worldY: number,
    listenerX: number,
    listenerY: number
  ): { pan: number; attenuation: number } {
    const dx =
      (Number.isFinite(worldX) ? worldX : 0) - (Number.isFinite(listenerX) ? listenerX : 0);
    const dy =
      (Number.isFinite(worldY) ? worldY : 0) - (Number.isFinite(listenerY) ? listenerY : 0);
    const pan = clamp(dx / SPATIAL_REF_DISTANCE_M, -MAX_STEREO_PAN, MAX_STEREO_PAN);
    const dist = Math.hypot(dx, dy);
    const attenuation = 1 / (1 + dist / SPATIAL_REF_DISTANCE_M);
    return { pan, attenuation };
  }

  private createSpatialOutput(ctx: AudioContext, pan = 0, attenuation = 1): AudioNode {
    const attenNode = ctx.createGain();
    attenNode.gain.setValueAtTime(clamp(attenuation, 0.05, 1), ctx.currentTime);

    const clampedPan = clamp(pan, -MAX_STEREO_PAN, MAX_STEREO_PAN);
    if (typeof ctx.createStereoPanner === 'function' && Math.abs(clampedPan) > 0.01) {
      try {
        const panner = ctx.createStereoPanner();
        panner.pan.setValueAtTime(clampedPan, ctx.currentTime);
        attenNode.connect(panner);
        panner.connect(ctx.destination);
        return attenNode;
      } catch {
        // Fallback to mono destination below
      }
    }

    attenNode.connect(ctx.destination);
    return attenNode;
  }

  /**
   * Plays a short dual-tone vehicle horn beep, rate-limited to prevent audio spam.
   */
  public playHorn(intensity = 0.7, pan = 0, attenuation = 1): void {
    if (this.muted) return;
    const nowMs = Date.now();
    if (nowMs - this.lastHornMs < HORN_COOLDOWN_MS) return;

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    this.lastHornMs = nowMs;

    const gainScale = clamp(intensity, 0.15, 1) * 0.08;
    const t0 = ctx.currentTime;
    const dur = 0.17;

    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, t0);
    master.gain.exponentialRampToValueAtTime(gainScale, t0 + 0.015);
    master.gain.setValueAtTime(gainScale * 0.9, t0 + dur - 0.035);
    master.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    master.connect(this.createSpatialOutput(ctx, pan, attenuation));

    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    oscA.type = 'sawtooth';
    oscB.type = 'triangle';
    oscA.frequency.setValueAtTime(415, t0);
    oscB.frequency.setValueAtTime(523.25, t0);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(920, t0);
    filter.Q.setValueAtTime(1.4, t0);

    oscA.connect(filter);
    oscB.connect(filter);
    filter.connect(master);

    oscA.start(t0);
    oscB.start(t0);
    oscA.stop(t0 + dur + 0.01);
    oscB.stop(t0 + dur + 0.01);
  }

  /**
   * Plays a subtle hi-lo emergency siren pulse, rate-limited to avoid fatigue.
   */
  public playSirenPulse(pan = 0, attenuation = 1): void {
    if (this.muted) return;
    const nowMs = Date.now();
    if (nowMs - this.lastSirenMs < SIREN_COOLDOWN_MS) return;

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    this.lastSirenMs = nowMs;

    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const filter = ctx.createBiquadFilter();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(660, t0);
    osc.frequency.setValueAtTime(880, t0 + 0.16);
    osc.frequency.setValueAtTime(660, t0 + 0.32);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1800, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.045, t0 + 0.03);
    gain.gain.setValueAtTime(0.04, t0 + 0.38);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.46);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.createSpatialOutput(ctx, pan, attenuation));

    osc.start(t0);
    osc.stop(t0 + 0.48);
  }

  /**
   * Plays a crisp subtle UI / signal override click tick.
   */
  public playClick(): void {
    if (this.muted) return;
    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;

    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(1150, t0);
    osc.frequency.exponentialRampToValueAtTime(480, t0 + 0.028);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.055, t0 + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.032);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(t0);
    osc.stop(t0 + 0.036);
  }

  /**
   * Plays a short low-pass noise thud for minor fender-bender / collision events.
   */
  public playCollision(intensity = 1, pan = 0, attenuation = 1): void {
    if (this.muted) return;
    const nowMs = Date.now();
    if (nowMs - this.lastCollisionMs < COLLISION_COOLDOWN_MS) return;

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    this.lastCollisionMs = nowMs;

    const t0 = ctx.currentTime;
    const dur = 0.22;
    const level = clamp(intensity, 0.25, 1) * 0.18;

    const noise = ctx.createBufferSource();
    noise.buffer = this.ensureNoiseBuffer(ctx);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(420, t0);
    filter.frequency.exponentialRampToValueAtTime(95, t0 + dur);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(level, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(this.createSpatialOutput(ctx, pan, attenuation));

    noise.start(t0);
    noise.stop(t0 + dur + 0.01);
  }

  /**
   * Plays a rate-limited high-Q bandpass filtered tire brake screech.
   */
  public playBrakeScreech(intensity = 0.6, pan = 0, attenuation = 1): void {
    if (this.muted) return;
    const nowMs = Date.now();
    if (nowMs - this.lastBrakeMs < BRAKE_COOLDOWN_MS) return;

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    this.lastBrakeMs = nowMs;

    const clamped = clamp(intensity, 0.15, 1);
    const t0 = ctx.currentTime;
    const dur = 0.15 + clamped * 0.16;

    const noise = ctx.createBufferSource();
    noise.buffer = this.ensureNoiseBuffer(ctx);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(2050 + clamped * 750, t0);
    filter.frequency.exponentialRampToValueAtTime(1480 + clamped * 220, t0 + dur);
    filter.Q.setValueAtTime(9.5, t0);

    const gain = ctx.createGain();
    const peak = 0.025 + clamped * 0.055;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(this.createSpatialOutput(ctx, pan, attenuation));

    noise.start(t0);
    noise.stop(t0 + dur + 0.015);
  }

  /**
   * Plays a rate-limited crisp pelican crossing double-beep.
   */
  public playPelicanBeep(pan = 0, attenuation = 1): void {
    if (this.muted) return;
    const nowMs = Date.now();
    if (nowMs - this.lastPelicanMs < PELICAN_COOLDOWN_MS) return;

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    this.lastPelicanMs = nowMs;

    const out = this.createSpatialOutput(ctx, pan, attenuation);
    const t0 = ctx.currentTime;

    for (let i = 0; i < 2; i += 1) {
      const start = t0 + i * 0.095;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(2450, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.028, start + 0.005);
      gain.gain.setValueAtTime(0.024, start + 0.042);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.058);

      osc.connect(gain);
      gain.connect(out);
      osc.start(start);
      osc.stop(start + 0.065);
    }
  }

  /**
   * Plays an ascending triangle arpeggio chime for combo level-ups.
   */
  public playComboChime(level = 1): void {
    if (this.muted) return;
    const nowMs = Date.now();
    if (nowMs - this.lastComboMs < COMBO_COOLDOWN_MS) return;

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    this.lastComboMs = nowMs;

    const semitoneShift = Math.min(5, Math.max(0, Math.floor(level) - 1));
    const ratio = Math.pow(2, semitoneShift / 12);
    const notes = [523.25, 659.25, 783.99];
    const t0 = ctx.currentTime;

    notes.forEach((baseFreq, idx) => {
      const start = t0 + idx * 0.06;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'triangle';
      osc.frequency.setValueAtTime(baseFreq * ratio, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.05, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.24);
    });
  }

  /**
   * Plays a clean bright two-note confirmation when an emergency corridor clears.
   */
  public playEmergencyCleared(): void {
    if (this.muted) return;
    const nowMs = Date.now();
    if (nowMs - this.lastClearMs < CLEAR_COOLDOWN_MS) return;

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    this.lastClearMs = nowMs;

    const notes = [659.25, 880];
    const t0 = ctx.currentTime;

    notes.forEach((freq, idx) => {
      const start = t0 + idx * 0.085;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.052, start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.24);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.26);
    });
  }

  /**
   * Plays a subtle low-to-mid alert tone when a live director event begins.
   */
  public playDirectorAlert(): void {
    if (this.muted) return;
    const nowMs = Date.now();
    if (nowMs - this.lastDirectorMs < DIRECTOR_COOLDOWN_MS) return;

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    this.lastDirectorMs = nowMs;

    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(220, t0);
    osc.frequency.exponentialRampToValueAtTime(349.23, t0 + 0.14);
    osc.frequency.setValueAtTime(349.23, t0 + 0.26);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(980, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.06, t0 + 0.025);
    gain.gain.setValueAtTime(0.045, t0 + 0.22);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.36);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);

    osc.start(t0);
    osc.stop(t0 + 0.38);
  }

  /**
   * Updates continuous filtered white-noise rain ambience scaled to rain intensity (0..1).
   */
  public updateRainAmbience(intensity: number): void {
    this.rainIntensity = clamp(intensity, 0, 1);
    this.applyRainAmbience(this.rainIntensity);
  }

  /**
   * Updates soft low-pass city traffic noise bed modulated by trafficDensity (0..1) plus rain ambience.
   */
  public updateAmbientCity(trafficDensity: number, rainIntensity: number): void {
    this.cityDensity = clamp(trafficDensity, 0, 1);
    this.applyCityAmbience(this.cityDensity);
    this.updateRainAmbience(rainIntensity);
  }

  /**
   * Routes drained SimEvent[] items directly into spatialized synthesized audio with rate-limiting.
   */
  public consumeEvents(events: readonly SimEvent[], listenerX = 0, listenerY = 0): void {
    if (this.muted || events.length === 0) return;
    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;

    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      const { pan, attenuation } = this.computeSpatial(ev.x, ev.y, listenerX, listenerY);

      switch (ev.kind) {
        case 'collision':
          this.playCollision(ev.intensity, pan, attenuation);
          break;
        case 'near_miss':
          this.playBrakeScreech(Math.max(0.45, ev.intensity * 0.8), pan, attenuation);
          break;
        case 'ped_near_miss':
          this.playBrakeScreech(Math.max(0.5, ev.intensity * 0.85), pan, attenuation);
          break;
        case 'brake_screech':
          this.playBrakeScreech(ev.intensity, pan, attenuation);
          break;
        case 'horn':
          this.playHorn(ev.intensity, pan, attenuation);
          break;
        case 'siren_pulse':
          this.playSirenPulse(pan, attenuation);
          break;
        case 'pelican_beep':
          this.playPelicanBeep(pan, attenuation);
          break;
        case 'signal_click':
          this.playClick();
          break;
        case 'emergency_cleared':
          this.playEmergencyCleared();
          break;
        case 'combo_up':
          this.playComboChime(ev.value ?? 1);
          break;
        case 'director_event':
          this.playDirectorAlert();
          break;
        case 'challenge_result':
          if ((ev.value ?? 0) > 0) {
            this.playEmergencyCleared();
          } else {
            this.playDirectorAlert();
          }
          break;
        case 'signal_change':
        case 'combo_break':
          break;
      }
    }
  }

  private applyRainAmbience(intensity: number): void {
    if (this.muted || intensity < 0.05) {
      this.silenceRainNode();
      return;
    }

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;

    if (!this.rainSource || !this.rainGain) {
      const source = ctx.createBufferSource();
      source.buffer = this.ensureNoiseBuffer(ctx);
      source.loop = true;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1400, ctx.currentTime);
      filter.Q.setValueAtTime(0.45, ctx.currentTime);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);

      source.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);
      source.start();

      this.rainSource = source;
      this.rainGain = gain;
    }

    const targetGain = clamp(intensity * 0.045, 0, 0.05);
    this.rainGain.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.18);
  }

  private applyCityAmbience(density: number): void {
    if (this.muted || density < 0.04) {
      this.silenceCityNode();
      return;
    }

    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;

    if (!this.citySource || !this.cityGain || !this.cityFilter) {
      const source = ctx.createBufferSource();
      source.buffer = this.ensureNoiseBuffer(ctx);
      source.loop = true;

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(240, ctx.currentTime);
      filter.Q.setValueAtTime(0.65, ctx.currentTime);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);

      source.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);
      source.start();

      this.citySource = source;
      this.cityFilter = filter;
      this.cityGain = gain;
    }

    const targetCutoff = 190 + density * 190;
    const targetGain = clamp(density * 0.022, 0, 0.025);
    this.cityFilter.frequency.setTargetAtTime(targetCutoff, ctx.currentTime, 0.25);
    this.cityGain.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.25);
  }

  private silenceRainNode(): void {
    if (!this.rainGain || !this.ctx) return;
    try {
      this.rainGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.08);
    } catch {
      // Ignore teardown races
    }
  }

  private silenceCityNode(): void {
    if (!this.cityGain || !this.ctx) return;
    try {
      this.cityGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.08);
    } catch {
      // Ignore teardown races
    }
  }
}

export const soundEngine = new SoundEngine();
