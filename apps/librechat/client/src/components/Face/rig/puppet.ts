/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * One face in movement: its springs, its blinks, its small gestures at rest, and how it is painted on a square canvas. It knows
 * nothing of the page; `clock.ts` steps it and tells it the size, the pixel ratio and the theme.
 */
import type { FaceExpression, FaceStyle } from '../ids';
import type { Character, Ctx, HeadView, Pose, Spring, Targets } from './types';
import { body, bust, headPose, onHead } from './bodies';
import { TAU, clamp, lerp, rng } from './math';
import { Y, mix, oval, raw } from './draw';
import { FREE, extras, hand, laptop, lens, props } from './props';
import { REST, SPRING, STATES } from './gestures';
import { miniOf } from './variant';

const SPRINGS = Object.keys(SPRING) as Spring[];
/** How long a tap's reaction stays, in seconds. */
const REACTION_S = 1.9;
const REACTIONS: readonly FaceExpression[] = ['laugh', 'wow', 'wink', 'love'];
const IDLE_CLIPS = ['flip', 'sigh', 'smile', 'stretch', 'glance', 'hum'] as const;
/** The integration step of the springs, in seconds: a stiff spring diverges on a longer one. */
const SUBSTEP = 0.008;
/** The moment a still pose is taken at: the state has set in and its prop is in place. */
export const STILL_AT = 1.2;

const still = (): Record<Spring, number> =>
  Object.fromEntries(SPRINGS.map((name) => [name, 0])) as Record<Spring, number>;

export class Puppet {
  character: Character;
  style: FaceStyle;
  state: FaceExpression;
  /** The state a reaction returns to. */
  private base: FaceExpression;
  private pose: Pose = {
    ...REST,
    _t: 0,
    _since: 0,
    _party: 9,
    _state: 'idle',
    _handKind: 1,
    _typing: 0,
  };

  private velocity = still();
  private random: () => number;
  private t: number;
  private since = 0;
  private held = 0;
  private party = 9;
  private blinkAt: number;
  private blink = 0;
  private handKind = 1;
  private kind: string | null = null;
  private clip: (typeof IDLE_CLIPS)[number] | null = null;
  private clipT = 0;
  private clipAt: number;

  constructor(character: Character, style: FaceStyle, state: FaceExpression, seed: number) {
    this.character = character;
    this.style = style;
    this.state = this.base = state;
    this.random = rng(seed);
    this.t = this.random() * 6;
    this.blinkAt = 1 + this.random() * 3;
    this.clipAt = 4 + this.random() * 6;
  }

  private enter(state: FaceExpression) {
    if (state === this.state) {
      return;
    }
    this.state = state;
    this.since = 0;
    this.blink = 0.13;
    this.velocity.squash += 1.1;
    this.velocity.y += 26;
  }

  /** The state the face is in from now on. */
  rest(state: FaceExpression) {
    this.base = state;
    this.held = 0;
    this.enter(state);
  }

  /** A tap: a short reaction, then back. */
  poke() {
    this.enter(REACTIONS[Math.floor(this.random() * REACTIONS.length)]);
    this.since = 0;
    this.held = REACTION_S;
  }

  private targets(since: number): Targets {
    const T: Targets = { ...REST };
    STATES[this.state](since, T);
    return T;
  }

  private temper(T: Targets) {
    const m = this.character.temper;
    if (!m) {
      return;
    }
    if (!T.smileL && T.lidL > 0.7) {
      T.lidL *= m.lid ?? 1;
      T.lidR *= m.lid ?? 1;
    }
    T.mx += m.mx ?? 0;
    T.roll += m.roll ?? 0;
    if (this.state === 'idle' || this.state === 'waiting' || this.state === 'listening') {
      T.browR += m.brow ?? 0;
    }
  }

  private read() {
    const p = this.pose;
    p._t = this.t;
    p._since = this.since;
    p._party = this.party;
    p._state = this.state;
    p._handKind = this.handKind;
    p._typing = Math.sin(this.t * 17) * p.laptop;
  }

  /** The pose of the state with no movement: every spring already where the state wants it. */
  settle(at = STILL_AT) {
    this.since = at;
    this.t = at;
    this.blink = 0;
    this.clip = null;
    const T = this.targets(at);
    this.temper(T);
    if (T.hand) {
      this.handKind = T.hand;
    }
    this.kind = T.kind ?? null;
    T.shoulder = T.yaw * -0.7;
    this.velocity = still();
    for (const name of SPRINGS) {
      this.pose[name] = T[name];
    }
    this.party = this.state === 'done' ? at : 9;
    this.read();
  }

