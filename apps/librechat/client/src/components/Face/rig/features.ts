/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The parts every character shares: eyes and brows, mouth, cheeks, glasses, accessories and clothes.
 */
import { LINE, Y, fill, layer, line, oval, path, raw, rr, tone } from './draw';
import { HEADS } from './hair';
import { TAU, clamp, lerp } from './math';
import type { Accessory, Character, Ctx, HeadView, Pose } from './types';

const INK = '#2a2130';
const inked2 = () => Y.name === 'ink' || Y.name === 'line';
/* ---------- the parts every character shares ---------- */
export function eyes(c: Ctx, k: Character, p: Pose, o: HeadView, small: boolean) {
  const e = k.eyes,
    z = e.z ?? 30,
    w = (e.w ?? 9.6) * (small ? 1.14 : 1),
    hh = (e.h ?? 10.6) * (small ? 1.12 : 1);
  for (const s of [-1, 1]) {
    const lid = s < 0 ? p.lidL : p.lidR,
      sm = clamp(s < 0 ? p.smileL : p.smileR, 0, 1),
      x = s * e.x,
      turn = clamp(1 - Math.max(0, -s * o.sy) * 0.42 + Math.max(0, s * o.sy) * -0.1, 0.5, 1.05);
    layer(c, o, z, () => {
      c.translate(x, e.y);
      c.scale(turn, 1);
      if (e.tilt) c.rotate(-s * e.tilt);
      if (k.shadow && !small && lid > 0.4 && sm < 0.5) {
        c.save();
        c.globalAlpha *= 0.75;
        raw(() => oval(c, s * 1, -hh * 0.62, w * 1.04, hh * 0.72, k.shadow!));
        c.restore();
      }
      const wide = 1 + p.wide * 0.22,
        open = clamp(lid * (e.lid ?? 1), 0, 1.2);
      const up = lerp(lerp(-0.42, 1, open), 0.92, sm) * wide,
        lo = lerp(lerp(0.42, 0.9, open), -0.86, sm) * wide;
      const top = -hh * up * 1.34,
        bot = hh * lo * 1.34,
        area = new Path2D(
          `M${-w} 0 C${-w * 0.62} ${top} ${w * 0.62} ${top} ${w} 0 C${w * 0.62} ${bot} ${-w * 0.62} ${bot} ${-w} 0Z`,
        );
      const gap = (up + lo) * hh;
      if (gap > 1.4) {
        Y.raw++;
        if (inked2()) line(c, area, k.eye.lash ?? LINE, 2.2);
        c.save();
        c.clip(area);
        if (e.dot) {
          oval(c, p.gx * 1.6, p.gy * 1.6, w * 0.98, hh * 1.02 * wide, k.eye.ink ?? INK);
        } else {
          c.fillStyle = small ? tone(k.eye.ink ?? INK) : '#fffdfb';
          c.fillRect(-20, -24, 40, 48);
          if (!small) {
            const ix = p.gx * w * 0.36,
              iy = p.gy * hh * 0.3 + 0.4,
              r = hh * 0.76 * (0.9 + (p.pupil - 1) * 0.55);
            oval(c, ix, iy, r * 0.96, r * 1.04, k.eye.iris!);
            oval(c, ix, iy + r * 0.1, r * 0.66, r * 0.74, k.eye.ink ?? INK);
            c.globalAlpha = 0.4;
            oval(c, ix, iy + r * 0.72, r * 0.5, r * 0.26, k.eye.light ?? '#fff');
            c.globalAlpha = 1;
          }
        }
        const hx = p.gx * w * 0.3,
          hy = p.gy * hh * 0.26;
        oval(c, hx - w * 0.24, hy - hh * 0.32, hh * 0.22, hh * 0.24, '#fff');
        if (!small)
          oval(c, hx + w * 0.26, hy + hh * 0.22, hh * 0.1, hh * 0.1, 'rgba(255,255,255,.85)');
        c.restore();
        Y.raw--;
      }
      const lash = new Path2D(`M${-w} 0 C${-w * 0.62} ${top} ${w * 0.62} ${top} ${w} 0`);
      const ink = k.eye.lash ?? k.eye.ink ?? INK;
      const shut = gap < 3 ? 3.4 : 2.9;
      if (!e.dot || gap < 3) line(c, lash, ink, small ? 3.8 : shut);
      if (k.lashes && !small && sm < 0.6) {
        const q = gap < 3 ? 0.6 : 1;
        line(
          c,
          `M${s * (w - 0.4)} ${-0.4 * q} q${s * 2.4} ${-0.6 * q} ${s * 3.8} ${(-3 * q).toFixed(2)}`,
          ink,
          2.4,
        );
      }
      if (k.wing && !small && sm < 0.5) {
        line(
          c,
          `M${s * (w - 2)} ${gap < 3 ? 0 : -1.4} Q${s * (w + 3)} -2 ${s * (w + 6.4)} -7`,
          ink,
          3.2,
        );
        line(c, `M${s * (w - 2)} -2 L${s * (w + 3)} -4`, ink, 3.6);
      }
    });
    /* brows */
    if (k.brow)
      layer(c, o, z + 3, () => {
        const b = s < 0 ? p.browL : p.browR,
          inner = -p.tilt * 5.2,
          y = e.y - (e.brow ?? 17.5) - b * 5.4,
          bx = x + s * 0.6;
        line(
          c,
          new Path2D(
            `M${bx - s * 8.4 * turn} ${y + 1 + inner * 0.8} Q${bx} ${y - 3.4 + inner * 0.15} ${bx + s * 9.4 * turn} ${y + 2 - inner * 0.35}`,
          ),
          k.brow!,
          small ? 4 : (k.browW ?? 3.3),
        );
      });
  }
}
export function mouth(c: Ctx, k: Character, p: Pose, o: HeadView, small: boolean) {
  const m = k.mouth;
  layer(c, o, m.z ?? 33, () => {
    const w = (m.w ?? 11.5) * lerp(p.mw, p.mw * 0.72, clamp(p.mr, 0, 1)),
      cu = p.mc,
      op = clamp(p.mo, 0, 1.1),
      r = clamp(p.mr, 0, 1),
      mx = p.mx * 7;
    c.translate(m.x + mx * 0.5, m.y);
    c.rotate(p.mx * -0.13);
    const cy = -cu * 3.6 * (1 - 0.35 * Math.min(1, op)),
      uy = lerp(cu * 6.4 * (1 - 0.72 * Math.min(1, op * 1.6)), -op * 9, r * Math.min(1, op * 3)),
      ly = uy + op * lerp(16, 16, r) * (m.open ?? 1) + (op > 0.04 ? 1 : 0),
      kx = w * lerp(0.62, 1.05, r);
    const bx = w * lerp(1.02, 1.12, r),
      ty = cy + Math.max(0, ly - cy) * 0.55;
    const shape = new Path2D(
      `M${-w} ${cy} C${-kx * 0.7} ${uy} ${kx * 0.7} ${uy} ${w} ${cy} C${bx} ${ty} ${w * 0.62} ${ly} 0 ${ly} C${-w * 0.62} ${ly} ${-bx} ${ty} ${-w} ${cy}Z`,
    );
    if (op > 0.05) {
      c.save();
      c.clip(shape);
      Y.raw++;
      c.fillStyle = tone(m.inside ?? '#6d2032');
      c.fillRect(-30, -20, 60, 60);
      if (r < 0.5) {
        c.globalAlpha = clamp(op * 3, 0, 1);
        rr(c, -w * 0.86, cy + uy * 0.2 - 4, w * 1.72, 4 + op * 5.4 + 2, 3, '#fff');
        c.globalAlpha = 1;
      }
      oval(c, 0, ly * 0.98, w * 0.58, 5 + op * 2.4, m.tongue ?? '#e8707c');
      Y.raw--;
      c.restore();
    }
    const lip = new Path2D(`M${-w} ${cy} C${-kx * 0.7} ${uy} ${kx * 0.7} ${uy} ${w} ${cy}`);
    if (m.full) {
      if (op > 0.05) line(c, shape, m.lip, small ? 4 : 4.6);
      else {
        const mid = (cy + 3 * uy * 0.7 + 0) / 4 + uy * 0.22,
          v = m.full;
        raw(() => {
          fill(
            c,
            new Path2D(
              `M${-w - 1} ${cy} C${-w * 0.6} ${mid - 3.6 * v} ${-w * 0.3} ${mid - 5.6 * v} 0 ${mid - 3 * v} C${w * 0.3} ${mid - 5.6 * v} ${w * 0.6} ${mid - 3.6 * v} ${w + 1} ${cy} C${w * 0.55} ${mid + 7.2 * v} ${-w * 0.55} ${mid + 7.2 * v} ${-w - 1} ${cy}Z`,
            ),
            m.lip,
          );
          line(
            c,
            new Path2D(
              `M${-w + 0.5} ${cy + 0.2} C${-w * 0.4} ${mid + 0.8} ${w * 0.4} ${mid + 0.8} ${w - 0.5} ${cy + 0.2}`,
            ),
            m.lipDark!,
            1.7,
          );
          if (!small) line(c, `M-3 ${(mid + 3.4 * v).toFixed(1)} h6`, m.lipLight!, 1.6);
        });
      }
    } else if (op > 0.05) line(c, shape, m.lip, small ? 3 : 2.2);
    else line(c, lip, m.lip, small ? 3.6 : 2.9);
  });
}
export function cheeks(c: Ctx, k: Character, p: Pose, o: HeadView) {
  if (!k.blush) return;
  c.save();
  if (k.body === 'human') {
    const m = c.getTransform();
    c.translate(0, 0);
    c.scale(o.cy, o.cp);
    c.clip(path(HEADS[k.head || 'oval']));
    c.setTransform(m);
  }
  if (Y.name === 'line') {
    c.restore();
    return;
  }
  Y.raw++;
  for (const s of [-1, 1])
    layer(c, o, 26, () => {
      c.globalAlpha *= clamp(p.blush, 0, 1) * (k.blushA ?? 0.5);
      oval(c, s * (k.eyes.x + 6.4), k.eyes.y + 16, 8, 5, k.blush!);
    });
  Y.raw--;
  c.restore();
}
export function glasses(c: Ctx, k: Character, o: HeadView) {
  const g = k.glasses,
    e = k.eyes;
  if (!g) return;
  layer(c, o, (e.z ?? 30) + 7, () => {
    c.strokeStyle = g.color;
    c.lineWidth = g.w ?? 2.6;
    for (const s of [-1, 1]) {
      c.beginPath();
      if (g.square) c.roundRect(s * e.x - 13.5, e.y - 11.5, 27, 23, 7);
      else c.arc(s * e.x, e.y, 14.4, 0, TAU);
      c.fillStyle = 'rgba(255,255,255,.13)';
      c.fill();
      c.stroke();
    }
    const i = e.x - (g.square ? 13.5 : 14.4);
    line(c, `M${-i} ${e.y - 1} Q0 ${e.y - 5} ${i} ${e.y - 1}`, g.color, g.w ?? 2.6);
    c.save();
    c.globalAlpha = 0.55;
    line(c, `M${-e.x - 7} ${e.y - 6} l5 -4 M${e.x - 7} ${e.y - 6} l5 -4`, '#fff', 2);
    c.restore();
  });
  const j = e.x + (g.square ? 13.5 : 14);
  for (const s of [-1, 1])
    layer(c, o, 16, () =>
      line(c, `M${s * (j + 1)} ${e.y - 3} L${s * 40} ${e.y - 5}`, g.color, 2.4),
    );
}
export function accessory(c: Ctx, a: Accessory | null | undefined, o: HeadView) {
  if (!a) return;
  if (a.type === 'clip')
    layer(
      c,
      o,
      25,
      () => {
        c.translate(a.x ?? -31, a.y ?? -31);
        c.rotate(-0.32);
        line(c, 'M-6 0 L-1.4 5 L8.4 -6', 'rgba(20,10,20,.22)', 5.6);
        line(c, 'M-6 -1 L-1.4 4 L8.4 -7', a.color!, 4.4);
      },
      [o.hair * 0.025, -30],
    );
  if (a.type === 'phones') {
    layer(c, o, 2, () => line(c, 'M-45 0 C-52 -78 52 -78 45 0', a.color!, 6.5));
    for (const s of [-1, 1])
      layer(c, o, 6, () => {
        rr(c, s * 45 - 8, -11, 16, 28, 8, a.color!);
        rr(c, s * 48 - 4, -7, 8, 20, 4, a.dark!);
      });
  }
  if (a.type === 'beret')
    layer(
      c,
      o,
      10,
      () => {
        fill(
          c,
          'M-40 -34 C-52 -52 -30 -74 6 -72 C42 -70 58 -50 40 -38 C22 -46 -18 -46 -40 -34Z',
          a.color!,
        );
        line(c, 'M4 -72 q-2 -7 3 -10', a.dark!, 4.4);
        line(c, 'M-37 -36 C-16 -47 20 -47 38 -40', a.dark!, 4);
      },
      [o.hair * 0.06, -30],
    );
  if (a.type === 'band')
    layer(c, o, 21, () => line(c, 'M-41 -20 C-32 -45 32 -45 41 -20', a.color!, 7));
  if (a.type === 'bow')
    layer(
      c,
      o,
      24,
      () => {
        c.translate(24, -50);
        c.rotate(0.3);
        fill(c, 'M0 0 L-17 -10 L-17 10Z M0 0 L17 -10 L17 10Z', a.color!);
        oval(c, 0, 0, 5, 5, a.dark!);
      },
      [o.hair * 0.06, -40],
    );
  if (a.type === 'crown')
    layer(
      c,
      o,
      14,
      () => {
        c.translate(0, -58);
        c.rotate(-0.06);
        fill(c, 'M-26 10 L-30 -14 L-14 -3 L0 -20 L14 -3 L30 -14 L26 10Z', '#f7c234');
        raw(() => {
          for (const x of [-15, 0, 15]) oval(c, x, 4, 3, 3, '#e8604c');
        });
      },
      [o.hair * 0.03, -40],
    );
  if (a.type === 'flower')
    layer(
      c,
      o,
      25,
      () => {
        c.translate(-33, -28);
        for (let i = 0; i < 6; i++)
          oval(c, Math.cos((i * TAU) / 6) * 7.4, Math.sin((i * TAU) / 6) * 7.4, 6, 6, a.color!);
        raw(() => oval(c, 0, 0, 4.6, 4.6, '#ffe08a'));
      },
      [o.hair * 0.04, -30],
    );
  if (a.type === 'santa') {
    layer(
      c,
      o,
      14,
      () => {
        fill(
          c,
          'M-39 -34 C-36 -66 -8 -84 26 -76 C46 -70 58 -52 58 -36 C48 -46 40 -46 38 -34Z',
          '#dd3b3b',
        );
        fill(
          c,
          'M-42 -38 C-20 -50 20 -50 42 -38 C46 -34 44 -26 38 -27 C16 -36 -16 -36 -38 -27 C-44 -26 -46 -34 -42 -38Z',
          '#ffffff',
        );
        oval(c, 59, -32, 8, 8, '#ffffff');
      },
      [o.hair * 0.05, -30],
    );
  }
  if (a.type === 'cap')
    layer(
      c,
      o,
      14,
      () => {
        fill(
          c,
          'M-38 -26 C-40 -60 -18 -70 2 -70 C26 -70 40 -56 38 -28 C16 -36 -16 -36 -38 -26Z',
          a.color!,
        );
        fill(c, 'M6 -35 C24 -40 50 -36 60 -25 C46 -23 24 -24 6 -27Z', a.dark!);
        oval(c, 1, -70, 3.6, 2.6, a.dark!);
      },
      [o.hair * 0.03, -30],
    );
}
export function torso(c: Ctx, k: Character, p: Pose) {
  const t = k.torso;
  if (!t) return;
  c.save();
  c.translate(p.shoulder * 3, Math.sin(p._t * 1.6) * 0.8 + (k.ty ?? 0));
  if (k.post) rr(c, -11, 30, 22, 40, 6, k.post);
  if (k.neck) {
    rr(c, -13.5, 26 + Math.min(0, p.y), 27, 48 - Math.min(0, p.y), 10, k.skin!.shade);
  }
  fill(c, 'M-80 140 C-80 80 -54 66 -22 60 C-14 66 14 66 22 60 C54 66 80 80 80 140Z', t.base);
  if (t.cut === 'v') {
    fill(c, 'M-19.5 59 L0 88 L19.5 59 C12 66 -12 66 -19.5 59Z', k.skin ? k.skin!.base : t.dark);
    if (k.neck) fill(c, 'M-13 57 C-6 66 8 66 13 57 L11 70 C4 74 -6 74 -11 70Z', k.skin!.shade);
    line(c, 'M-21 60 L0 90 L21 60', t.dark, 5);
  }
  if (t.cut === 'off') {
    fill(
      c,
      'M-74 140 C-74 82 -48 67 -20 60 C-12 65 12 65 20 60 C48 67 74 82 74 140Z',
      k.skin!.base,
    );
    fill(c, 'M-13 57 C-6 66 8 66 13 57 L11 68 C4 73 -6 73 -11 68Z', k.skin!.shade);
    line(c, 'M-30 72 Q-16 75 -8 80 M30 72 Q16 75 8 80', k.skin!.shade, 1.9);
    fill(
      c,
      'M-80 140 L-76 88 C-58 76 -42 79 -24 83 C-14 79 -6 81 0 88 C6 81 14 79 24 83 C42 79 58 76 76 88 L80 140Z',
      t.base,
    );
    line(
      c,
      'M-75 88 C-58 77 -42 80 -24 84 C-14 80 -6 82 0 89 C6 82 14 80 24 84 C42 80 58 77 75 88',
      t.dark,
      2.8,
    );
  }
  if (t.cut === 'cami') {
    fill(
      c,
      'M-74 140 C-74 82 -48 67 -20 60 C-12 65 12 65 20 60 C48 67 74 82 74 140Z',
      k.skin!.base,
    );
    fill(c, 'M-13 57 C-6 66 8 66 13 57 L11 68 C4 73 -6 73 -11 68Z', k.skin!.shade);
    line(c, 'M-27 62 L-25 92 M27 62 L25 92', t.dark, 3);
    fill(
      c,
      'M-52 140 L-46 92 C-36 82 -28 80 -24 82 L0 96 L24 82 C28 80 36 82 46 92 L52 140Z',
      t.base,
    );
  }
  if (t.cut === 'deep') {
    fill(c, 'M-22 59 L0 104 L22 59 C12 66 -12 66 -22 59Z', k.skin!.base);
    fill(c, 'M-13 57 C-6 66 8 66 13 57 L11 68 C4 73 -6 73 -11 68Z', k.skin!.shade);
    line(c, 'M-24 60 L0 106 L24 60', t.dark, 4.4);
  }
  if (t.cut === 'shirt') {
    fill(c, 'M-15 58 L0 82 L15 58 C10 66 -10 66 -15 58Z', k.skin!.shade);
    fill(c, 'M-17 56 L-31 66 L-14 86 L1 78Z M17 56 L31 66 L14 86 L-1 78Z', t.collar ?? '#ffffff');
    line(c, 'M0 82 L0 120', t.dark, 2.2);
  }
  if (t.cut === 'jacket') {
    fill(c, 'M-18 57 L0 98 L18 57 C10 66 -10 66 -18 57Z', t.collar ?? '#ffffff');
    fill(c, 'M-12 57 C-6 65 6 65 12 57 L0 74Z', k.skin!.shade);
    fill(c, 'M-20 57 L-38 72 L-28 80 L-2 108 L-2 98Z M20 57 L38 72 L28 80 L2 108 L2 98Z', t.dark);
    if (t.tie) fill(c, 'M-4 72 L4 72 L3 78 L6 104 L-6 104 L-3 78Z', t.tie);
  }
  if (t.cut === 'turtle') {
    fill(c, 'M-17 48 C-8 56 8 56 17 48 L20 66 C8 73 -8 73 -20 66Z', t.base);
    line(c, 'M-18 57 C-8 64 8 64 18 57', t.dark, 2.4);
  }
  if (t.cut === 'hood') {
    fill(c, 'M-26 54 C-44 62 -34 82 0 88 C34 82 44 62 26 54 C18 66 -18 66 -26 54Z', t.dark);
    line(c, 'M-8 84 L-9 100 M8 84 L9 100', '#ffffff', 2.6);
  }
  if (t.chain) {
    line(c, 'M-15 62 C-11 74 -5 80 0 82 C5 80 11 74 15 62', t.chain, 1.7);
    raw(() => line(c, 'M-2.8 82 L0 87 L2.8 82', t.chain!, 2.2));
  }
  if (t.cut === 'crew') {
    if (k.neck) fill(c, 'M-15 56 C-10 70 10 70 15 56Z', k.skin!.base);
    line(c, 'M-19 61 C-12 74 12 74 19 61', t.dark, 5.4);
  }
  if (t.cut === 'scarf') {
    fill(
      c,
      'M-30 50 C-14 62 14 62 30 50 C38 58 34 70 24 73 C8 79 -14 79 -26 72 C-36 68 -38 58 -30 50Z',
      t.scarf!,
    );
    fill(c, 'M10 70 L28 66 L31 100 L15 102Z', t.scarfDark!);
    line(c, 'M-24 62 C-8 70 12 70 28 60', t.scarfDark!, 2.4);
  }
  if (t.cut === 'bow') {
    fill(c, 'M0 66 L-17 57 L-17 77Z M0 66 L17 57 L17 77Z', t.bow!);
    oval(c, 0, 67, 5, 5, t.bowDark!);
  }
  c.restore();
}
