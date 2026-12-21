import { SimEvent } from '../engine/simEvents';
import { CanvasViewport } from './viewport';

export type ParticleKind = 'smoke' | 'spray' | 'spark' | 'debris' | 'ring';

interface ParticleSlot {
  active: boolean;
  kind: ParticleKind;
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  age: number;
  life: number;
  color: string;
}

interface PopupSlot {
  active: boolean;
  x: number;
  y: number;
  text: string;
  color: string;
  age: number;
  life: number;
}

const PARTICLE_POOL_SIZE = 260;
const POPUP_POOL_SIZE = 24;
const MAX_SHAKE_M = 0.55;
const SHAKE_DECAY_RATE = 9.0;
const MAX_FRAME_DT = 0.05;

export class VfxSystem {
  private readonly particles: ParticleSlot[];
  private readonly popups: PopupSlot[];
  private particleCursor = 0;
  private popupCursor = 0;

  private shakeMag = 0;
  private shakePhase = 0;
  private readonly shakeOffset: { x: number; y: number } = { x: 0, y: 0 };

  private rngState = 0x5f3759df;

  constructor() {
    this.particles = new Array<ParticleSlot>(PARTICLE_POOL_SIZE);
    for (let i = 0; i < PARTICLE_POOL_SIZE; i++) {
      this.particles[i] = {
        active: false,
        kind: 'smoke',
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        size: 0.2,
        age: 0,
        life: 0.5,
        color: '#CBD5E1',
      };
    }

    this.popups = new Array<PopupSlot>(POPUP_POOL_SIZE);
    for (let i = 0; i < POPUP_POOL_SIZE; i++) {
      this.popups[i] = {
        active: false,
        x: 0,
        y: 0,
        text: '',
        color: '#F8FAFC',
        age: 0,
        life: 1.4,
      };
    }
  }

  public reset(): void {
    for (let i = 0; i < PARTICLE_POOL_SIZE; i++) {
      this.particles[i].active = false;
    }
    for (let i = 0; i < POPUP_POOL_SIZE; i++) {
      this.popups[i].active = false;
    }
    this.particleCursor = 0;
    this.popupCursor = 0;
    this.shakeMag = 0;
    this.shakePhase = 0;
    this.shakeOffset.x = 0;
    this.shakeOffset.y = 0;
  }

  private rand(): number {
    let x = this.rngState;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x >>> 0;
    return (this.rngState & 0x00ffffff) / 0x01000000;
  }

