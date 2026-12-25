// The faces a voice can wear, as data: who exists, of which kind, and the values a `character` avatar may carry. `tenant.mjs`
// validates a tenant file against these and `face-config.mjs` hands the choice to the head, which draws the face from its own
// copy of the drawing (it cannot import from here: the fork builds from its own directory). The ids are the contract between
// the two, so an id is never renamed or removed without a tenant file that names it failing to load.

const WOMEN = [
  "bob", "rossella", "scarlett", "carmen", "ginevra", "bianca", "nora", "livia", "agata", "zoe", "amira", "viola", "mei", "ines",
  "greta", "dalia", "priya", "aisha", "zuri", "naomi", "marta", "luna", "kira", "tessa", "rosa", "sole", "neve",
];
const MEN = ["teo", "nico", "leo", "malik", "ugo", "kenji", "elio", "axel", "dario", "tobia", "omar", "bruno"];
const CREATURES = [
  "fox", "owl", "cat", "robot", "cloud", "bubble", "panda", "rabbit", "bear", "lion", "tiger", "dog", "frog", "penguin", "octopus",
  "dragon", "alien", "ghost", "star", "flame", "mushroom", "cactus", "sun", "planet",
];

/** Every character as `{ id, kind }`, `kind` one of `woman`, `man`, `creature`. */
export const CHARACTERS = Object.freeze(
  [["woman", WOMEN], ["man", MEN], ["creature", CREATURES]].flatMap(([kind, ids]) => ids.map((id) => Object.freeze({ id, kind }))),
);

export const CHARACTER_IDS = Object.freeze(CHARACTERS.map(({ id }) => id));

/** The only characters the root voice (the one a new chat opens on) may wear. */
export const ROOT_CHARACTER_IDS = Object.freeze(CHARACTERS.filter(({ kind }) => kind === "woman").map(({ id }) => id));

/** What the root voice wears when its avatar names no character. */
export const ROOT_DEFAULT_CHARACTER = "bob";

/** How every face of a tenant is drawn (`brand.faceStyle`); the first is the default. */
export const FACE_STYLES = Object.freeze(["flat", "ink", "mini", "line", "duo"]);

/** The colour of a character's clothes or tint; unset is the character's own. */
export const CHARACTER_COLORS = Object.freeze(["petrol", "blue", "plum", "coral", "mustard", "sage", "sky", "graphite"]);

/** What a character wears on top; `none` takes off its own, unset leaves it. */
export const CHARACTER_ACCESSORIES = Object.freeze(["clip", "flower", "bow", "band", "beret", "cap", "headphones", "crown", "santa", "none"]);
