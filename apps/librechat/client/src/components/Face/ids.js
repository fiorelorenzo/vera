/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The ids a face is described with: characters by kind, drawing styles, colours, accessories and everything a face can do. A plain
 * module with no import, so the first page can check a voice's look without loading the drawing (`rig/`), and a node test outside
 * the fork can read it.
 */
export const WOMEN = /** @type {const} */ ([
  'bob',
  'rossella',
  'scarlett',
  'carmen',
  'ginevra',
  'bianca',
  'nora',
  'livia',
  'agata',
  'zoe',
  'amira',
  'viola',
  'mei',
  'ines',
  'greta',
  'dalia',
  'priya',
  'aisha',
  'zuri',
  'naomi',
  'marta',
  'luna',
  'kira',
  'tessa',
  'rosa',
  'sole',
  'neve',
]);

export const MEN = /** @type {const} */ ([
  'teo',
  'nico',
  'leo',
  'malik',
  'ugo',
  'kenji',
  'elio',
  'axel',
  'dario',
  'tobia',
  'omar',
  'bruno',
]);

export const CREATURES = /** @type {const} */ ([
  'fox',
  'owl',
  'cat',
  'robot',
  'cloud',
  'bubble',
  'panda',
  'rabbit',
  'bear',
  'lion',
  'tiger',
  'dog',
  'frog',
  'penguin',
  'octopus',
  'dragon',
  'alien',
  'ghost',
  'star',
  'flame',
  'mushroom',
  'cactus',
  'sun',
  'planet',
]);

export const CHARACTER_IDS = /** @type {const} */ ([...WOMEN, ...MEN, ...CREATURES]);

/** The drawing styles (`brand.faceStyle`), one for all the voices of an installation. */
export const FACE_STYLES = /** @type {const} */ (['flat', 'ink', 'mini', 'line', 'duo']);

/** A voice's colour for the clothes and the tint; unset, the character's own. */
export const FACE_COLORS = /** @type {const} */ ([
  'petrol',
  'blue',
  'plum',
  'coral',
  'mustard',
  'sage',
  'sky',
  'graphite',
]);

/** A voice's accessory; `none` takes off the character's own, unset keeps it. */
export const FACE_ACCESSORIES = /** @type {const} */ ([
  'clip',
  'flower',
  'bow',
  'band',
  'beret',
  'cap',
  'headphones',
  'crown',
  'santa',
  'none',
]);

/** Everything a face does: the states of an answer, what the assistant is doing, and reactions. */
export const FACE_EXPRESSIONS = /** @type {const} */ ([
  'idle',
  'listening',
  'thinking',
  'working',
  'waiting',
  'talking',
  'done',
  'sorry',
  'asleep',
  'mail',
  'messages',
  'calendar',
  'documents',
  'numbers',
  'writing',
  'sending',
  'browsing',
  'travelling',
  'drawing',
  'coding',
  'remembering',
  'asking',
  'secret',
  'reminder',
  'music',
  'morning',
  'night',
  'hello',
  'laugh',
  'wink',
  'wow',
  'love',
  'kiss',
  'shy',
  'doubt',
  'dance',
]);

/** @typedef {typeof CHARACTER_IDS[number]} CharacterId */
/** @typedef {typeof CREATURES[number]} CreatureId */
/** @typedef {typeof FACE_STYLES[number]} FaceStyle */
/** @typedef {typeof FACE_COLORS[number]} FaceColor */
/** @typedef {typeof FACE_ACCESSORIES[number]} FaceAccessory */
/** @typedef {typeof FACE_EXPRESSIONS[number]} FaceExpression */
