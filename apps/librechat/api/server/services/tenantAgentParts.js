/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * What the first agent's own version (`tenantVera.js`) and a person's own agents (`tenantOwnAgents.js`) are both made of:
 * the look, the way of answering, and how a connector is named to a person.
 */

/** What a sheet holds at most, and what a person has at most. */
const LIMITS = Object.freeze({
  agents: 20,
  connectors: 30,
  /* What one body may ask for, so that the names dropped and sent back are bounded. */
  askedConnectors: 100,
  name: 40,
  description: 160,
  instructions: 8000,
});
/** What a connector may be given, each level holding the one before it. */
const LEVELS = Object.freeze(['read', 'prepare', 'write']);

/** The longest start of `name` within `length`, never half a character. */
function truncate(name, length) {
  let kept = '';
  for (const char of name) {
    if (kept.length + char.length > length) {
      break;
    }
    kept += char;
  }
  return kept.trimEnd();
}

/*
 * The ids a person may choose, as the head draws them (`client/src/components/Face/ids.js`; a spec holds them equal).
 */
const WOMEN = Object.freeze([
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
const MEN = Object.freeze([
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
const CREATURES = Object.freeze([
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

/** Every character: an agent of a person's own takes any of them. */
const LOOK_VALUES = Object.freeze({
  character: Object.freeze([...WOMEN, ...MEN, ...CREATURES]),
  color: Object.freeze(['petrol', 'blue', 'plum', 'coral', 'mustard', 'sage', 'sky', 'graphite']),
  accessory: Object.freeze([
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
  ]),
  glasses: Object.freeze([true, false]),
});

/** Each way of answering, and what the model is told for it. */
const ANSWER_LINES = Object.freeze({
  length: Object.freeze({
    brief: 'Keep your answers short: the answer first, then only what they need in order to act.',
    full: 'Answer in full: the details, the reasons and what follows from them.',
  }),
  tone: Object.freeze({
    warm: 'Use a warm, friendly tone.',
    direct: 'Be direct and matter-of-fact, with no pleasantries.',
  }),
  address: Object.freeze({
    informal:
      'In a language with a formal and an informal "you", use the informal one (in Italian, "tu").',
    formal:
      'In a language with a formal and an informal "you", use the formal one (in Italian, "Lei").',
  }),
});

const ANSWER_VALUES = Object.freeze(
  Object.fromEntries(
    Object.entries(ANSWER_LINES).map(([key, lines]) => [key, Object.freeze(Object.keys(lines))]),
  ),
);

/** Whether `value` may be written as the part `key`; null takes the part back. */
const isLookOrAnswerPart = (values, key, value) =>
  Object.hasOwn(values, key) && (value === null || values[key].includes(value));

/**
 * What `values` holds of the keys of `allowed`, and only values it allows: a record kept from an earlier release, or a hand's,
 * says nothing the head does not know.
 */
function known(values, allowed) {
  const kept = {};
  for (const [key, list] of Object.entries(allowed)) {
    const value = values?.[key];
    if (value != null && list.includes(value)) {
      kept[key] = value;
    }
  }
  return kept;
}

/**
 * A connector as a person reads it: its name, its title and whether the account behind it is theirs.
 * @param {string} name
 * @param {{ title?: string, requiresOAuth?: boolean, customUserVars?: object }} config
 * @param {Record<string, string>} owners the servers that are one person's
 */
function describeConnector(name, config, owners) {
  return {
    name,
    title: config.title || name,
    /* A service each person signs in to, or one only they own, acts as them. */
    mine:
      Object.hasOwn(owners, name) ||
      config.requiresOAuth === true ||
      Object.keys(config.customUserVars ?? {}).length > 0,
  };
}

module.exports = {
  LIMITS,
  LEVELS,
  truncate,
  WOMEN,
  MEN,
  CREATURES,
  LOOK_VALUES,
  ANSWER_LINES,
  ANSWER_VALUES,
  isLookOrAnswerPart,
  known,
  describeConnector,
};
