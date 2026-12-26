/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * One drawing per body kind (a person, and each family of creature), and the bust: the hair behind, the clothes, the head.
 */
import { LINE, Y, fill, inked, layer, line, oval, path, puff, raw, rr, tone } from './draw';
import { accessory, cheeks, eyes, glasses, mouth, torso } from './features';
import { HAIR, HEADS } from './hair';
import { TAU, clamp } from './math';
import type { BodyDraw, Character, Ctx, Drawn, HeadView, Pose } from './types';

const INK = '#2a2130';

const BODY: Record<Character['body'], BodyDraw> = {
  human(c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) {
    const h = HAIR[k.hair.style];
    if (o.whole) h.back(c, k.hair, o);
    if (!k.noEars)
      for (const s of [-1, 1])
        layer(c, o, -4, () => {
          oval(c, s * 38, 4, 7.4, 9.6, k.skin.base);
          oval(c, s * 38.5, 5, 3.6, 5.4, k.skin.shade);
        });
    if (k.earring)
      for (const s of [-1, 1])
        layer(c, o, 0, () => {
          c.translate(s * 41, 13);
          c.rotate(o.ear * 0.5 * 1);
          if (k.earring!.hoop) {
            c.beginPath();
            c.arc(0, 8, 7.4, 0, TAU);
            c.strokeStyle = k.earring!.color;
            c.lineWidth = 3;
            c.stroke();
          } else oval(c, 0, 3, 3.4, 3.4, k.earring!.color);
        });
    layer(c, o, 0, () => {
      fill(c, HEADS[k.head || 'oval'], k.skin.base);
    });
    cheeks(c, k, p, o);
    layer(c, o, 6, () => {
      c.save();
      c.clip(path(HEADS[k.head || 'oval']));
      if (k.beard) {
        fill(
          c,
          'M-42 0 C-36 10 -34 16 -29 19 C-20 15 -11 18 0 18 C11 18 20 15 29 19 C34 16 36 10 42 0 L44 60 L-44 60Z',
          k.beard,
        );
      }
      c.restore();
    });
    if (k.freckles && !small)
      for (const s of [-1, 1])
        layer(c, o, 32, () => {
          for (const [x, y] of [
            [13, 15],
            [18, 18],
            [22, 14],
            [9, 18],
          ])
            oval(c, s * x, y + 1, 1.05, 1.05, k.freckles!);
        });
    if (k.lines && !small)
      for (const s of [-1, 1])
        layer(c, o, 28, () =>
          line(
            c,
            `M${s * 30} 11 q${s * 3} 1 ${s * 4.6} 3 M${s * 15.5} 22 q${s * 2.6} 4 ${s * 2} 8`,
            k.skin.shade,
            1.7,
          ),
        );
    if (k.mole && !small)
      layer(c, o, 33, () => oval(c, k.mole![0], k.mole![1], 1.5, 1.5, '#4a2520'));
    eyes(c, k, p, o, small);
    if (!small || k.beard)
      layer(c, o, 41, () => line(c, k.nose ?? 'M-3.6 16.6 Q0 19.8 3.8 16.4', k.skin.line, 2.4));
    if (k.stache)
      layer(c, o, 36, () =>
        fill(
          c,
          'M0 20.4 C-6 17 -16 20 -21 29 C-13 29 -5 29 0 25.4 C5 29 13 29 21 29 C16 20 6 17 0 20.4Z',
          k.stache!,
        ),
      );
    if (k.beard)
      layer(c, o, 33, () => {
        fill(
          c,
          'M-15 27 C-10 19.5 10 19.5 15 27 C16 35 10 38.6 0 38.6 C-10 38.6 -16 35 -15 27Z',
          k.skin.base,
        );
        fill(
          c,
          'M0 19.4 C-7 17.4 -16 20 -18.4 30 C-11 25.6 -4 26.6 0 26.2 C4 26.6 11 25.6 18.4 30 C16 20 7 17.4 0 19.4Z',
          k.beard!,
        );
      });
    mouth(c, k, p, o, small);
    h.front(c, k.hair, o);
    glasses(c, k, o);
    accessory(c, k.acc, o);
  },
  fox(c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) {
    for (const s of [-1, 1])
      layer(c, o, -4, () => {
        c.translate(s * 27, -32);
        c.rotate(s * 0.1 + o.ear * 0.16 * s);
        fill(
          c,
          s < 0
            ? 'M-17 14 C-20 -12 -16 -30 -9 -37 C4 -30 15 -12 17 6Z'
            : 'M17 14 C20 -12 16 -30 9 -37 C-4 -30 -15 -12 -17 6Z',
          k.c.base,
        );
        fill(
          c,
          s < 0
            ? 'M-10 6 C-12 -10 -10 -20 -7 -26 C1 -20 8 -8 9 4Z'
            : 'M10 6 C12 -10 10 -20 7 -26 C-1 -20 -8 -8 -9 4Z',
          k.c.inner,
        );
      });
    layer(c, o, 0, () =>
      fill(
        c,
        'M-44 -6 C-44 -36 -24 -48 0 -48 C24 -48 44 -36 44 -6 C52 4 50 10 44 14 C32 34 14 46 0 46 C-14 46 -32 34 -44 14 C-50 10 -52 4 -44 -6Z',
        k.c.base,
      ),
    );
    layer(c, o, 14, () =>
      fill(
        c,
        'M0 4 C-10 4 -20 14 -38 12 C-28 34 -12 45 0 45 C12 45 28 34 38 12 C20 14 10 4 0 4Z',
        k.c.light,
      ),
    );
    cheeks(c, k, p, o);
    eyes(c, k, p, o, small);
    layer(c, o, 46, () =>
      fill(c, 'M-6 15 C-6 11 6 11 6 15 C6 19 2 22 0 22 C-2 22 -6 19 -6 15Z', INK),
    );
    mouth(c, k, p, o, small);
    glasses(c, k, o);
    accessory(c, k.acc, o);
  },
  cat(c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) {
    for (const s of [-1, 1])
      layer(c, o, -4, () => {
        c.translate(s * 27, -30);
        c.rotate(o.ear * 0.16 * s);
        fill(
          c,
          s < 0
            ? 'M-17 14 C-19 -8 -16 -22 -12 -28 C0 -22 12 -12 16 0Z'
            : 'M17 14 C19 -8 16 -22 12 -28 C0 -22 -12 -12 -16 0Z',
          k.c.base,
        );
        fill(
          c,
          s < 0
            ? 'M-10 6 C-12 -6 -10 -13 -8 -17 C0 -13 6 -6 8 2Z'
            : 'M10 6 C12 -6 10 -13 8 -17 C0 -13 -6 -6 -8 2Z',
          k.c.inner,
        );
      });
    layer(c, o, 0, () =>
      fill(
        c,
        'M-45 2 C-46 -32 -24 -46 0 -46 C24 -46 46 -32 45 2 C44 30 24 44 0 44 C-24 44 -44 30 -45 2Z',
        k.c.base,
      ),
    );
    layer(c, o, 16, () =>
      fill(
        c,
        'M0 -38 C6 -20 8 4 24 18 C24 34 12 42 0 42 C-12 42 -24 34 -24 18 C-8 4 -6 -20 0 -38Z',
        k.c.light,
      ),
    );
    cheeks(c, k, p, o);
    eyes(c, k, p, o, small);
    layer(c, o, 42, () =>
      fill(
        c,
        'M-4.6 14.6 C-3 12.6 3 12.6 4.6 14.6 C4 18 1.4 19.6 0 19.6 C-1.4 19.6 -4 18 -4.6 14.6Z',
        '#e58b95',
      ),
    );
    if (!small)
      for (const s of [-1, 1])
        layer(
          c,
          o,
          24,
          () =>
            line(c, `M${s * 30} 18 L${s * 50} 14 M${s * 30} 23 L${s * 50} 24`, k.c.whisker, 1.7),
          [o.ear * 0.05 * s, 20],
        );
    mouth(c, k, p, o, small);
    accessory(c, k.acc, o);
  },
  owl(c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) {
    layer(c, o, 0, () => {
      fill(
        c,
        'M-44 -10 C-48 -34 -46 -50 -42 -58 C-34 -48 -22 -46 0 -46 C22 -46 34 -48 42 -58 C46 -50 48 -34 44 -10 C48 26 28 46 0 46 C-28 46 -48 26 -44 -10Z',
        k.c.base,
      );
    });
    layer(c, o, 15, () => {
      oval(c, -18, 2, 21, 23, k.c.light);
      oval(c, 18, 2, 21, 23, k.c.light);
      fill(
        c,
        'M-22 -28 C-12 -34 -4 -26 0 -18 C4 -26 12 -34 22 -28 C12 -40 -12 -40 -22 -28Z',
        k.c.dark,
      );
    });
    cheeks(c, k, p, o);
    eyes(c, k, p, o, small);
    glasses(c, k, o);
    layer(c, o, 46, () => {
      const d = clamp(p.mo, 0, 1) * 7;
      fill(c, new Path2D(`M-6 ${17 + d} C-3 ${27 + d} 3 ${27 + d} 6 ${17 + d}Z`), k.c.beakDark);
      fill(c, 'M-8 15 C-6 9 6 9 8 15 C6 21 2 27 0 29 C-2 27 -6 21 -8 15Z', k.c.beak);
    });
    accessory(c, k.acc, o);
  },
  cloud(c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) {
    layer(
      c,
      o,
      -6,
      () => {
        c.translate(1, 4);
        puff(
          c,
          [
            [-36, 10, 25],
            [36, 10, 25],
            [-20, -20, 28],
            [16, -26, 31],
            [0, 14, 34],
          ],
          k.c.dark,
        );
      },
      [o.hair * 0.03, 20],
    );
    layer(
      c,
      o,
      4,
      () => {
        puff(
          c,
          [
            [-37, 8, 24],
            [37, 8, 24],
            [-20, -20, 27],
            [15, -27, 30],
            [0, 10, 33],
          ],
          k.c.base,
        );
        c.save();
        c.beginPath();
        c.arc(-24, -26, 15, 3.3, 4.9);
        c.strokeStyle = '#fff';
        c.lineWidth = 5;
        c.lineCap = 'round';
        c.stroke();
        c.restore();
      },
      [o.hair * 0.05, 20],
    );
    cheeks(c, k, p, o);
    eyes(c, k, p, o, small);
    mouth(c, k, p, o, small);
    accessory(c, k.acc, o);
    if (k.torsoBow)
      layer(c, o, 26, () => {
        c.translate(0, 45);
        fill(c, 'M0 0 L-16 -9 L-16 10Z M0 0 L16 -9 L16 10Z', k.torsoBow!);
        oval(c, 0, 0, 5, 5, k.torsoBowDark!);
      });
  },
  beast(c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) {
    const b = k.c,
      X = k.x || {};
    if (X.mane)
      layer(
        c,
        o,
        -10,
        () => {
          const L: [number, number, number][] = [];
          for (let i = 0; i < 14; i++)
            L.push([Math.cos((i * TAU) / 14) * 45, Math.sin((i * TAU) / 14) * 43 - 3, 15.5]);
          puff(c, L, b.mane);
        },
        [o.hair * 0.05, 0],
      );
    if (X.legs)
      layer(c, o, -2, () => {
        for (let i = -3; i <= 3; i++)
          line(
            c,
            new Path2D(
              `M${i * 11} 30 C${i * 14} 52 ${i * 17 + Math.sin(p._t * 2 + i) * 5} 58 ${i * 19 + Math.sin(p._t * 2 + i) * 9} ${74 - Math.abs(i) * 4}`,
            ),
            i % 2 ? b.dark : b.base,
            13,
          );
      });
    if (X.spikes)
      layer(c, o, -8, () => {
        for (const [x, y, q] of [
          [-20, -50, -0.3],
          [0, -56, 0],
          [20, -50, 0.3],
        ]) {
          c.save();
          c.translate(x, y);
          c.rotate(q);
          fill(c, 'M-10 8 Q0 -26 10 8Z', b.inner);
          c.restore();
        }
      });
    for (const s of [-1, 1]) {
      if (X.ears === 'round')
        layer(c, o, -4, () => {
          c.translate(s * 33, -36);
          c.rotate(o.ear * 0.12 * s);
          oval(c, 0, 0, 16, 16, b.ear ?? b.base);
          raw(() => oval(c, 0, 1, 9, 9, b.inner));
        });
      if (X.ears === 'long')
        layer(c, o, -6, () => {
          c.translate(s * 17, -34);
          c.rotate(s * 0.1 + o.ear * 0.22 * s);
          fill(c, 'M-11 8 C-17 -26 -12 -56 0 -58 C12 -56 17 -26 11 8Z', b.base);
          raw(() => fill(c, 'M-5 4 C-9 -22 -6 -44 0 -46 C6 -44 9 -22 5 4Z', b.inner));
        });
      if (X.ears === 'horn')
        layer(c, o, -5, () => {
          c.translate(s * 27, -38);
          c.rotate(s * 0.35);
          fill(c, 'M-7 8 Q-2 -16 2 -24 Q8 -8 7 8Z', b.light);
        });
      if (X.ears === 'frog') layer(c, o, 2, () => oval(c, s * 21, -34, 18, 18, b.base));
      if (X.ears === 'antenna')
        layer(
          c,
          o,
          -4,
          () => {
            line(c, `M${s * 14} -40 Q${s * 18} -60 ${s * 28} -66`, b.base, 4);
            oval(c, s * 29, -68, 6.4, 6.4, b.inner);
          },
          [o.ear * 0.16, -40],
        );
    }
    layer(c, o, 0, () =>
      fill(
        c,
        X.head ??
          'M-45 2 C-46 -32 -24 -46 0 -46 C24 -46 46 -32 45 2 C44 30 24 44 0 44 C-24 44 -44 30 -45 2Z',
        b.base,
      ),
    );
    raw(() => {
      if (X.mask)
        layer(c, o, 12, () =>
          fill(
            c,
            'M0 -18 C-10 -38 -38 -32 -36 -4 C-36 24 -18 40 0 40 C18 40 36 24 36 -4 C38 -32 10 -38 0 -18Z',
            b.light,
          ),
        );
      if (X.patch)
        for (const s of X.patch === 'one' ? [1] : [-1, 1])
          layer(c, o, 20, () => {
            c.translate(s * (k.eyes.x + 1), k.eyes.y + 2);
            c.rotate(s * 0.5);
            oval(c, 0, 0, 13, 16, b.patch);
          });
      if (X.muzzle) layer(c, o, 16, () => oval(c, 0, 23, X.muzzle![0], X.muzzle![1], b.light));
      if (X.spots)
        layer(c, o, 12, () => {
          for (const [x, y, q] of X.spots!) oval(c, x, y, q, q, b.dark);
        });
      if (X.stripes)
        layer(c, o, 14, () =>
          line(
            c,
            'M0 -43 L0 -30 M-13 -41 L-10 -31 M13 -41 L10 -31 M-43 6 L-33 8 M-42 17 L-33 16 M43 6 L33 8 M42 17 L33 16',
            b.dark,
            5,
          ),
        );
    });
    if (X.ears === 'floppy')
      for (const s of [-1, 1])
        layer(c, o, 6, () => {
          c.translate(s * 36, -30);
          c.rotate(o.ear * 0.2 * s);
          fill(
            c,
            s < 0
              ? 'M6 -8 C-12 -14 -24 4 -22 28 C-21 44 -8 46 -4 32 C0 18 8 8 6 -8Z'
              : 'M-6 -8 C12 -14 24 4 22 28 C21 44 8 46 4 32 C0 18 -8 8 -6 -8Z',
            b.ear ?? b.dark,
          );
        });
    cheeks(c, k, p, o);
    eyes(c, k, p, o, small);
    if (X.nose)
      layer(c, o, 44, () =>
        raw(() => oval(c, 0, X.nose![0], X.nose![1], X.nose![2], b.nose ?? INK)),
      );
    if (X.beak)
      layer(c, o, 46, () => {
        const d = clamp(p.mo, 0, 1) * 7;
        fill(c, new Path2D(`M-7 ${15 + d} C-3 ${23 + d} 3 ${23 + d} 7 ${15 + d}Z`), b.beakDark);
        fill(c, 'M-10 13 C-6 7 6 7 10 13 C6 19 2 22 0 23 C-2 22 -6 19 -10 13Z', b.beak);
      });
    else mouth(c, k, p, o, small);
    glasses(c, k, o);
    accessory(c, k.acc, o);
  },
  shape(c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) {
    const b = k.c,
      X = k.x,
      t = p._t;
    if (X.rays)
      layer(c, o, -8, () => {
        c.rotate(t * 0.25);
        for (let i = 0; i < 10; i++) {
          c.rotate(TAU / 10);
          fill(c, `M-9 -44 L0 ${(-66 + Math.sin(t * 2 + i) * 2).toFixed(1)} L9 -44Z`, b.dark);
        }
      });
    if (X.ring)
      layer(c, o, -6, () => {
        c.rotate(-0.3);
        c.beginPath();
        c.ellipse(0, 0, 70, 17, 0, Math.PI, TAU);
        c.strokeStyle = tone(b.ring);
        c.lineWidth = 7;
        c.stroke();
      });
    if (X.arms)
      for (const s of [-1, 1])
        layer(c, o, -5, () => {
          line(c, s < 0 ? 'M-32 14 L-50 14 L-50 -6' : 'M32 4 L50 4 L50 -18', b.dark, 14);
        });
    layer(
      c,
      o,
      0,
      () => {
        if (X.fat) {
          c.strokeStyle = LINE;
          if (inked()) {
            c.lineWidth = X.fat + Y.w;
            c.lineJoin = 'round';
            c.stroke(path(X.path!));
          }
          raw(() => {
            line(c, X.path!, b.base, X.fat!);
            fill(c, X.path!, b.base);
          });
        } else fill(c, X.path!, b.base);
        if (X.inner) raw(() => fill(c, X.inner!, b.light));
        if (X.marks) raw(() => line(c, X.marks!, b.dark, 3));
      },
      X.sway ? [o.hair * 0.06 + Math.sin(t * 5) * X.sway, 44] : [o.hair * 0.05, 40],
    );
    if (X.shine)
      layer(c, o, 8, () => {
        c.save();
        c.globalAlpha = 0.8;
        line(c, X.shine!, b.light, 5);
        c.restore();
      });
    if (X.cap)
      layer(
        c,
        o,
        14,
        () => {
          fill(
            c,
            'M-58 -4 C-60 -48 -30 -66 0 -66 C30 -66 60 -48 58 -4 C40 -14 -40 -14 -58 -4Z',
            b.cap,
          );
          raw(() => {
            for (const [x, y, q] of [
              [-30, -34, 9],
              [2, -50, 10],
              [32, -30, 8],
              [-6, -26, 6],
            ])
              oval(c, x, y, q, q * 0.9, b.light);
          });
        },
        [o.hair * 0.05, 0],
      );
    if (X.bloom)
      layer(
        c,
        o,
        16,
        () => {
          for (let i = 0; i < 6; i++)
            oval(
              c,
              8 + Math.cos((i * TAU) / 6) * 8,
              -52 + Math.sin((i * TAU) / 6) * 8,
              6.6,
              6.6,
              b.cap,
            );
          raw(() => oval(c, 8, -52, 5, 5, '#ffe08a'));
        },
        [o.hair * 0.1, -40],
      );
    cheeks(c, k, p, o);
    eyes(c, k, p, o, small);
    mouth(c, k, p, o, small);
    if (X.ring)
      layer(c, o, 24, () => {
        c.rotate(-0.3);
        c.beginPath();
        c.ellipse(0, 6, 70, 17, 0, 0.1, Math.PI - 0.1);
        if (inked()) {
          c.strokeStyle = LINE;
          c.lineWidth = 7 + Y.w;
          c.stroke();
        }
        c.strokeStyle = tone(b.ring);
        c.lineWidth = 7;
        c.stroke();
      });
    glasses(c, k, o);
    accessory(c, k.acc, o);
  },
  robot(c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) {
    layer(
      c,
      o,
      -4,
      () => {
        line(c, 'M0 -46 L0 -60', k.c.dark, 4);
        oval(c, 0, -64, 6.4, 6.4, k.c.lamp);
      },
      [o.ear * 0.3, -46],
    );
    for (const s of [-1, 1]) layer(c, o, -6, () => rr(c, s * 47 - 7, -10, 14, 26, 6, k.c.dark));
    layer(c, o, 0, () => {
      rr(c, -46, -46, 92, 88, 28, k.c.base);
    });
    layer(c, o, 14, () => {
      rr(c, -37, -30, 74, 60, 21, k.c.face);
      c.globalAlpha = 0.16;
      fill(c, 'M-26 -26 L-6 -26 L-24 24 L-33 14 L-33 -18Z', '#fff');
    });
    eyes(c, k, p, o, small);
    mouth(c, k, p, o, small);
    accessory(c, k.acc, o);
  },
  drop(c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) {
    layer(
      c,
      o,
      0,
      () =>
        fill(
          c,
          'M-2 -50 C26 -52 47 -30 47 0 C47 32 28 47 0 47 C-30 47 -48 31 -47 2 C-46 -28 -28 -48 -2 -50Z',
          k.c.base,
        ),
      [o.hair * 0.05, 40],
    );
    layer(c, o, 10, () => line(c, 'M-35 -8 C-33 -20 -26 -29 -17 -34', k.c.light, 6));
    cheeks(c, k, p, o);
    eyes(c, k, p, o, small);
    mouth(c, k, p, o, small);
    glasses(c, k, o);
    accessory(c, k.acc, o);
  },
};

