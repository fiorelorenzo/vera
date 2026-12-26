/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The drawing helpers, and the drawing style as a layer over every shape: `ink` outlines, `line` and `duo` repaint each colour,
 * `flat` leaves them. The style being painted is module state (`Y`), set by each face before it draws.
 */
import { TAU, clamp, lerp } from './math';
import type { Ctx, Paint } from './types';

/** Parsed paths, kept by their text. Cleared when full: a moving face writes new texts for some of its parts. */
const PATHS_MAX = 1500;
const paths = new Map<string, Path2D>();
export const path = (d: string): Path2D => {
  let found = paths.get(d);
  if (!found) {
    if (paths.size >= PATHS_MAX) {
      paths.clear();
    }
    found = new Path2D(d);
    paths.set(d, found);
  }
  return found;
};

export const LINE = '#231c2b';

/** `raw` counts the parts being drawn without the style's outline and repaint; `w` is the outline's width. */
export const Y: Paint = {
  name: 'flat',
  raw: 0,
  accent: '#12856f',
  id: '',
  keep: [],
  skin: null,
  w: 3.4,
};

const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const hex = (a: number[]) =>
  '#' +
  a
    .map((v) =>
      Math.round(clamp(v, 0, 255))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');
export const mix = (a: string, b: string, t: number) => {
  const x = rgb(a);
  const y = rgb(b);
  return hex(x.map((v, i) => lerp(v, y[i], t)));
};
const lum = (h: string) => {
  const [r, g, b] = rgb(h);
  return (r * 0.3 + g * 0.59 + b * 0.11) / 255;
};

/** Repaints of `duo` and `line`, by style, character and colour. A page draws a few dozen characters at most. */
const TONES_MAX = 2000;
const tones = new Map<string, string>();

export function tone(s: string): string {
  if ((Y.name !== 'duo' && Y.name !== 'line') || s[0] !== '#') {
    return s;
  }
  const full = s.length === 4 ? '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3] : s;
  const key = Y.name + Y.accent + Y.id + full;
  let v = tones.get(key);
  if (v) {
    return v;
  }
  const l = lum(full);
  if (Y.name === 'duo') {
    const d = mix(Y.accent, '#140d22', 0.66);
    const w = '#fff7ea';
    v =
      l < 0.42
        ? mix(d, Y.accent, clamp(l / 0.42, 0, 1) ** 1.3)
        : mix(Y.accent, w, clamp((l - 0.42) / 0.4, 0, 1));
  } else if (Y.keep.includes(full)) {
    v = full;
  } else if (Y.skin?.includes(full)) {
    v = full === Y.skin[0] ? '#fffdf8' : '#e9e2d6';
  } else if (l < 0.36) {
    v = LINE;
  } else {
    v = l < 0.5 ? '#d9d4cc' : '#fffdf8';
  }
  if (tones.size >= TONES_MAX) {
    tones.clear();
  }
  tones.set(key, v);
  return v;
}

export const inked = () => !Y.raw && (Y.name === 'ink' || Y.name === 'line');

export const fill = (c: Ctx, d: string | Path2D, s: string) => {
  const p = typeof d === 'string' ? path(d) : d;
  if (inked()) {
    c.strokeStyle = LINE;
    c.lineWidth = Y.w;
    c.lineJoin = 'round';
    c.stroke(p);
  }
  c.fillStyle = tone(s);
  c.fill(p);
};

export const line = (c: Ctx, d: string | Path2D, s: string, w: number) => {
  const p = typeof d === 'string' ? path(d) : d;
  c.lineCap = c.lineJoin = 'round';
  if (inked() && w >= 5.2) {
    c.strokeStyle = LINE;
    c.lineWidth = w + Y.w;
    c.stroke(p);
  }
  if (Y.name === 'line' && w < 5.2) {
    if (tone(s) === '#fffdf8') {
      c.strokeStyle = '#d9d4cc';
    } else {
      c.strokeStyle = Y.keep.includes(s) && s !== Y.skin?.[1] ? s : LINE;
    }
  } else {
    c.strokeStyle = tone(s);
  }
  c.lineWidth = w;
  c.stroke(p);
};

export const oval = (c: Ctx, x: number, y: number, rx: number, ry: number, s: string, r = 0) => {
  c.beginPath();
  c.ellipse(x, y, Math.max(0.01, rx), Math.max(0.01, ry), r, 0, TAU);
  if (inked() && rx > 3.2) {
    c.strokeStyle = LINE;
    c.lineWidth = Y.w;
    c.stroke();
  }
  c.fillStyle = tone(s);
  c.fill();
};

export const rr = (c: Ctx, x: number, y: number, w: number, h: number, r: number, s: string) => {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  if (inked() && w > 5 && h > 5) {
    c.strokeStyle = LINE;
    c.lineWidth = Y.w;
    c.lineJoin = 'round';
    c.stroke();
  }
  c.fillStyle = tone(s);
  c.fill();
};

export const raw = (fn: () => void) => {
  Y.raw++;
  fn();
  Y.raw--;
};

type Circle = [number, number, number];

/** Many circles that read as one shape: the outline goes behind all of them. */
export const puff = (c: Ctx, list: Circle[], s: string) => {
  if (inked()) {
    for (const [x, y, q] of list) {
      c.beginPath();
      c.arc(x, y, q + Y.w / 2, 0, TAU);
      c.fillStyle = LINE;
      c.fill();
    }
  }
  raw(() => {
    for (const [x, y, q] of list) {
      oval(c, x, y, q, q, s);
    }
  });
};

export const arcs = (c: Ctx, list: Circle[], s: string, w: number) => {
  for (const [x, y, q] of list) {
    c.beginPath();
    c.arc(x, y, q, 3.5, 5.3);
    c.strokeStyle = tone(s);
    c.lineWidth = w;
    c.lineCap = 'round';
    c.stroke();
  }
};

/** A layer at depth `z` of the head: near ones move more when the head turns. `sway` is `[angle, pivot height]`. */
export function layer(
  c: Ctx,
  o: { sy: number; sp: number; cy: number; cp: number },
  z: number,
  fn: () => void,
  sway?: [number, number],
) {
  c.save();
  c.translate(z * o.sy, z * o.sp);
  c.scale(o.cy, o.cp);
  if (sway) {
    c.translate(0, sway[1]);
    c.rotate(sway[0]);
    c.translate(0, -sway[1]);
  }
  fn();
  c.restore();
}
