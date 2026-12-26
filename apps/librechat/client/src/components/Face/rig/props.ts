/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * What a character holds up or has around it: hands, the laptop, the props of each gesture, the magnifying glass and the small
 * things in the air (thought dots, the question bubble, sleep, confetti, hearts).
 */
import { bust } from './bodies';
import { LINE, Y, fill, inked, line, oval, raw, rr, tone } from './draw';
import { TAU, clamp, ease, lerp, rng } from './math';
import type { Character, Ctx, Pose } from './types';

export function hand(c: Ctx, k: Character, p: Pose) {
  const n = p.hand;
  if (n < 0.02 || !k.hand) return;
  const H = k.hand;
  const wave = clamp(n - 1, 0, 1),
    up = clamp(n, 0, 1);
  c.save();
  if (wave > 0.01 || p._handKind === 2) {
    /* a raised open hand */
    c.translate(
      lerp(58, 62, up),
      lerp(130, 48, up * (0.4 + 0.6 * Math.max(wave, p._handKind === 2 ? up : 0))),
    );
    c.rotate(0.16 + p.handA * 0.3);
    rr(c, -10, 16, 20, 40, 8, H.sleeve);
    rr(c, -11, 14, 22, 9, 4, H.cuff);
    for (const [x, a, l] of [
      [-7.6, -0.26, 19],
      [-2.4, -0.08, 22.5],
      [3.2, 0.08, 22],
      [8.2, 0.27, 18],
    ]) {
      c.save();
      c.translate(x, 0);
      c.rotate(a);
      line(c, `M0 4 L0 ${-l}`, H.skin, 7);
      c.restore();
    }
    c.save();
    c.translate(-10, 8);
    c.rotate(-0.95);
    line(c, 'M0 0 L0 -13', H.skin, 7.2);
    c.restore();
    rr(c, -12, -5, 24, 24, 10, H.skin);
    line(c, 'M-5 7 Q1 11 7 5', H.shade, 1.8);
  } else {
    /* fist under the chin, one finger along the cheek */
    c.translate(31, lerp(130, 55, up) + p.pitch * 6);
    c.rotate(-0.22);
    c.scale(1.12, 1.12);
    rr(c, -9, 12, 22, 50, 9, H.sleeve);
    rr(c, -10, 10, 24, 9, 4, H.cuff);
    for (const [w, col] of [
      [10.4, H.shade],
      [7.6, H.skin],
    ] as const)
      line(c, 'M-10 -4 L-10 3 M-3.4 -6.4 L-3.4 3 M3.4 -6.4 L3.4 3 M9.8 -4 L9.8 3', col, w);
    rr(c, -13.8, -3, 27.4, 18, 8, H.skin);
    line(c, 'M-6.7 -5 L-6.7 2 M0 -6 L0 2 M6.6 -5 L6.6 2', H.shade, 1.6);
    line(c, 'M-9 8 C-3 11 3 10.6 7 7.4', H.shade, 1.8);
  }
  c.restore();
}
export function laptop(c: Ctx, p: Pose) {
  const n = p.laptop;
  if (n < 0.02) return;
  c.save();
  c.translate(0, lerp(80, -8, n));
  c.rotate(p._typing * 0.006);
  rr(c, -45, 62, 90, 56, 7, '#cfd5dd');
  rr(c, -45, 62, 90, 52, 7, '#e6eaef');
  line(c, 'M-7 84 L-1.6 91 L9 77', '#9aa4b1', 4.4);
  c.restore();
}
const PROPS: Record<string, (c: Ctx, k: Character, t: number) => void> = {
  mail(c: Ctx, k: Character, t: number) {
    const f = t % 4.6,
      open = ease((f - 0.3) / 0.5) * (1 - ease((f - 4) / 0.5)),
      up = ease((f - 0.7) / 0.6) * (1 - ease((f - 3.6) / 0.5));
    c.rotate(Math.sin(t * 2) * 0.02);
    const flap = () => {
      c.save();
      c.translate(0, -17);
      c.scale(1, lerp(1, -0.95, open));
      fill(c, 'M-30 0 L0 23 L30 0Z', '#f0c987');
      c.restore();
    };
    rr(c, -30, -17, 60, 41, 4, '#e2b56c');
    if (open > 0.5) flap();
    c.save();
    c.beginPath();
    c.rect(-60, -80, 120, 100);
    c.clip();
    c.translate(0, 4 - up * 20);
    rr(c, -24, -14, 48, 40, 3, '#ffffff');
    raw(() => {
      for (let i = 0; i < 4; i++)
        line(
          c,
          `M-17 ${-6 + i * 7} L${[14, 17, 9, 15][i]} ${-6 + i * 7}`,
          i ? '#b9c3cf' : k.accent,
          2.6,
        );
    });
    c.restore();
    fill(c, 'M-30 -14 L0 9 L30 -14 L30 20 Q30 24 26 24 L-26 24 Q-30 24 -30 20Z', '#f5d79f');
    if (open <= 0.5) flap();
  },
  calendar(c: Ctx, k: Character, t: number) {
    const n = Math.floor(t * 1.25) % 12;
    rr(c, -28, -22, 56, 48, 6, '#ffffff');
    raw(() => {
      fill(c, 'M-28 -9 L-28 -16 Q-28 -22 -22 -22 L22 -22 Q28 -22 28 -16 L28 -9Z', '#e8604c');
      for (let i = 0; i < 12; i++)
        rr(
          c,
          -22 + (i % 4) * 11.6,
          -4 + Math.floor(i / 4) * 9.4,
          8.6,
          6.6,
          2,
          i === n ? k.accent : '#dfe4ea',
        );
      line(c, 'M-14 -26 L-14 -18 M14 -26 L14 -18', '#6b7280', 3.4);
    });
    const f = (t * 1.25) % 1;
    raw(() => {
      c.save();
      c.translate(-22 + (n % 4) * 11.6 + 4.3, -4 + Math.floor(n / 4) * 9.4 + 3.3);
      c.globalAlpha *= 1 - f;
      c.beginPath();
      c.arc(0, 0, 5 + f * 7, 0, TAU);
      c.strokeStyle = tone(k.accent);
      c.lineWidth = 2;
      c.stroke();
      c.restore();
    });
  },
  paper(c: Ctx, k: Character, t: number) {
    const f = (t * 0.8) % 1,
      row = Math.floor(t * 0.8) % 4;
    c.rotate(-0.05);
    rr(c, -29, -20, 58, 50, 4, '#ffffff');
    raw(() => {
      for (let i = 0; i <= row; i++) {
        const w = i < row ? [40, 44, 33, 41][i] : f * 44;
        if (w > 1)
          line(
            c,
            `M-21 ${-10 + i * 9} L${(-21 + w).toFixed(1)} ${-10 + i * 9}`,
            i ? '#aeb8c4' : k.accent,
            2.8,
          );
      }
    });
    c.save();
    c.translate(-21 + f * 44, -10 + row * 9 + Math.sin(t * 22) * 1.3);
    c.rotate(0.62);
    fill(c, 'M0 0 L-4 -8 L-4 -34 L4 -34 L4 -8Z', '#f4b942');
    raw(() => {
      fill(c, 'M0 0 L-4 -8 L4 -8Z', '#f7dfc0');
      fill(c, 'M0 0 L-1.6 -3.2 L1.6 -3.2Z', '#30283a');
      rr(c, -4, -39, 8, 6, 2, '#ef7f8e');
    });
    c.restore();
  },
  plane(c: Ctx, k: Character, t: number) {
    const f = t % 3,
      g = clamp((f - 0.5) / 1.3, 0, 1),
      at = (q) => [lerp(-6, 86, q ** 1.15), 0 - Math.sin(q * 1.9) * 62 - q * 62];
    if (f > 1.9) return;
    const [x, y] = at(g),
      [x2, y2] = at(Math.min(1, g + 0.03));
    raw(() => {
      for (let i = 1; i < 9; i++) {
        const q = g - i * 0.055;
        if (q > 0) {
          const [a, b] = at(q);
          c.save();
          c.globalAlpha *= 0.75 - i * 0.08;
          oval(c, a - 4, b + 3, 1.6, 1.6, k.accent);
          c.restore();
        }
      }
    });
    c.save();
    c.globalAlpha *= 1 - ease((g - 0.82) / 0.18);
    c.translate(x, y + (f < 0.5 ? Math.sin(f * 12) * 2 : 0));
    c.rotate(g > 0 ? Math.atan2(y2 - y, x2 - x) : -0.35);
    fill(c, 'M24 0 L-20 -15 L-11 0 L-20 15Z', '#ffffff');
    raw(() => {
      fill(c, 'M24 0 L-11 0 L-20 15Z', '#cfdae8');
      fill(c, 'M24 0 L-11 0 L-9 9Z', '#9fb2c9');
    });
    c.restore();
  },
  phone(c: Ctx, k: Character, t: number) {
    c.save();
    c.translate(20, 4);
    c.rotate(0.13 + Math.sin(t * 2.2) * 0.02);
    rr(c, -15, -27, 30, 56, 6, '#2b2f3a');
    raw(() => {
      rr(c, -12, -23, 24, 47, 3, '#eef4f8');
      for (let i = 0; i < 4; i++) {
        const n = ease(clamp((t % 3.4) * 2.4 - i * 1.3, 0, 1));
        c.save();
        c.globalAlpha *= n;
        rr(
          c,
          i % 2 ? -3 : -9.6,
          -19 + i * 10.6 + (1 - n) * 5,
          12.6,
          7.4,
          3,
          i % 2 ? k.accent : '#c9d4df',
        );
        c.restore();
      }
    });
    c.restore();
    for (let i = 0; i < 2; i++) {
      const f = (t * 0.55 + i * 0.5) % 1;
      c.save();
      c.globalAlpha *= Math.sin(f * Math.PI);
      c.translate(-30 - i * 10, 8 - f * 44);
      c.scale(0.7 + f * 0.3, 0.7 + f * 0.3);
      fill(
        c,
        'M-15 -11 Q-15 -16 -10 -16 L10 -16 Q15 -16 15 -11 L15 0 Q15 5 10 5 L6 5 L1 12 L0 5 L-10 5 Q-15 5 -15 0Z',
        i ? k.accent : '#ffffff',
      );
      raw(() => {
        for (const x of [-7, 0, 7]) oval(c, x, -5.4, 2, 2, i ? '#ffffff' : '#8a95a3');
      });
      c.restore();
    }
  },
  docs(c: Ctx, k: Character, t: number) {
    for (let i = 2; i > 0; i--) {
      c.save();
      c.rotate(i * 0.06);
      rr(c, -26, -20, 52, 48, 3, i % 2 ? '#e4e9ef' : '#d3dbe4');
      c.restore();
    }
    const page = (a) => {
      rr(c, -26, -22, 52, 50, 3, '#ffffff');
      raw(() => {
        rr(c, -19, -15, a ? 17 : 24, 6, 2, k.accent);
        for (let i = 0; i < 4; i++)
          line(c, `M-18 ${-3 + i * 7} L${[17, 12, 16, 7][i]} ${-3 + i * 7}`, '#b9c3cf', 2.4);
      });
    };
    page(1);
    const f = ease(((t * 0.9) % 1) * 1.7);
    if (f < 1) {
      c.save();
      c.translate(-26, 0);
      c.scale(Math.cos(f * Math.PI), 1 + Math.sin(f * Math.PI) * 0.06);
      c.translate(26, 0);
      c.globalAlpha *= f > 0.8 ? (1 - f) * 5 : 1;
      page(0);
      c.restore();
    }
  },
  chart(c: Ctx, k: Character, t: number) {
    const f = t % 4;
    rr(c, -31, -23, 62, 52, 6, '#ffffff');
    raw(() => {
      const H = [14, 22, 18, 34];
      for (let i = 0; i < 4; i++) {
        const n = ease((f - 0.2 - i * 0.28) / 0.5) * (1 - ease((f - 3.7) / 0.3)),
          h = H[i] * n;
        if (h > 0.5) rr(c, -23 + i * 12.4, 22 - h, 8.6, h, 2, i === 3 ? k.accent : '#c3cfdb');
      }
      const g = ease((f - 1.6) / 0.8) * (1 - ease((f - 3.7) / 0.3));
      if (g > 0.02) {
        c.save();
        c.beginPath();
        c.rect(-26, -30, 54 * g, 60);
        c.clip();
        line(c, 'M-19 4 L-6 -4 L6 -1 L19 -15', '#f0a93a', 2.8);
        c.restore();
      }
    });
  },
  easel(c: Ctx, k: Character, t: number) {
    c.save();
    c.rotate(0.03);
    rr(c, -32, -22, 56, 48, 3, '#fffdf7');
    raw(() => {
      const S = [
          ['M-24 14 C-14 -8 -6 18 6 -2', '#ef6f6c'],
          ['M-22 -10 C-10 -18 4 -14 16 -12', '#4fa3e0'],
          ['M-2 16 C6 8 12 14 18 6', k.accent],
          ['M-20 2 C-14 6 -10 0 -6 4', '#f2b63c'],
        ],
        n = (t * 0.8) % 5;
      S.forEach(([d, col], i) => {
        const q = clamp(n - i, 0, 1);
        if (q > 0.02) {
          c.setLineDash([60 * q, 200]);
          line(c, d, col, 5.6);
          c.setLineDash([]);
        }
      });
    });
    c.restore();
    c.save();
    c.translate(4 + Math.sin(t * 4.4) * 15, 6 + Math.cos(t * 4.4) * 8);
    c.rotate(0.72);
    fill(c, 'M-2.6 -8 L2.6 -8 L3.4 -40 L-3.4 -40Z', '#c98a4b');
    rr(c, -3.6, -12, 7.2, 6, 1.4, '#aeb6c0');
    fill(c, 'M-3.6 -6 C-4.6 0 -2 4 0 7 C2 4 4.6 0 3.6 -6Z', k.accent);
    c.restore();
  },
  code(c: Ctx, k: Character, t: number) {
    raw(() => {
      [
        'M-6 -6 L-12 0 L-6 6 M6 -6 L12 0 L6 6 M2 -8 L-2 8',
        'M-3 -7 C-8 -7 -5 -1 -9 0 C-5 1 -8 7 -3 7 M3 -7 C8 -7 5 -1 9 0 C5 1 8 7 3 7',
        'M-8 -6 L-2 0 L-8 6 M1 7 L9 7',
      ].forEach((d, i) => {
        const f = (t * 0.36 + i / 3) % 1;
        c.save();
        c.globalAlpha *= Math.sin(f * Math.PI);
        c.translate([-58, 60, -50][i] + Math.sin(f * 5 + i) * 3, -6 - f * 58);
        line(c, d, k.accent, 3);
        c.restore();
      });
    });
  },
  bulb(c: Ctx, k: Character, t: number) {
    const f = t % 4.4,
      on = f > 1.5,
      n = ease((f - 1.5) / 0.18);
    c.translate(48, -112 + Math.sin(t * 2) * 1.5);
    if (on)
      raw(() => {
        c.save();
        c.globalAlpha *= n;
        for (let i = 0; i < 7; i++) {
          c.save();
          c.rotate(-1.75 + i * 0.58);
          line(
            c,
            `M0 -19 L0 ${(-23 - 3 * Math.abs(Math.sin(t * 5 + i))).toFixed(1)}`,
            '#f4b942',
            3,
          );
          c.restore();
        }
        c.restore();
      });
    fill(
      c,
      'M-7 11 C-7 5 -13 2 -13 -5 C-13 -12 -7 -17 0 -17 C7 -17 13 -12 13 -5 C13 2 7 5 7 11Z',
      on ? '#ffd25e' : '#e2e6ec',
    );
    rr(c, -6, 11, 12, 8, 2.4, '#8a94a3');
    raw(() => line(c, 'M-4 10 L-3 0 L0 4 L3 0 L4 10', on ? '#ffffff' : '#a9b2bf', 1.7));
  },
  globe(c: Ctx, k: Character, t: number) {
    c.translate(0, 2);
    line(c, 'M-20 22 A30 30 0 0 0 26 14', '#b98a4a', 4.4);
    oval(c, 0, 0, 25, 25, '#5fb3e6');
    raw(() => {
      c.save();
      c.beginPath();
      c.arc(0, 0, 25, 0, TAU);
      c.clip();
      const u = (t * 16) % 74;
      for (const q of [-74, 0]) {
        c.save();
        c.translate(u + q, 0);
        fill(
          c,
          'M-24 -12 C-16 -20 -4 -14 -6 -5 C-8 4 -18 0 -16 10 C-15 18 -24 14 -26 4Z M12 -16 C22 -22 34 -14 30 -4 C26 4 20 0 22 10 C22 18 12 16 12 6 C12 -2 6 -8 12 -16Z',
          '#6fc07f',
        );
        c.restore();
      }
      c.restore();
      c.save();
      c.globalAlpha *= 0.5;
      c.beginPath();
      c.arc(0, 0, 19, 3.5, 4.4);
      c.strokeStyle = '#fff';
      c.lineWidth = 3;
      c.lineCap = 'round';
      c.stroke();
      c.restore();
    });
    const b = Math.abs(Math.sin(t * 3.4));
    c.save();
    c.translate(8, -16 - b * 6);
    fill(c, 'M0 0 C-9 -9 -9 -20 0 -20 C9 -20 9 -9 0 0Z', '#e8604c');
    raw(() => oval(c, 0, -12, 3, 3, '#ffffff'));
    c.restore();
  },
  lock(c: Ctx, k: Character, t: number) {
    const f = t % 4,
      open = ease((f - 2) / 0.25) * (1 - ease((f - 3.7) / 0.25));
    c.rotate(f > 1.3 && f < 1.9 ? Math.sin(t * 40) * 0.04 : 0);
    c.save();
    c.translate(0, -open * 7);
    c.beginPath();
    c.moveTo(-11, 2);
    c.lineTo(-11, -10);
    c.arc(0, -10, 11, Math.PI, TAU);
    c.lineTo(11, open > 0.3 ? -6 : 2);
    c.lineCap = 'round';
    if (inked()) {
      c.strokeStyle = LINE;
      c.lineWidth = 6.4 + Y.w;
      c.stroke();
    }
    c.strokeStyle = tone('#9aa4b2');
    c.lineWidth = 6.4;
    c.stroke();
    c.restore();
    rr(c, -21, -2, 42, 31, 7, '#f4b942');
    raw(() => {
      oval(c, 0, 10, 4.4, 4.4, '#5b4210');
      line(c, 'M0 11 L0 19', '#5b4210', 3.6);
    });
  },
  clock(c: Ctx, k: Character, t: number) {
    const ring = t % 2.4 < 1;
    c.rotate(ring ? Math.sin(t * 44) * 0.09 : 0);
    for (const s of [-1, 1]) {
      c.save();
      c.translate(s * 16, -22);
      c.rotate(s * 0.7);
      fill(c, 'M-9 3 A9 9 0 0 1 9 3Z', '#e8604c');
      c.restore();
    }
    line(c, 'M-14 20 L-19 27 M14 20 L19 27', '#5a6270', 5.4);
    oval(c, 0, 2, 24, 24, '#e8604c');
    raw(() => {
      oval(c, 0, 2, 18.6, 18.6, '#ffffff');
      line(c, 'M0 2 L0 -10 M0 2 L8 6', '#30283a', 2.9);
      oval(c, 0, 2, 2.4, 2.4, '#30283a');
      if (ring)
        for (const s of [-1, 1])
          line(c, `M${s * 34} -14 q${s * 6} 8 0 16 M${s * 42} -19 q${s * 9} 12 0 26`, k.accent, 3);
    });
  },
  mug(c: Ctx, k: Character, t: number) {
    const f = t % 4.4,
      up = ease((f - 1) / 0.35) * (1 - ease((f - 2.5) / 0.35));
    c.translate(up * -2, -up * 31);
    c.rotate(-up * 0.1);
    raw(() => {
      if (up < 0.4)
        for (let i = 0; i < 3; i++) {
          const q = (t * 0.6 + i / 3) % 1;
          c.save();
          c.globalAlpha *= Math.sin(q * Math.PI) * 0.75;
          line(
            c,
            `M${-9 + i * 9} ${(-16 - q * 20).toFixed(1)} q4 -5 0 -10 q-4 -5 0 -9`,
            '#c3cbd6',
            2.8,
          );
          c.restore();
        }
    });
    c.beginPath();
    c.ellipse(21, 4, 9, 10, 0, 0, TAU);
    if (inked()) {
      c.strokeStyle = LINE;
      c.lineWidth = 6 + Y.w;
      c.stroke();
    }
    c.strokeStyle = tone(k.accent);
    c.lineWidth = 6;
    c.stroke();
    fill(c, 'M-20 -12 L20 -12 L18 20 Q17 26 11 26 L-11 26 Q-17 26 -18 20Z', k.accent);
    raw(() => {
      oval(c, 0, -12, 19.6, 4.6, '#6b4430');
      line(c, 'M-7 4 L0 14 L7 4', '#ffffff', 3.6);
    });
  },
  moon(c: Ctx, k: Character, t: number) {
    c.translate(50, -108);
    c.rotate(Math.sin(t) * 0.07);
    fill(c, 'M6 -18 A19 19 0 1 0 17 9 A15 15 0 0 1 6 -18Z', '#f6c95c');
    raw(() => {
      for (const [x, y, q, i] of [
        [-104, -8, 4, 0],
        [-94, 14, 3, 1],
        [22, -16, 3.4, 2],
      ]) {
        const a = q * (0.7 + 0.3 * Math.sin(t * 3 + i * 2));
        fill(
          c,
          new Path2D(
            `M${x} ${y - a * 1.6} Q${x} ${y} ${x + a * 1.6} ${y} Q${x} ${y} ${x} ${y + a * 1.6} Q${x} ${y} ${x - a * 1.6} ${y} Q${x} ${y} ${x} ${y - a * 1.6}Z`,
          ),
          '#f6c95c',
        );
      }
    });
  },
  notes(c: Ctx, k: Character, t: number) {
    raw(() => {
      for (let i = 0; i < 4; i++) {
        const f = (t * 0.5 + i / 4) % 1;
        c.save();
        c.globalAlpha *= Math.sin(f * Math.PI);
        c.translate([-58, 60, -48, 52][i] + Math.sin(f * 7 + i) * 5, -10 - f * 66);
        c.rotate(Math.sin(f * 6 + i) * 0.25);
        oval(c, -4, 6, 4.4, 3.4, k.accent, -0.3);
        if (i % 2) {
          oval(c, 9, 4, 4.4, 3.4, k.accent, -0.3);
          line(c, 'M0 5 L0 -10 L13 -13 L13 3', k.accent, 2.7);
        } else line(c, 'M0 5 L0 -11 Q8 -9 8 -2', k.accent, 2.7);
        c.restore();
      }
    });
  },
};
/** How far from the middle the hands hold a prop. */
const GRIP: Record<string, number> = { globe: 25, lock: 24, clock: 24 };
export const FREE: Record<string, 1> = { plane: 1, code: 1, bulb: 1, moon: 1, notes: 1, buddy: 1 };
/** What the character holds up or has around it, sliding in from below. */
export function props(
  c: Ctx,
  k: Character,
  p: Pose,
  kind: string | null,
  t: number,
  small: boolean,
  mate: Character | undefined,
) {
  const n = p.prop;
  if (n < 0.02 || !kind) return;
  c.save();
  if (kind === 'buddy') {
    /* Only a voice with a face of its own is shown: the work handed to one without is asked of nobody drawn. */
    if (!mate) {
      c.restore();
      return;
    }
    const m = clamp(n, 0, 1.1),
      k2 = mate,
      q = {
        ...p,
        yaw: -0.42 + Math.sin(t * 0.8) * 0.05,
        pitch: 0.02,
        roll: -0.05,
        gx: -0.8,
        gy: 0.1,
        prop: 0,
        hand: 0,
        laptop: 0,
        lens: 0,
        bubble: 0,
        y: 0,
        mo: t % 4 > 2 ? 0.18 + Math.max(0, Math.sin(t * 12)) * 0.3 : 0,
        mc: 0.8,
        smileL: 0,
        smileR: 0,
        squash: 0,
        zoom: 1,
        blush: 0.5,
      };
    c.translate(lerp(130, 54, m), 34);
    c.scale(0.42, 0.42);
    raw(() => {
      oval(c, 0, 0, 72, 72, '#ffffff');
    });
    oval(c, 0, 0, 66, 66, k2.bg);
    c.beginPath();
    c.rect(-70, -120, 140, 120);
    c.arc(0, 0, 66, 0, Math.PI);
    c.clip();
    c.translate(0, -2 + (k2.dy ?? 0));
    const z = 0.86 * (k2.scale ?? 1);
    c.scale(z, z);
    bust(c, k2, q, true);
    c.restore();
    return;
  }
  if (FREE[kind]) {
    c.globalAlpha = clamp(n, 0, 1);
    c.translate(0, 60);
    PROPS[kind](c, k, t);
    c.restore();
    return;
  }
  c.translate(0, lerp(118, 69, n));
  PROPS[kind](c, k, t);
  if (k.hand && !small && !{ phone: 1, mug: 1 }[kind])
    for (const s of [-1, 1]) {
      const H = k.hand;
      c.save();
      c.translate(s * (GRIP[kind] ?? 31), 14);
      rr(c, -8, -7, 16, 20, 8, H.skin);
      raw(() => line(c, `M${-s * 6} -3 L${-s * 1} -3 M${-s * 7} 2 L${-s * 1} 2`, H.shade, 1.7));
      c.restore();
    }
  if (k.hand && !small && kind === 'phone') {
    const H = k.hand;
    rr(c, 28, 2, 12, 20, 6, H.skin);
    raw(() => line(c, 'M30 8 L36 8 M30 14 L36 14', H.shade, 1.7));
  }
  if (k.hand && !small && kind === 'mug') {
    const f = t % 4.4,
      up = ease((f - 1) / 0.35) * (1 - ease((f - 2.5) / 0.35));
    c.translate(-up * 2, -up * 31);
    rr(c, -24, 0, 13, 20, 6.4, k.hand!.skin);
    raw(() => line(c, 'M-20 6 L-13 6 M-20 12 L-13 12', k.hand!.shade, 1.7));
  }
  c.restore();
}