  step(dt: number) {
    this.t += dt;
    this.since += dt;
    if (this.held && this.since > this.held) {
      this.held = 0;
      this.state = this.base;
      this.since = 0;
      this.blink = 0.12;
    }
    const T = this.targets(this.since);
    const p = this.pose;
    if (T.hand) {
      this.handKind = T.hand;
    }
    /* Blinks: at random, twice now and then, and on every big jump of the eyes. */
    this.blinkAt -= dt;
    if (this.blinkAt < 0) {
      this.blink = 0.12;
      this.blinkAt = this.random() < 0.18 ? 0.26 : 1.8 + this.random() * 3.6;
    }
    if (Math.abs(T.gx - p.gx) > 0.8 && this.blink <= 0 && this.random() < 0.5) {
      this.blink = 0.1;
    }
    if (this.blink > 0) {
      this.blink -= dt;
      T.lidL = 0;
      T.lidR = 0;
    }
    if (this.state === 'idle') {
      this.fidget(dt, T);
    }
    this.temper(T);
    /* One prop leaves before the next arrives. */
    if (T.kind && T.kind !== this.kind) {
      if (this.kind && p.prop > 0.1) {
        T.prop = 0;
      } else {
        this.kind = T.kind;
      }
    }
    const V = this.velocity;
    T.hair = -V.yaw * 0.5 - V.roll * 1.6 - V.x * 0.02;
    T.ear = -V.yaw * 0.55 - V.roll * 1.3 + V.y * 0.012;
    T.shoulder = p.yaw * -0.7;
    const n = Math.max(1, Math.ceil(dt / SUBSTEP));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      for (const q of SPRINGS) {
        const [s, z] = SPRING[q];
        V[q] += (s * (T[q] - p[q]) - 2 * z * Math.sqrt(s) * V[q]) * h;
        p[q] += V[q] * h;
      }
    }
    this.party = this.state === 'done' && this.since < dt * 1.5 ? 0 : this.party + dt;
    this.read();
  }

  /** The small gestures of a face at rest, one every several seconds. */
  private fidget(dt: number, T: Targets) {
    this.clipAt -= dt;
    if (this.clipAt < 0) {
      this.clip = IDLE_CLIPS[Math.floor(this.random() * IDLE_CLIPS.length)];
      this.clipT = 0;
      this.clipAt = 7 + this.random() * 7;
    }
    if (!this.clip) {
      return;
    }
    const q = (this.clipT += dt);
    if (this.clip === 'flip') {
      T.yaw = 0.1;
      T.roll = 0.03;
      if (q < 0.28) {
        T.yaw = -0.55;
        T.roll = -0.12;
      } else if (q < 0.62) {
        T.yaw = 0.62;
        T.roll = 0.16;
      }
      T.pitch = -0.1;
      T.lidL = T.lidR = q < 0.7 ? 0.25 : 0.9;
      T.mc = 0.9;
    } else if (this.clip === 'sigh') {
      T.y += q < 0.7 ? -3 : 2.5;
      T.lidL = T.lidR = q < 0.7 ? 1 : 0.3;
      T.mr = q > 0.7 ? 0.5 : 0;
      T.mo = q > 0.7 && q < 1.3 ? 0.12 : 0;
      T.browL = T.browR = q < 0.7 ? 0.4 : 0;
    } else if (this.clip === 'smile') {
      T.smileL = T.smileR = 0.95;
      T.mc = 1;
      T.mw = 1.08;
      T.roll = 0.06;
      T.blush = 0.9;
      T.gx = T.gy = 0;
    } else if (this.clip === 'stretch') {
      T.roll = q < 0.8 ? -0.2 : 0.18;
      T.lidL = T.lidR = 0.08;
      T.mw = 0.7;
      T.y -= 2;
    } else if (this.clip === 'glance') {
      T.gx = q < 0.7 ? 0.9 : -0.9;
      T.gy = -0.1;
      T.yaw = T.gx * 0.16;
      T.browR = 0.6;
    } else {
      T.roll = Math.sin(q * 6) * 0.08;
      T.lidL = T.lidR = 0.35;
      T.mc = 0.85;
      T.mw = 0.7;
    }
    if (q > 1.7) {
      this.clip = null;
    }
  }

  /**
   * Paints the face on `canvas`, a square of `size` CSS pixels at `ratio`. `dark` dims the disc on a dark theme; `mate` is the
   * voice the work is handed to, shown beside the face while it asks.
   */
  /** False where the canvas gives no context to draw with. */
  paint(canvas: HTMLCanvasElement, size: number, ratio: number, dark: boolean, mate?: Character) {
    const c = canvas.getContext('2d');
    if (!c) {
      return false;
    }
    const W = Math.round(size * ratio);
    if (canvas.width !== W) {
      canvas.width = canvas.height = W;
    }
    const own = this.character;
    this.prepare(own);
    const k = this.style === 'mini' ? miniOf(own) : own;
    const p = this.pose;
    /* Under 34 px the eyes are simpler, and the disc fills more of the square. */
    const small = size < 34;
    const sm = clamp((78 - size) / 34, 0, 1);
    const eased = sm * sm * (3 - 2 * sm);
    const u = W / 200;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, W, W);
    c.setTransform(u, 0, 0, u, 0, 0);
    const q = lerp(0.92, 1, eased);
    c.translate(100, 199);
    c.scale(q, q);
    c.translate(-100, -199);

    const R = lerp(90, 98, eased);
    const cy = lerp(108, 100, eased);
    this.disc(c, k, R, cy, dark);
    c.save();
    /* The bust is cut by the disc below, and free above it. */
    const cut = new Path2D();
    cut.rect(-50, -60, 300, 60 + cy);
    cut.arc(100, cy, R, 0, Math.PI);
    c.clip(cut);
    const tall = k.tall || (k.acc != null && k.acc.type !== 'clip');
    const z = lerp(1.14, tall ? 1.17 : 1.4, eased) * p.zoom * (k.scale ?? 1);
    c.translate(100 + p.x, lerp(94, tall ? 104 : 101, eased) + (k.dy ?? 0));
    c.scale(z, z);
    if (k.floats) {
      c.save();
      c.globalAlpha = 0.16;
      oval(c, 0, 66, 34 + p.y * 0.8, 5, '#1b2440');
      c.restore();
    }
    bust(c, k, p, small);
    const head = () =>
      onHead(c, k, p, () => {
        const view: HeadView = { ...headPose(p), whole: true };
        body(c, k, p, view, small);
      });
    if (!small || p.hand > 0.02) {
      hand(c, k, p);
    }
    laptop(c, p);
    const free = this.kind != null && FREE[this.kind] === 1;
    if (!free) {
      props(c, k, p, this.kind, this.since, small, mate);
    }
    if (!small) {
      lens(c, head, p);
    }
    c.restore();
    c.save();
    c.translate(100, 95);
    const e = lerp(1.06, 1.2, eased);
    c.scale(e, e);
    extras(c, p, this.t, k.accent);
    if (free) {
      const z0 = lerp(1.14, 1.4, eased) / e;
      c.scale(z0, z0);
      props(c, k, p, this.kind, this.since, small, mate);
    }
    c.restore();
    return true;
  }

  /** The style's repaints for this character, before anything is drawn. */
  private prepare(own: Character) {
    Y.name = this.style === 'mini' ? 'flat' : this.style;
    Y.raw = 0;
    Y.accent = own.accent;
    Y.id = own.id + (own.torso?.base ?? '') + (own.c?.base ?? '') + (own.hair?.base ?? '');
    const person = own.body !== 'beast';
    Y.keep = [
      own.hair?.base,
      own.hair?.dark,
      person ? own.torso?.base : undefined,
      person ? own.torso?.dark : undefined,
      own.torso?.scarf,
      own.torso?.bow,
      !own.hair && own.body === 'shape' ? own.c?.cap : undefined,
      own.acc?.color,
      own.acc?.dark,
      own.mouth.full ? own.mouth.lip : undefined,
      own.eye.iris,
      own.accent,
    ].filter((color): color is string => !!color);
    Y.skin = own.skin ? [own.skin.base, own.skin.shade] : null;
    Y.w = 3.4;
  }

  /** The disc behind the bust. */
  private disc(c: Ctx, k: Character, R: number, cy: number, dark: boolean) {
    raw(() => {
      if (Y.name === 'line' || Y.name === 'duo') {
        c.beginPath();
        c.arc(100, cy, R, 0, TAU);
        c.fillStyle = Y.name === 'line' ? '#f4f0e8' : mix(k.accent, '#fff7ea', 0.72);
        c.fill();
      } else {
        oval(c, 100, cy, R, R, dark ? mix(k.bg, '#10151a', 0.16) : k.bg);
      }
    });
  }
}