export const headPose = (p: Pose): HeadView => ({
  sy: Math.sin(p.yaw * 0.62),
  cy: Math.cos(p.yaw * 0.5),
  sp: Math.sin(p.pitch * 0.5),
  cp: Math.cos(p.pitch * 0.35),
  hair: clamp(p.hair, -2.4, 2.4),
  ear: clamp(p.ear, -2, 2),
});
export const onHead = (c: Ctx, k: Character, p: Pose, fn: () => void) => {
  c.save();
  c.translate(0, p.y + (k.floats ? Math.sin(p._t * 1.7) * 3 : 0));
  c.translate(0, 46);
  c.rotate(p.roll);
  c.scale(1 + p.squash, 1 - p.squash);
  c.translate(0, -46);
  fn();
  c.restore();
};
/** The body of a character's kind, on a head already turned. */
export function body(c: Ctx, k: Character, p: Pose, o: HeadView, small: boolean) {
  BODY[k.body](c, k as Drawn, p, o, small);
}

export function bust(c: Ctx, k: Character, p: Pose, small: boolean) {
  const o = headPose(p);
  const hair = k.hair;
  if (hair) {
    onHead(c, k, p, () => HAIR[hair.style].back(c, hair, o));
  }
  torso(c, k, p);
  onHead(c, k, p, () => body(c, k, p, o, small));
}
