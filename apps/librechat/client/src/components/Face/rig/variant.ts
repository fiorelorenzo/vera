/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md.
 *
 * A character as one voice wears it (another colour, accessory or glasses), and as `mini` draws a person, in few strokes.
 */
import type { FaceColor } from '../ids';
import type { Character } from './types';
import type { FaceLook } from '../look';
import { CHARACTERS } from './characters';
import { mix } from './draw';

/** Per colour: the disc, the accent, the clothes and their shade. */
const HUES: Record<FaceColor, [string, string, string, string]> = {
  petrol: ['#d5ebe5', '#12856f', '#14806c', '#0d6455'],
  blue: ['#dbe3f8', '#3a55b4', '#3a55b4', '#2a3f8c'],
  plum: ['#ecdcf0', '#83418f', '#83418f', '#64306e'],
  coral: ['#fde0d8', '#d24a37', '#e0604c', '#bb4534'],
  mustard: ['#fbeabd', '#a87008', '#dfa426', '#b98212'],
  sage: ['#e4ecd6', '#5b7f3a', '#6b8f49', '#527036'],
  sky: ['#d3e8f5', '#1f77ab', '#2c86bb', '#1d6793'],
  graphite: ['#e3e4e8', '#4a4c5a', '#43454f', '#30323a'],
};

/** The character in a voice's colour: a person's clothes, a creature's scarf, bow, lamp or body. */
function dyed(k: Character, color: FaceColor): Character {
  const [bg, accent, b, d] = HUES[color];
  const n: Character = { ...k, bg, accent };
  const hand = k.hand ? { ...k.hand, sleeve: b, cuff: d } : k.hand;
  if (k.body === 'human' || k.body === 'owl') {
    n.torso = { ...k.torso!, base: b, dark: d };
    n.hand = hand;
    if (k.hair?.style === 'hijab') {
      n.hair = {
        style: 'hijab',
        base: mix(b, '#ffffff', 0.3),
        dark: mix(b, '#ffffff', 0.08),
        light: mix(b, '#ffffff', 0.52),
      };
    }
  } else if (k.body === 'fox' || k.body === 'cat') {
    n.torso = { ...k.torso!, scarf: b, scarfDark: d };
  } else if (k.body === 'drop') {
    n.c = { base: mix(b, '#ffffff', 0.3), light: mix(b, '#ffffff', 0.66) };
    n.brow = d;
  } else if (k.body === 'cloud') {
    n.torsoBow = b;
    n.torsoBowDark = d;
  } else if (k.body === 'robot') {
    n.c = { ...k.c, lamp: b };
    n.torso = { ...k.torso!, base: mix(b, '#ffffff', 0.25), dark: b };
  }
  if (k.acc && k.acc.type !== 'clip') {
    n.acc = { ...k.acc, color: b, dark: d };
  }
  return n;
}

/** The character a look describes. */
export function characterOf({ character, color, accessory, glasses }: FaceLook): Character {
  const own = CHARACTERS[character];
  const n: Character = color ? dyed(own, color) : { ...own };
  if (accessory === 'none') {
    n.acc = null;
  } else if (accessory === 'clip') {
    n.acc = { type: 'clip', color: '#f4b942' };
  } else if (accessory) {
    const worn = own.body === 'human' && own.torso ? own.torso.base : own.accent;
    const b = color ? HUES[color][2] : worn;
    const d = color ? HUES[color][3] : mix(b, '#000000', 0.22);
    n.acc = { type: accessory === 'headphones' ? 'phones' : accessory, color: b, dark: d };
  }
  if (glasses !== undefined) {
    n.glasses = glasses ? (own.glasses ?? { color: '#352c40' }) : null;
  }
  return n;
}

const minis = new WeakMap<Character, Character>();

/** A person drawn in few strokes: dot eyes, a smaller mouth. Creatures are already that. */
export function miniOf(k: Character): Character {
  let v = minis.get(k);
  if (!v) {
    /* A moustache pushes the mouth down; a beard frames it. */
    const bare = k.stache ? 33.4 : 25;
    v =
      k.body !== 'human'
        ? k
        : {
            ...k,
            eyes: { x: 16.6, y: 3, w: 4.8, h: 6.8, z: 30, dot: true, brow: 14.5 },
            eye: { ink: '#30242e' },
            lashes: false,
            wing: false,
            shadow: null,
            freckles: null,
            lines: false,
            mole: null,
            browW: 3.4,
            blushA: 0.8,
            blush: '#ff9a90',
            mouth: {
              x: 0,
              y: k.beard ? 30.4 : bare,
              w: k.beard ? 8 : 8.4,
              lip: k.beard ? '#8f3f3a' : '#30242e',
              open: k.beard ? 0.62 : 0.9,
            },
          };
    minis.set(k, v);
  }
  return v;
}