  public spawnParticle(
    kind: ParticleKind,
    x: number,
    y: number,
    vx: number,
    vy: number,
    size: number,
    lifeSec: number,
    color: string
  ): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || lifeSec <= 0) return;

    // Prefer an inactive slot starting from cursor; overwrite cursor slot if pool is full
    let slot: ParticleSlot | null = null;
    for (let step = 0; step < PARTICLE_POOL_SIZE; step++) {
      const idx = (this.particleCursor + step) % PARTICLE_POOL_SIZE;
      const cand = this.particles[idx];
      if (!cand.active) {
        slot = cand;
        this.particleCursor = (idx + 1) % PARTICLE_POOL_SIZE;
        break;
      }
    }
    if (!slot) {
      slot = this.particles[this.particleCursor];
      this.particleCursor = (this.particleCursor + 1) % PARTICLE_POOL_SIZE;
    }

    slot.active = true;
    slot.kind = kind;
    slot.x = x;
    slot.y = y;
    slot.vx = Number.isFinite(vx) ? vx : 0;
    slot.vy = Number.isFinite(vy) ? vy : 0;
    slot.size = Math.max(0.05, size);
    slot.age = 0;
    slot.life = lifeSec;
    slot.color = color;
  }

  public spawnPopup(
    x: number,
    y: number,
    text: string,
    color: string,
    lifeSec = 1.45
  ): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !text) return;

    let slot: PopupSlot | null = null;
    for (let step = 0; step < POPUP_POOL_SIZE; step++) {
      const idx = (this.popupCursor + step) % POPUP_POOL_SIZE;
      const cand = this.popups[idx];
      if (!cand.active) {
        slot = cand;
        this.popupCursor = (idx + 1) % POPUP_POOL_SIZE;
        break;
      }
    }
    if (!slot) {
      slot = this.popups[this.popupCursor];
      this.popupCursor = (this.popupCursor + 1) % POPUP_POOL_SIZE;
    }

    slot.active = true;
    slot.x = x;
    slot.y = y;
    slot.text = text;
    slot.color = color;
    slot.age = 0;
    slot.life = Math.max(0.4, lifeSec);
  }

  public addShake(intensity: number): void {
    if (!Number.isFinite(intensity) || intensity <= 0) return;
    const clamped = Math.min(1, intensity);
    const boost = clamped * 0.48;
    this.shakeMag = Math.min(MAX_SHAKE_M, Math.max(this.shakeMag, boost) + boost * 0.22);
  }

  public ingestEvents(events: readonly SimEvent[], shakeEnabled = true): void {
    const n = events.length;
    for (let i = 0; i < n; i++) {
      const ev = events[i];
      const intensity = Math.max(0.15, Math.min(1, ev.intensity || 0.7));

      switch (ev.kind) {
        case 'collision': {
          // Shockwave ring
          this.spawnParticle('ring', ev.x, ev.y, 0, 0, 0.9 + intensity * 1.4, 0.58, '#F43F5E');
          this.spawnParticle('ring', ev.x, ev.y, 0, 0, 0.5 + intensity * 0.8, 0.42, '#FBBF24');

          // Spark burst
          const sparkCount = Math.round(10 + intensity * 8);
          for (let s = 0; s < sparkCount; s++) {
            const ang = this.rand() * Math.PI * 2;
            const spd = (5.0 + this.rand() * 11.0) * (0.65 + intensity * 0.55);
            const col = s % 3 === 0 ? '#FEF08A' : s % 2 === 0 ? '#F97316' : '#FBBF24';
            this.spawnParticle(
              'spark',
              ev.x,
              ev.y,
              Math.cos(ang) * spd,
              Math.sin(ang) * spd,
              0.18 + this.rand() * 0.16,
              0.24 + this.rand() * 0.26,
              col
            );
          }

          // Debris scatter
          const debrisCount = Math.round(5 + intensity * 5);
          for (let d = 0; d < debrisCount; d++) {
            const ang = this.rand() * Math.PI * 2;
            const spd = 2.0 + this.rand() * 6.5;
            const col = d % 2 === 0 ? '#475569' : '#94A3B8';
            this.spawnParticle(
              'debris',
              ev.x + (this.rand() - 0.5) * 0.5,
              ev.y + (this.rand() - 0.5) * 0.5,
              Math.cos(ang) * spd,
              Math.sin(ang) * spd,
              0.16 + this.rand() * 0.16,
              0.55 + this.rand() * 0.55,
              col
            );
          }

          // Impact dust puff
          for (let m = 0; m < 4; m++) {
            const ang = this.rand() * Math.PI * 2;
            const spd = 0.8 + this.rand() * 1.8;
            this.spawnParticle(
              'smoke',
              ev.x,
              ev.y,
              Math.cos(ang) * spd,
              Math.sin(ang) * spd,
              0.45 + this.rand() * 0.35,
              0.65 + this.rand() * 0.35,
              '#64748B'
            );
          }

          if (shakeEnabled) {
            this.addShake(intensity);
          }
          this.spawnPopup(ev.x, ev.y - 1.2, ev.label ?? 'TABRAKAN!', '#F43F5E', 1.75);
          break;
        }

        case 'near_miss':
        case 'ped_near_miss': {
          this.spawnParticle('ring', ev.x, ev.y, 0, 0, 1.15 + intensity * 0.65, 0.5, '#F59E0B');
          // Offset popup upward when near origin so Pak Ogah at (0,0) stays clearly visible
          const yOff = Math.hypot(ev.x, ev.y) < 3.0 ? -6.5 : -1.2;
          this.spawnPopup(ev.x, ev.y + yOff, ev.label ?? 'NYARIS!', '#F59E0B', 1.3);
          break;
        }

        case 'brake_screech': {
          const puffCount = Math.round(2 + intensity * 2);
          for (let p = 0; p < puffCount; p++) {
            const ox = (this.rand() - 0.5) * 0.65;
            const oy = (this.rand() - 0.5) * 0.65;
            this.spawnParticle(
              'smoke',
              ev.x + ox,
              ev.y + oy,
              (this.rand() - 0.5) * 1.2,
              (this.rand() - 0.5) * 1.2,
              0.28 + this.rand() * 0.22,
              0.45 + this.rand() * 0.3,
              '#CBD5E1'
            );
          }
          break;
        }

        case 'emergency_cleared': {
          this.spawnParticle('ring', ev.x, ev.y, 0, 0, 1.9, 0.72, '#10B981');
          this.spawnParticle('ring', ev.x, ev.y, 0, 0, 1.1, 0.5, '#34D399');
          this.spawnPopup(
            ev.x,
            ev.y - 1.1,
            ev.label ?? '+150 Ambulans Lolos!',
            '#10B981',
            1.7
          );
          break;
        }

        case 'combo_up': {
          this.spawnPopup(ev.x, ev.y - 1.0, ev.label ?? 'COMBO!', '#6366F1', 1.35);
          break;
        }

        case 'combo_break': {
          this.spawnPopup(ev.x, ev.y - 1.0, ev.label ?? 'COMBO PUTUS', '#F43F5E', 1.4);
          break;
        }

        case 'director_event': {
          const px = Number.isFinite(ev.x) && (ev.x !== 0 || ev.y !== 0) ? ev.x : 0;
          const py = Number.isFinite(ev.y) && (ev.x !== 0 || ev.y !== 0) ? ev.y : -10;
          this.spawnPopup(px, py, ev.label ?? 'EVENT BARU', '#F59E0B', 2.2);
          break;
        }

        default:
          break;
      }
    }
  }

  public step(dt: number): void {
    const safeDt = Math.max(0, Math.min(MAX_FRAME_DT, Number.isFinite(dt) ? dt : 0));
    if (safeDt <= 0) return;

    const dragSmoke = Math.exp(-2.2 * safeDt);
    const dragSpark = Math.exp(-4.5 * safeDt);
    const dragDebris = Math.exp(-3.0 * safeDt);

    for (let i = 0; i < PARTICLE_POOL_SIZE; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      p.age += safeDt;
      if (p.age >= p.life) {
        p.active = false;
        continue;
      }
      p.x += p.vx * safeDt;
      p.y += p.vy * safeDt;
      if (p.kind === 'smoke' || p.kind === 'spray') {
        p.vx *= dragSmoke;
        p.vy *= dragSmoke;
      } else if (p.kind === 'spark') {
        p.vx *= dragSpark;
        p.vy *= dragSpark;
      } else if (p.kind === 'debris') {
        p.vx *= dragDebris;
        p.vy *= dragDebris;
      }
    }

    for (let i = 0; i < POPUP_POOL_SIZE; i++) {
      const pop = this.popups[i];
      if (!pop.active) continue;
      pop.age += safeDt;
      if (pop.age >= pop.life) {
        pop.active = false;
      }
    }

    if (this.shakeMag > 0) {
      this.shakeMag *= Math.exp(-SHAKE_DECAY_RATE * safeDt);
      if (this.shakeMag < 0.004) {
        this.shakeMag = 0;
        this.shakeOffset.x = 0;
        this.shakeOffset.y = 0;
      } else {
        this.shakePhase += safeDt * 48;
        const ph = this.shakePhase;
        this.shakeOffset.x =
          (Math.sin(ph) * 0.62 + Math.sin(ph * 2.37) * 0.38) * this.shakeMag;
        this.shakeOffset.y =
          (Math.cos(ph * 1.31) * 0.62 + Math.sin(ph * 2.93) * 0.38) * this.shakeMag;
      }
    } else {
      this.shakeOffset.x = 0;
      this.shakeOffset.y = 0;
    }
  }

  public getShakeOffset(): { x: number; y: number } {
    return this.shakeOffset;
  }

  public drawWorldVfx(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    for (let i = 0; i < PARTICLE_POOL_SIZE; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      const t = p.age / p.life;
      const fade = 1 - t;

      if (p.kind === 'smoke') {
        ctx.globalAlpha = fade * fade * 0.42;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (0.75 + t * 1.55), 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'spray') {
        ctx.globalAlpha = fade * 0.34;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (0.7 + t * 0.9), 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'ring') {
        const radius = p.size * (0.45 + t * 2.65);
        ctx.globalAlpha = fade * 0.86;
        ctx.strokeStyle = p.color;
        ctx.lineWidth = Math.max(0.08, (0.28 - t * 0.18));
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
        ctx.stroke();
      } else if (p.kind === 'spark') {
        ctx.globalAlpha = Math.min(1, fade * 1.25);
        ctx.strokeStyle = p.color;
        ctx.lineWidth = Math.max(0.07, p.size * 0.55);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - p.vx * 0.055, p.y - p.vy * 0.055);
        ctx.stroke();
      } else {
        // debris
        const s = p.size;
        ctx.globalAlpha = fade * 0.92;
        ctx.fillStyle = p.color;
        ctx.fillRect(p.x - s * 0.5, p.y - s * 0.5, s, s * 0.72);
      }
    }
    ctx.restore();
  }

  public drawPopups(ctx: CanvasRenderingContext2D, viewport: CanvasViewport): void {
    let anyActive = false;
    for (let i = 0; i < POPUP_POOL_SIZE; i++) {
      if (this.popups[i].active) {
        anyActive = true;
        break;
      }
    }
    if (!anyActive) return;

    ctx.save();
    ctx.font = '700 10.5px "Inter", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let i = 0; i < POPUP_POOL_SIZE; i++) {
      const pop = this.popups[i];
      if (!pop.active) continue;

      const t = pop.age / pop.life;
      const sx = viewport.cx + pop.x * viewport.pxPerMeter;
      const sy = viewport.cy + pop.y * viewport.pxPerMeter - t * 34;

      if (sx < -120 || sx > viewport.width + 120 || sy < -40 || sy > viewport.height + 40) {
        continue;
      }

      const alphaIn = t < 0.12 ? t / 0.12 : 1;
      const alphaOut = t > 0.55 ? 1 - (t - 0.55) / 0.45 : 1;
      const alpha = Math.max(0, Math.min(1, alphaIn * alphaOut));

      const tw = ctx.measureText(pop.text).width + 14;
      const ph = 19;

      ctx.globalAlpha = alpha * 0.94;
      ctx.fillStyle = '#0F172A';
      ctx.strokeStyle = pop.color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(sx - tw * 0.5, sy - ph * 0.5, tw, ph, 5);
      ctx.fill();
      ctx.stroke();

      ctx.globalAlpha = alpha;
      ctx.fillStyle = '#F8FAFC';
      ctx.fillText(pop.text, sx, sy + 0.5);
    }

    ctx.restore();
  }
}
