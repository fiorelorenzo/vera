/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The shapes the rig works on. A character is data (`characters.js`); a pose is the numbers the springs move.
 */
import type { FaceStyle } from '../ids';

export type Ctx = CanvasRenderingContext2D;

export type Spring =
  | 'yaw'
  | 'pitch'
  | 'roll'
  | 'x'
  | 'y'
  | 'squash'
  | 'zoom'
  | 'gx'
  | 'gy'
  | 'lidL'
  | 'lidR'
  | 'smileL'
  | 'smileR'
  | 'wide'
  | 'pupil'
  | 'browL'
  | 'browR'
  | 'tilt'
  | 'mw'
  | 'mc'
  | 'mo'
  | 'mx'
  | 'mr'
  | 'blush'
  | 'hair'
  | 'hair2'
  | 'ear'
  | 'shoulder'
  | 'hand'
  | 'handA'
  | 'laptop'
  | 'lens'
  | 'prop'
  | 'lx'
  | 'ly'
  | 'bubble'
  | 'dots'
  | 'zz'
  | 'cheer'
  | 'glow';

/** What a state asks for: a value per spring, and the prop it holds up. */
export type Targets = Record<Spring, number> & { kind?: string };

/** The springs' values now, with what the drawing reads besides them. */
export type Pose = Record<Spring, number> & {
  _t: number;
  _since: number;
  _party: number;
  _state: string;
  _handKind: number;
  _typing: number;
};

/** The head turned: the shift per unit of depth and the foreshortening, and how far hair and ears swing. */
export interface HeadView {
  sy: number;
  cy: number;
  sp: number;
  cp: number;
  hair: number;
  ear: number;
  /** The back hair was not drawn behind the clothes (the magnified head). */
  whole?: boolean;
}

export interface Paint {
  name: FaceStyle;
  raw: number;
  accent: string;
  /** The character and its colours, which the repaints are kept by. */
  id: string;
  /** Colours `line` leaves as they are. */
  keep: string[];
  skin: [string, string] | null;
  w: number;
}

export interface Hair {
  style: string;
  base: string;
  dark: string;
  light: string;
  tie?: string;
  band?: string;
  bangs?: boolean;
  flowers?: boolean;
}

export interface HairStyle {
  back(c: Ctx, h: Hair, o: HeadView): void;
  front(c: Ctx, h: Hair, o: HeadView): void;
}

export interface Accessory {
  type: string;
  color?: string;
  dark?: string;
  x?: number;
  y?: number;
}

export interface Glasses {
  color: string;
  w?: number;
  square?: boolean;
}

export interface Eyes {
  x: number;
  y: number;
  w?: number;
  h?: number;
  z?: number;
  /** Drawn as dots, with no white. */
  dot?: boolean;
  /** How far above the eye the brow sits. */
  brow?: number;
  tilt?: number;
  lid?: number;
}

export interface Mouth {
  x: number;
  y: number;
  lip: string;
  w?: number;
  z?: number;
  lipDark?: string;
  lipLight?: string;
  /** How full the closed lips are; absent, the mouth is a line. */
  full?: number;
  open?: number;
  inside?: string;
  tongue?: string;
}

export interface Torso {
  base: string;
  dark: string;
  cut?: string;
  chain?: string;
  collar?: string;
  tie?: string;
  scarf?: string;
  scarfDark?: string;
  bow?: string;
  bowDark?: string;
}

/** `[x, y, radius]` or `[y, rx, ry]`, by the part it places. */
type Triple = [number, number, number];

export interface Extras {
  ears?: 'round' | 'long' | 'horn' | 'frog' | 'antenna' | 'floppy';
  head?: string;
  muzzle?: [number, number];
  nose?: Triple;
  spots?: Triple[];
  patch?: 'one' | 'two';
  mane?: number;
  legs?: number;
  spikes?: number;
  mask?: number;
  stripes?: number;
  beak?: number;
  path?: string;
  /** The outline's width of a shape drawn as a thick line. */
  fat?: number;
  inner?: string;
  marks?: string;
  shine?: string;
  rays?: number;
  ring?: number;
  arms?: number;
  cap?: number;
  bloom?: number;
  sway?: number;
}

export interface Character {
  id: string;
  body: 'human' | 'fox' | 'cat' | 'owl' | 'cloud' | 'beast' | 'shape' | 'robot' | 'drop';
  /** The disc behind, and the accent the props and the thought dots wear. */
  bg: string;
  accent: string;
  eyes: Eyes;
  eye: { ink?: string; iris?: string; light?: string; lash?: string };
  mouth: Mouth;
  blush?: string;
  blushA?: number;
  brow?: string | null;
  browW?: number;
  head?: string;
  skin?: { base: string; shade: string; line: string };
  hair?: Hair;
  torso?: Torso;
  hand?: { skin: string; shade: string; sleeve: string; cuff: string } | null;
  acc?: Accessory | null;
  glasses?: Glasses | null;
  style?: FaceStyle;
  temper?: { lid?: number; mx?: number; roll?: number; brow?: number };
  /** A creature's colours, by part. */
  c?: Record<string, string>;
  /** A creature's extra parts (ears, muzzle, rays). */
  x?: Extras;
  tall?: boolean;
  floats?: boolean;
  scale?: number;
  dy?: number;
  ty?: number;
  post?: string;
  neck?: boolean;
  lashes?: boolean;
  wing?: boolean;
  shadow?: string | null;
  freckles?: string | null;
  lines?: boolean;
  mole?: [number, number] | null;
  noEars?: boolean;
  earring?: { hoop?: boolean; color: string };
  beard?: string;
  stache?: string;
  nose?: string;
  torsoBow?: string;
  torsoBowDark?: string;
}

/**
 * What a body's drawing reads. Which of these a character has goes with its body (a person has skin and hair, a creature its own
 * colours), which the data guarantees and the type does not follow.
 */
export type Drawn = Character & Required<Pick<Character, 'skin' | 'hair' | 'torso' | 'c' | 'x'>>;

export type BodyDraw = (c: Ctx, k: Drawn, p: Pose, o: HeadView, small: boolean) => void;
