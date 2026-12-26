/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * Every pose is a set of numbers, each on a spring of its own (`[stiffness, damping ratio]`). A state writes the targets from the
 * time spent in it, so any state flows into any other.
 */
import type { FaceExpression } from '../ids';
import type { Spring, Targets } from './types';
import { clamp } from './math';

export const SPRING: Record<Spring, [number, number]> = {
  yaw: [90, 0.72],
  pitch: [90, 0.72],
  roll: [70, 0.6],
  x: [110, 0.7],
  y: [150, 0.55],
  squash: [260, 0.42],
  zoom: [90, 0.8],
  gx: [900, 0.9],
  gy: [900, 0.9],
  lidL: [1500, 1],
  lidR: [1500, 1],
  smileL: [300, 0.8],
  smileR: [300, 0.8],
  wide: [320, 0.6],
  pupil: [120, 0.8],
  browL: [260, 0.55],
  browR: [260, 0.55],
  tilt: [220, 0.7],
  mw: [260, 0.62],
  mc: [240, 0.6],
  mo: [330, 0.62],
  mx: [200, 0.7],
  mr: [240, 0.7],
  blush: [40, 1],
  hair: [55, 0.28],
  hair2: [38, 0.22],
  ear: [80, 0.3],
  shoulder: [70, 0.55],
  hand: [120, 0.68],
  handA: [260, 0.45],
  laptop: [110, 0.72],
  lens: [110, 0.72],
  prop: [120, 0.7],
  lx: [60, 0.8],
  ly: [60, 0.8],
  bubble: [240, 0.5],
  dots: [120, 0.8],
  zz: [60, 1],
  cheer: [160, 0.6],
  glow: [60, 1],
};
export const REST: Record<Spring, number> = {
  yaw: 0,
  pitch: 0,
  roll: 0,
  x: 0,
  y: 0,
  squash: 0,
  zoom: 1,
  gx: 0,
  gy: 0,
  lidL: 1,
  lidR: 1,
  smileL: 0,
  smileR: 0,
  wide: 0,
  pupil: 1,
  browL: 0,
  browR: 0,
  tilt: 0,
  mw: 1,
  mc: 0.55,
  mo: 0,
  mx: 0,
  mr: 0,
  blush: 0.5,
  hair: 0,
  hair2: 0,
  ear: 0,
  shoulder: 0,
  hand: 0,
  handA: 0,
  laptop: 0,
  lens: 0,
  prop: 0,
  lx: 0,
  ly: 0,
  bubble: 0,
  dots: 0,
  zz: 0,
  cheer: 0,
  glow: 0,
};

