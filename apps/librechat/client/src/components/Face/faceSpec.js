/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The geometry of the root voice's face (LOR-1012), on the 64-unit grid of the mark family: two eyes and the open check as the mouth
 * (option A2 of `docs/design/DECISIONS.md`, 2026-12-01), and what each of the nine expressions shows. A plain module so the head draws the
 * face from it and `packages/core/face.test.mjs` can read it: the fork builds from its own directory and cannot import the product's
 * `packages/core/brand/face.mjs`, which writes the same drawing as a still. The test fails when the two differ by a coordinate.
 *
 * No colour lives here: the face is painted from the tenant's palette (`Face.tsx`).
 */
export const FACE_EXPRESSIONS = [
  'idle',
  'listening',
  'thinking',
  'working',
  'browsing',
  'waiting',
  'done',
  'sorry',
  'asleep',
];

export const FACE_GEOMETRY = {
  grid: 64,
  tile: {
    x: 0.75,
    y: 0.75,
    size: 62.5,
    rx: 10,
    ring: 1.5,
  },
  disc: {
    cx: 32,
    cy: 32,
    r: 29.25,
    ring: 1.5,
  },
  eyes: {
    open: {
      r: 3.9,
      left: [24, 23],
      right: [40, 23],
    },
    happy: {
      left: 'M19.91 25.34 Q24 17.93 28.09 25.34',
      right: 'M35.91 25.34 Q40 17.93 44.09 25.34',
      width: 3.2,
    },
    asleep: {
      left: 'M19.98 22.41 Q24 26.32 28.02 22.41',
      right: 'M35.98 22.41 Q40 26.32 44.02 22.41',
      width: 3.2,
    },
  },
  brows: {
    raised: {
      left: 'M20.1 15.39 Q24 13.25 27.9 15.28',
      right: 'M36.1 15.39 Q40 13.25 43.9 15.28',
      width: 2.3,
    },
    worried: {
      left: 'M20.1 17.27 L27.7 14.19',
      right: 'M36.3 14.19 L43.9 17.27',
      width: 2.3,
    },
  },
  mouths: {
    rest: {
      d: 'M23.88 39.16 L30 46 L40.08 34.12',
      width: 4.2,
    },
    busy: {
      d: 'M26.18 40.68 L30.5 45 L37.7 37.44',
      width: 4.2,
    },
    done: {
      d: 'M22.3 38.5 L29.5 47.5 L41.74 33.46',
      width: 4.2,
    },
    sorry: {
      d: 'M28.26 44.98 L31.5 47.5 L36.9 42.46',
      width: 3.78,
    },
    asleep: {
      d: 'M29.48 45.34 L32 47.5 L35.96 43.54',
      width: 3.57,
    },
  },
  extras: {
    gear: {
      disc: 'translate(7.1 7.2) scale(0.8)',
      origin: [53, 11],
      rings: [
        {
          r: 3.1,
        },
        {
          r: 4.9,
          dash: '1.7 2.15',
        },
      ],
      width: 1.8,
    },
    panel: {
      disc: 'translate(-5 0)',
      rect: {
        x: 55,
        y: 20,
        w: 5,
        h: 24,
        rx: 1.5,
      },
      width: 1.4,
    },
    zz: {
      disc: 'translate(8.1 5.05) scale(0.85)',
      d: 'M47.5 17 h5 l-5 6 h5',
      width: 1.7,
    },
    zz2: {
      disc: 'translate(8.25 6.6) scale(0.75)',
      d: 'M55 8.5 h3.4 l-3.4 4 h3.4',
      width: 1.4,
    },
  },
  expressions: {
    idle: {
      eyes: 'open',
      brows: null,
      mouth: 'rest',
      extra: null,
      pose: {
        eyes: [0, 0],
        face: [0, 0],
      },
    },
    listening: {
      eyes: 'open',
      brows: null,
      mouth: 'rest',
      extra: null,
      pose: {
        eyes: [0, 0],
        face: [0, 0],
      },
    },
    thinking: {
      eyes: 'open',
      brows: null,
      mouth: 'rest',
      extra: null,
      pose: {
        eyes: [-2, -2.2],
        face: [0, 0],
      },
    },
    working: {
      eyes: 'open',
      brows: null,
      mouth: 'busy',
      extra: 'gear',
      pose: {
        eyes: [0, 2.4],
        face: [0, 0],
      },
    },
    browsing: {
      eyes: 'open',
      brows: null,
      mouth: 'busy',
      extra: 'panel',
      pose: {
        eyes: [3.5, 0],
        face: [0, 0],
      },
    },
    waiting: {
      eyes: 'open',
      brows: 'raised',
      mouth: 'rest',
      extra: null,
      pose: {
        eyes: [0, 0],
        face: [0, 0],
      },
    },
    done: {
      eyes: 'happy',
      brows: null,
      mouth: 'done',
      extra: null,
      pose: {
        eyes: [0, 0],
        face: [0, 0],
      },
    },
    sorry: {
      eyes: 'open',
      brows: 'worried',
      mouth: 'sorry',
      extra: null,
      pose: {
        eyes: [-1.4, 1.5],
        face: [0, 1.2],
      },
    },
    asleep: {
      eyes: 'asleep',
      brows: null,
      mouth: 'asleep',
      extra: 'zz',
      pose: {
        eyes: [0, 0],
        face: [0, 0],
      },
    },
  },
};
