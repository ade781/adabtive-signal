type AudioContextCtor = typeof AudioContext;

interface WindowWithWebkitAudio extends Window {
  AudioContext?: AudioContextCtor;
  webkitAudioContext?: AudioContextCtor;
}

const HORN_COOLDOWN_MS = 650;
const SIREN_COOLDOWN_MS = 900;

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
 * Zero-asset Web Audio API contextual sound synthesizer for Adaptive Signal.
 * Starts muted by default so AudioContext is only unlocked after explicit user action.
 */
export class SoundEngine {
  private muted = true;
  private ctx: AudioContext | null = null;
  private lastHornMs = 0;
  private lastSirenMs = 0;

  private rainSource: AudioBufferSourceNode | null = null;
  private rainGain: GainNode | null = null;
  private rainIntensity = 0;
  private noiseBuffer: AudioBuffer | null = null;

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(muted: boolean): void {
    this.muted = Boolean(muted);
    if (this.muted) {
      this.silenceRainNode();
      return;
    }
    const ctx = this.ensureContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    this.applyRainAmbience(this.rainIntensity);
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

  /**
   * Plays a short dual-tone vehicle horn beep, rate-limited to prevent audio spam.
   */
  public playHorn(intensity = 0.7): void {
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
    master.connect(ctx.destination);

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
  public playSirenPulse(): void {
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
    gain.connect(ctx.destination);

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
  public playCollision(): void {
    if (this.muted) return;
    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;

    const t0 = ctx.currentTime;
    const dur = 0.22;

    const noise = ctx.createBufferSource();
    noise.buffer = this.ensureNoiseBuffer(ctx);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(420, t0);
    filter.frequency.exponentialRampToValueAtTime(95, t0 + dur);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.18, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);

    noise.start(t0);
    noise.stop(t0 + dur + 0.01);
  }

  /**
   * Updates continuous filtered white-noise rain ambience scaled to rain intensity (0..1).
   */
  public updateRainAmbience(intensity: number): void {
    this.rainIntensity = clamp(intensity, 0, 1);
    this.applyRainAmbience(this.rainIntensity);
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

  private silenceRainNode(): void {
    if (!this.rainGain || !this.ctx) return;
    try {
      this.rainGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.08);
    } catch {
      // Ignore teardown races
    }
  }
}

export const soundEngine = new SoundEngine();