/* ---------- states: each writes targets from the time spent in it ---------- */
const seq = <V>(t: number, list: ReadonlyArray<[number, V]>): V => {
  let k = 0,
    sum = 0;
  const len = list.reduce((a, b) => a + b[0], 0);
  t %= len;
  for (; k < list.length; k++) {
    sum += list[k][0];
    if (t < sum) break;
  }
  return list[k][1];
};
export const STATES: Record<FaceExpression, (t: number, p: Targets) => void> = {
  idle(t, p) {
    const g = seq(t + 1.2, [
      [2.6, [0, 0]],
      [1.3, [0.55, -0.1]],
      [2.2, [0, 0]],
      [1.1, [-0.5, 0.12]],
      [3, [0, 0]],
      [0.9, [0.25, -0.5]],
      [1.6, [0, 0]],
    ]);
    p.gx = g[0];
    p.gy = g[1];
    p.yaw = g[0] * 0.42 + Math.sin(t * 0.5) * 0.05;
    p.pitch = g[1] * 0.3;
    p.roll = Math.sin(t * 0.37) * 0.02 + g[0] * 0.025;
    p.mc = 0.55 + Math.sin(t * 0.4) * 0.06;
  },
  listening(t, p) {
    p.zoom = 1.05;
    p.y = 2;
    p.roll = 0.11 + Math.sin(t * 0.9) * 0.015;
    p.pitch = 0.16;
    p.wide = 0.28;
    p.browL = 0.5;
    p.browR = 0.62;
    p.mc = 0.62;
    p.pupil = 1.1;
    const s = seq(t, [
      [0.7, -0.42],
      [0.6, 0.02],
      [0.6, 0.42],
      [0.5, 0.05],
    ]);
    p.gx = s;
    p.gy = 0.62;
    p.yaw = s * 0.12;
    if (t % 3.4 > 2.7) p.pitch = 0.32;
  },
  thinking(t, p) {
    const s = seq(t, [
      [1.7, [0.62, -0.72]],
      [1.1, [-0.35, -0.78]],
      [1.5, [0.5, -0.6]],
      [0.8, [0.1, -0.8]],
    ]);
    p.gx = s[0];
    p.gy = s[1];
    p.yaw = 0.16 + s[0] * 0.22;
    p.pitch = -0.22;
    p.roll = -0.075 + Math.sin(t * 0.8) * 0.02;
    p.browL = 0.15;
    p.browR = 0.85;
    p.tilt = -0.15;
    p.mw = 0.62;
    p.mc = 0.12;
    p.mx = 0.34 + Math.sin(t * 1.5) * 0.12;
    p.hand = 1;
    p.dots = 1;
    p.lidL = 0.9;
  },
  working(t, p) {
    const line = (t * 0.85) % 1;
    p.gx = -0.55 + line * 1.1;
    p.gy = 0.85;
    p.pitch = 0.3;
    p.yaw = -0.1 + line * 0.16;
    p.laptop = 1;
    p.glow = 1;
    p.browL = -0.18;
    p.browR = -0.18;
    p.tilt = -0.35;
    p.mw = 0.74;
    p.mc = 0.3;
    p.y = Math.abs(Math.sin(t * 8.5)) * 1.1;
    p.lidL = p.lidR = 0.9;
    if (t % 5 > 4.1) {
      p.gx = 0;
      p.gy = 0.1;
      p.pitch = 0.05;
      p.mc = 0.7;
      p.browL = p.browR = 0.4;
      p.tilt = 0;
    }
  },
  browsing(t, p) {
    const s = seq(t, [
      [1.5, [-20, 4]],
      [1.2, [19, 3]],
      [1.3, [-4, 25]],
      [1.4, [20, -3]],
    ]);
    p.lens = 1;
    p.lx = s[0];
    p.ly = s[1];
    p.gx = s[0] / 30;
    p.gy = (s[1] - 4) / 40;
    p.yaw = s[0] / 95;
    p.pitch = 0.06;
    p.browL = s[0] < 0 ? 0.75 : 0.1;
    p.browR = s[0] > 0 ? 0.75 : 0.1;
    p.wide = 0.2;
    p.mw = 0.55;
    p.mo = 0.16;
    p.mr = 0.7;
    p.mc = 0.1;
    p.roll = -s[0] / 420;
  },
  waiting(t, p) {
    const c = t % 3.6;
    p.bubble = 1;
    p.roll = c < 1.8 ? 0.1 : -0.06;
    p.yaw = c < 1.8 ? 0.08 : -0.1;
    p.browL = 0.75;
    p.browR = 0.75;
    p.tilt = 0.35;
    p.wide = 0.22;
    p.pupil = 1.16;
    p.mc = 0.72;
    p.mw = 0.85;
    p.gy = -0.02;
    p.y = c > 1.8 && c < 2.05 ? -4 : 0;
    p.zoom = 1.03;
  },
  done(t, p) {
    p.cheer = 1;
    p.smileL = p.smileR = 1;
    p.mo = t < 1.6 ? 0.85 : 0.55;
    p.mc = 1;
    p.mw = 1.12;
    p.blush = 1;
    p.browL = p.browR = 0.7;
    const b = t % 2.6;
    /* A hop: down, up, a smaller one, then the feet on the ground. */
    [p.y, p.squash] = seq<[number, number]>(b, [
      [0.22, [4, 0.07]],
      [0.28, [-9, -0.06]],
      [0.22, [2, 0]],
      [0.2, [-4, 0]],
      [1.68, [0, 0]],
    ]);
    p.roll = Math.sin(t * 2.4) * 0.05;
    p.pitch = -0.08;
  },
  sorry(t, p) {
    const c = t % 5;
    p.pitch = c < 3 ? 0.3 : 0.16;
    p.gy = c < 3 ? 0.6 : -0.05;
    p.gx = c < 1.4 ? -0.4 : 0;
    p.browL = p.browR = 0.25;
    p.tilt = 1;
    p.mc = -0.62;
    p.mw = 0.72;
    p.y = 4;
    p.roll = -0.05;
    p.lidL = p.lidR = 0.84;
    p.blush = 0.8;
    p.pupil = 1.18;
    if (c > 3.4 && c < 4.3) p.yaw = Math.sin((c - 3.4) * 14) * 0.12;
  },
  asleep(t, p) {
    const b = Math.sin(t * 1.35);
    p.lidL = p.lidR = 0;
    p.pitch = 0.3 + b * 0.06;
    p.roll = 0.13 + b * 0.02;
    p.y = 4 + b * 2.4;
    p.mr = 0.8;
    p.mw = 0.42;
    p.mo = 0.12 + Math.max(0, b) * 0.16;
    p.mc = 0.05;
    p.browL = p.browR = 0.12;
    p.zz = 1;
    p.squash = b * 0.012;
    p.blush = 0.8;
  },
  talking(t, p) {
    const v = Math.sin(t * 11.3) * 0.5 + Math.sin(t * 7.1 + 1) * 0.35 + Math.sin(t * 17.7) * 0.25,
      quiet = t % 3.1 > 2.6;
    p.mo = quiet ? 0.04 : clamp(0.26 + v * 0.34, 0.03, 0.7);
    p.mr = clamp(0.25 + Math.sin(t * 5.3) * 0.4, 0, 0.8);
    p.mw = 0.82 + Math.sin(t * 6.1) * 0.12;
    p.mc = 0.55;
    p.yaw = Math.sin(t * 0.9) * 0.13;
    p.pitch = Math.sin(t * 2.3) * 0.06;
    p.roll = Math.sin(t * 0.7) * 0.035;
    p.gx = Math.sin(t * 0.9) * 0.22;
    p.browL = p.browR = 0.3 + Math.max(0, Math.sin(t * 1.9)) * 0.4;
  },
  hello(t, p) {
    p.hand = 2;
    p.handA = Math.sin(t * 9) * (t < 2.2 ? 1 : 0.35);
    p.mo = 0.7;
    p.mc = 1;
    p.mw = 1.08;
    p.browL = p.browR = 0.75;
    p.roll = 0.07;
    p.yaw = -0.08;
    p.wide = 0.12;
    p.blush = 0.8;
    if (t < 0.3) p.y = -7;
    if (t % 3 > 2.2) {
      p.smileL = p.smileR = 1;
    }
  },
  mail(t, p) {
    p.prop = 1;
    p.kind = 'mail';
    const f = t % 4.6,
      l = seq(t, [
        [0.5, -0.4],
        [0.4, 0],
        [0.4, 0.4],
        [0.3, 0],
      ]);
    p.pitch = 0.22;
    p.gy = 0.75;
    p.gx = f > 1 && f < 3.8 ? l : 0;
    p.yaw = l * 0.1;
    p.browL = p.browR = f > 0.8 && f < 1.4 ? 0.8 : 0.15;
    p.mw = 0.75;
    p.mc = 0.4;
  },
  calendar(t, p) {
    p.prop = 1;
    p.kind = 'calendar';
    const s = seq(t, [
      [0.8, [-0.4, 0.7]],
      [0.7, [0.1, 0.8]],
      [0.8, [0.4, 0.7]],
      [0.9, [0, -0.1]],
    ]);
    p.gx = s[0];
    p.gy = s[1];
    p.yaw = s[0] * 0.16;
    p.pitch = s[1] * 0.26;
    p.browL = 0.2;
    p.browR = 0.5;
    p.mw = 0.7;
    p.mc = 0.3;
    p.mx = s[1] < 0 ? 0.2 : 0;
  },
  writing(t, p) {
    p.prop = 1;
    p.kind = 'paper';
    const f = (t * 0.8) % 1;
    p.gx = -0.4 + f * 0.8;
    p.gy = 0.85;
    p.pitch = 0.3;
    p.yaw = -0.08 + f * 0.16;
    p.roll = -0.05;
    p.tilt = -0.25;
    p.mw = 0.5;
    p.mc = 0.35;
    p.mx = 0.5;
    if (t % 5 > 4.2) {
      p.gx = 0.5;
      p.gy = -0.7;
      p.pitch = -0.1;
      p.browR = 0.8;
    }
  },
  sending(t, p) {
    const f = t % 3;
    p.prop = 1;
    p.kind = 'plane';
    p.gx = f < 0.5 ? 0.2 : clamp((f - 0.5) * 1.6, 0, 0.9);
    p.gy = f < 0.5 ? 0.6 : clamp(0.4 - (f - 0.5) * 1.3, -0.9, 0.6);
    p.yaw = p.gx * 0.42;
    p.pitch = p.gy * 0.34;
    p.mc = 0.8;
    p.mw = 0.95;
    p.mo = f > 0.5 && f < 1.4 ? 0.3 : 0;
    p.browL = p.browR = 0.5;
    if (f > 1.9) {
      p.smileL = p.smileR = 1;
      p.gx = p.gy = 0;
      p.yaw = p.pitch = 0;
    }
  },
  messages(t, p) {
    p.prop = 1;
    p.kind = 'phone';
    p.gx = 0.45;
    p.gy = 0.7;
    p.yaw = 0.16;
    p.pitch = 0.2;
    p.roll = 0.05;
    p.mc = 0.7;
    p.mw = 0.85;
    p.browL = p.browR = 0.25;
    if (t % 3.4 > 2.5) {
      p.smileL = p.smileR = 0.7;
      p.mc = 1;
      p.y = -1.5;
    }
  },
  documents(t, p) {
    p.prop = 1;
    p.kind = 'docs';
    const f = (t * 0.9) % 1;
    p.gx = -0.35 + f * 0.7;
    p.gy = 0.8;
    p.pitch = 0.26;
    p.yaw = 0.06 - f * 0.12;
    p.browL = 0.1;
    p.browR = 0.3;
    p.mw = 0.7;
    p.mc = 0.15;
  },
  numbers(t, p) {
    p.prop = 1;
    p.kind = 'chart';
    const f = t % 4;
    p.gx = 0.3;
    p.gy = 0.7;
    p.pitch = 0.2;
    p.yaw = 0.08;
    p.browL = 0.1;
    p.browR = 0.7;
    p.mw = 0.7;
    p.mc = 0.3;
    if (f > 2.7) {
      p.gx = 0;
      p.gy = -0.05;
      p.pitch = -0.04;
      p.mc = 0.95;
      p.browL = p.browR = 0.7;
    }
  },
  drawing(t, p) {
    p.prop = 1;
    p.kind = 'easel';
    p.gx = Math.sin(t * 2.2) * 0.5;
    p.gy = 0.65 + Math.cos(t * 2.2) * 0.15;
    p.yaw = Math.sin(t * 2.2) * 0.1;
    p.pitch = 0.18;
    p.roll = Math.sin(t * 1.1) * 0.07;
    p.browL = 0.5;
    p.browR = 0.2;
    p.mx = -0.45;
    p.mw = 0.6;
    p.mc = 0.7;
    if (t % 5 > 4.1) {
      p.gx = p.gy = 0;
      p.smileL = p.smileR = 0.8;
      p.mc = 1;
    }
  },
  coding(t, p) {
    p.laptop = 1;
    p.prop = 1;
    p.kind = 'code';
    p.glow = 1;
    p.gx = Math.sin(t * 3) * 0.4;
    p.gy = 0.8;
    p.pitch = 0.24;
    p.tilt = -0.4;
    p.browL = p.browR = -0.15;
    p.mw = 0.7;
    p.mc = 0.25;
    p.y = Math.abs(Math.sin(t * 9)) * 1;
  },
  remembering(t, p) {
    p.prop = 1;
    p.kind = 'bulb';
    const on = t % 4.4 > 1.5;
    p.gx = on ? 0.05 : -0.5;
    p.gy = on ? -0.5 : -0.75;
    p.pitch = -0.16;
    p.yaw = on ? 0 : -0.16;
    p.browL = p.browR = on ? 1 : 0.3;
    p.mo = on ? 0.45 : 0;
    p.mc = on ? 1 : 0.1;
    p.mw = on ? 1 : 0.6;
    p.wide = on ? 0.4 : 0;
    p.roll = on ? 0.04 : -0.07;
    if (t % 4.4 > 1.5 && t % 4.4 < 1.7) p.y = -7;
  },
  travelling(t, p) {
    p.prop = 1;
    p.kind = 'globe';
    p.gy = 0.7;
    p.gx = Math.sin(t * 1.3) * 0.35;
    p.pitch = 0.2;
    p.yaw = Math.sin(t * 1.3) * 0.1;
    p.mc = 0.75;
    p.browL = p.browR = 0.4;
    p.mw = 0.85;
  },
  asking(t, p) {
    p.prop = 1;
    p.kind = 'buddy';
    const me = t % 4 < 2;
    p.gx = 0.85;
    p.gy = 0.2;
    p.yaw = 0.34;
    p.roll = 0.05;
    p.pitch = 0.06;
    p.browL = p.browR = 0.45;
    p.mc = 0.7;
    if (me) {
      p.mo = 0.2 + Math.max(0, Math.sin(t * 12)) * 0.3;
      p.mw = 0.85;
    } else {
      p.pitch = 0.06 + Math.max(0, Math.sin(t * 7)) * 0.16;
    }
  },
  secret(t, p) {
    p.prop = 1;
    p.kind = 'lock';
    const c = t % 4;
    p.gy = c < 2 ? 0.75 : -0.02;
    p.pitch = c < 2 ? 0.22 : 0;
    p.browL = 0.6;
    p.browR = 0.6;
    p.tilt = 0.2;
    p.mw = 0.75;
    p.mc = 0.55;
    if (c > 2.4 && c < 3.2) {
      p.lidR = 0;
      p.smileR = 1;
    }
  },
  reminder(t, p) {
    p.prop = 1;
    p.kind = 'clock';
    const c = t % 2.4;
    p.wide = c < 1 ? 0.6 : 0.1;
    p.browL = p.browR = c < 1 ? 1 : 0.5;
    p.mo = c < 1 ? 0.5 : 0.15;
    p.mc = 0.7;
    p.mw = 0.85;
    p.x = c < 1 ? Math.sin(t * 34) * 0.7 : 0;
    p.gy = c < 1 ? 0.5 : 0;
  },
  morning(t, p) {
    p.prop = 1;
    p.kind = 'mug';
    const c = t % 4.4,
      sip = c > 1.3 && c < 2.6;
    p.pitch = sip ? -0.14 : 0.06;
    p.gy = sip ? 0.5 : 0.1;
    p.lidL = p.lidR = sip ? 0.12 : 0.86;
    p.mc = 0.75;
    p.mr = sip ? 0.8 : 0;
    p.mw = sip ? 0.5 : 0.9;
    if (c > 2.7) {
      p.smileL = p.smileR = 0.9;
      p.mc = 1;
      p.roll = 0.06;
    }
  },
  night(t, p) {
    p.prop = 1;
    p.kind = 'moon';
    const c = t % 5,
      y = c > 1.4 && c < 3.2;
    p.lidL = p.lidR = y ? 0 : 0.62;
    p.mo = y ? 0.95 : 0;
    p.mr = y ? 1 : 0;
    p.mw = y ? 0.8 : 0.85;
    p.pitch = y ? -0.22 : 0.08;
    p.roll = y ? 0.1 : 0.03;
    p.browL = p.browR = y ? 0.9 : -0.05;
    p.mc = 0.55;
  },
  music(t, p) {
    p.prop = 1;
    p.kind = 'notes';
    const b = Math.sin(t * 5.2);
    p.roll = b * 0.13;
    p.y = Math.abs(b) * -3 + 1;
    p.lidL = p.lidR = 0.05;
    p.smileL = p.smileR = 0.5;
    p.mc = 0.9;
    p.browL = p.browR = 0.4;
    p.x = b * 1.6;
    p.mw = 0.9;
  },
  doubt(t, p) {
    const s = t % 3.6 < 1.8 ? 1 : -1;
    p.lidL = 0.6;
    p.lidR = 1;
    p.browL = -0.5;
    p.browR = 1.15;
    p.gx = s * 0.5;
    p.yaw = s * 0.1;
    p.roll = -0.08;
    p.mw = 0.6;
    p.mc = -0.15;
    p.mx = 0.7;
  },
  shy(t, p) {
    p.pitch = 0.24;
    p.roll = 0.13;
    p.yaw = -0.2;
    p.gx = t % 3 < 1.6 ? 0.7 : 0;
    p.gy = t % 3 < 1.6 ? 0.45 : -0.25;
    p.blush = 1.3;
    p.mc = 0.9;
    p.mw = 0.68;
    p.mx = 0.2;
    p.browL = p.browR = 0.5;
    p.tilt = 0.4;
    p.lidL = p.lidR = 0.82;
  },
  kiss(t, p) {
    const c = t % 2.8;
    const k = c > 0.3 && c < 1;
    p.mr = k ? 1 : 0;
    p.mo = k ? 0.14 : 0;
    p.mw = k ? 0.5 : 1;
    p.mc = k ? 0.3 : 1;
    p.lidR = k ? 0 : 0.9;
    p.smileR = k ? 1 : 0;
    p.lidL = k ? 0.8 : 0.9;
    p.roll = 0.09;
    p.yaw = k ? -0.05 : 0.08;
    p.zoom = k ? 1.06 : 1;
    p.blush = 0.9;
    p.browL = p.browR = 0.5;
  },
  dance(t, p) {
    const b = Math.sin(t * 7);
    p.x = b * 6;
    p.roll = -b * 0.16;
    p.y = -Math.abs(Math.cos(t * 7)) * 5;
    p.smileL = p.smileR = 1;
    p.mo = 0.55;
    p.mc = 1;
    p.mw = 1.05;
    p.blush = 0.9;
    p.browL = p.browR = 0.6;
    p.squash = Math.cos(t * 14) * 0.025;
  },
  laugh(t, p) {
    p.smileL = p.smileR = 1;
    p.mo = 0.9 + Math.sin(t * 15) * 0.1;
    p.mc = 1;
    p.mw = 1.16;
    p.y = Math.sin(t * 15) * 1.7;
    p.pitch = -0.2;
    p.roll = Math.sin(t * 2) * 0.09;
    p.blush = 1;
    p.browL = p.browR = 0.6;
  },
  wink(t, p) {
    const c = t % 2.4,
      w = c > 0.35 && c < 1.35;
    p.lidR = w ? 0 : 1;
    p.smileR = w ? 1 : 0;
    p.browL = 0.7;
    p.browR = w ? -0.1 : 0.3;
    p.mc = 0.95;
    p.mx = 0.22;
    p.mw = 1;
    p.roll = w ? 0.1 : 0;
    p.yaw = w ? 0.08 : 0;
    p.blush = 0.8;
  },
  wow(t, p) {
    p.wide = 1;
    p.pupil = 0.82;
    p.browL = p.browR = 1.25;
    p.mo = 0.75;
    p.mr = 1;
    p.mw = 0.55;
    p.mc = 0;
    p.y = t < 0.25 ? -9 : 0;
    p.squash = t < 0.25 ? -0.06 : 0;
    p.pitch = -0.08;
  },
  love(t, p) {
    p.smileL = p.smileR = 1;
    p.mc = 1;
    p.mw = 1;
    p.blush = 1;
    p.roll = Math.sin(t * 1.7) * 0.1;
    p.y = Math.sin(t * 3.4) * 1.5;
    p.browL = p.browR = 0.5;
    p.cheer = 0;
  },
};