export function lens(c: Ctx, redraw: () => void, p: Pose) {
  const n = p.lens;
  if (n < 0.02) return;
  const x = p.lx,
    y = p.ly + (1 - n) * 90,
    r = 21;
  c.save();
  c.translate(x, y);
  c.rotate(0.72);
  line(c, `M${r + 1} 0 L${r + 25} 0`, '#4a4458', 8);
  c.restore();
  c.save();
  c.beginPath();
  c.arc(x, y, r, 0, TAU);
  c.fillStyle = '#eef6fb';
  c.fill();
  c.clip();
  c.translate(x, y);
  c.scale(1.42, 1.42);
  c.translate(-x, -y);
  redraw();
  c.restore();
  c.beginPath();
  c.arc(x, y, r, 0, TAU);
  c.strokeStyle = '#4a4458';
  c.lineWidth = 4.6;
  c.stroke();
  c.save();
  c.globalAlpha = 0.7;
  c.beginPath();
  c.arc(x, y, r - 5.4, 3.5, 4.5);
  c.strokeStyle = '#fff';
  c.lineWidth = 3;
  c.lineCap = 'round';
  c.stroke();
  c.restore();
}
export function extras(c: Ctx, p: Pose, t: number, acc: string) {
  if (p.dots > 0.02)
    for (let i = 0; i < 3; i++) {
      const f = ease(clamp(p.dots * 2.2 - i * 0.35, 0, 1)),
        b = Math.sin(t * 3.4 - i * 0.8);
      oval(
        c,
        52 + i * 11 - (i === 0 ? 1 : 0),
        -40 - i * 11 + b * 2.4,
        (3.2 + i * 1.9) * f,
        (3.2 + i * 1.9) * f,
        acc,
      );
    }
  if (p.bubble > 0.02) {
    c.save();
    const b = p.bubble;
    c.translate(55, -48 + Math.sin(t * 2.6) * 1.6);
    c.scale(b, b);
    c.rotate(Math.sin(t * 2.6) * 0.05);
    fill(
      c,
      'M-19 -18 C-19 -26 -13 -30 -6 -30 L10 -30 C18 -30 23 -25 23 -18 L23 -6 C23 2 18 6 10 6 L-4 6 L-16 15 L-13 4 C-17 2 -19 -2 -19 -7Z',
      acc,
    );
    line(c, 'M-4.6 -18 C-4.6 -26 9 -26 8.4 -17 C8 -12 2 -12 2 -7', '#fff', 4);
    oval(c, 2, -0.8, 2.5, 2.5, '#fff');
    c.restore();
  }
  if (p.zz > 0.02)
    for (let i = 0; i < 3; i++) {
      const f = (t * 0.34 + i / 3) % 1,
        a = Math.sin(f * Math.PI) * p.zz,
        s = 0.55 + f * 0.75;
      c.save();
      c.globalAlpha = a;
      c.translate(40 + f * 24 + Math.sin(f * 7 + i) * 3, -30 - f * 40);
      c.scale(s, s);
      line(c, 'M-5 -6 L5 -6 L-5 6 L5 6', acc, 3.4);
      c.restore();
    }
  if (p._party < 2.4)
    for (let i = 0; i < 16; i++) {
      const r = rng(i * 7919 + 13),
        a = -Math.PI / 2 + (r() - 0.5) * 3.5,
        v = 78 + r() * 62,
        f = p._party - 0.16,
        col = [acc, '#f2b63c', '#ef6f6c', '#4fa3e0', '#7bc47f'][i % 5];
      if (f < 0) continue;
      const x = Math.cos(a) * v * (1 - Math.exp(-3.2 * f)) * 0.92,
        y = -30 + Math.sin(a) * v * (1 - Math.exp(-3.2 * f)) * 0.8 + 44 * f * f,
        al = clamp(1.7 - f * 1, 0, 1);
      c.save();
      c.globalAlpha = al;
      c.translate(x, y);
      c.rotate(f * (4 + r() * 8) * (i % 2 ? 1 : -1));
      c.scale(1, Math.cos(f * 9 + i));
      rr(c, -3.4, -2, 6.8, 4, 1.4, col);
      c.restore();
    }
  if (p._state === 'kiss')
    for (let i = 0; i < 1; i++) {
      const f = clamp(((p._since % 2.8) - 0.7) / 1.5, 0, 1);
      if (f > 0 && f < 1) {
        c.save();
        c.globalAlpha = Math.sin(f * Math.PI);
        c.translate(8 + f * 46, 30 - f * 62 + Math.sin(f * 7) * 4);
        c.scale(0.8 + f * 1.3, 0.8 + f * 1.3);
        fill(
          c,
          'M0 6 C-10 -1 -7 -9 -2 -7 C-1 -6.6 0 -5.4 0 -4.4 C0 -5.4 1 -6.6 2 -7 C7 -9 10 -1 0 6Z',
          '#e5405f',
        );
        c.restore();
      }
    }
  if (p._state === 'love')
    for (let i = 0; i < 4; i++) {
      const f = (t * 0.5 + i / 4) % 1;
      c.save();
      c.globalAlpha = Math.sin(f * Math.PI);
      c.translate([-50, 54, -36, 42][i] + Math.sin(f * 6 + i) * 4, 4 - f * 62);
      c.scale(0.7 + f * 0.5, 0.7 + f * 0.5);
      fill(
        c,
        'M0 6 C-10 -1 -7 -9 -2 -7 C-1 -6.6 0 -5.4 0 -4.4 C0 -5.4 1 -6.6 2 -7 C7 -9 10 -1 0 6Z',
        '#ef6f8c',
      );
      c.restore();
    }
}
