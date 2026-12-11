/**
 * Memory text is data a model wrote from whatever it was handed, so it is shown as text and only
 * as text. Control, bidi, zero-width and format characters are replaced by a space (a newline
 * stays) so a word cannot be glued together or reordered to hide what is between its halves.
 * The zero-width joiner and non-joiner stay: Persian, Indic scripts and emoji sequences need them.
 */
const INVISIBLE =
  // eslint-disable-next-line no-control-regex, no-misleading-character-class
  /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFC]/g;

/** Astral characters that draw nothing: musical formatting, language tags, variation selectors. */
// eslint-disable-next-line no-misleading-character-class
const INVISIBLE_ASTRAL = /[\u{1D173}-\u{1D17A}\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

export function cleanMemoryText(value: string): string {
  return value
    .replace(INVISIBLE, ' ')
    .replace(INVISIBLE_ASTRAL, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The first eight characters of an id: enough to tell two notes apart, short enough for a line. */
export function shortId(id: string): string {
  return cleanMemoryText(id).slice(0, 8);
}
