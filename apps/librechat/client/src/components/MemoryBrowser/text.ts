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

/** A memory's text taken apart: its sentence, and the facts the memory model writes after it, each as written. */
export type MemoryParts = {
  sentence: string;
  when?: string;
  where?: string;
  involving?: string;
  /** Why it matters: the last part, which carries no label. */
  why?: string;
};

const BAR = ' | ';
const LABELS = ['When:', 'Where:', 'Involving:'];
/** The server cuts a snippet or a suggestion at this many code units, one less where the cut would halve a character. */
const SERVER_CUT = 199;
const LABELLED = /^(When|Where|Involving):\s+(\S[\s\S]*)$/;

/**
 * `sentence | When: … | Where: … | Involving: … | why` taken apart. Only a text with at least one of those three labels after a bar is split,
 * since a person's own sentence may hold a bar. No word is ever dropped: what is not recognised (a bar inside the sentence, a label written
 * twice) stays in the sentence as it was.
 */
export function splitMemoryText(value: string): MemoryParts {
  let clean = cleanMemoryText(value);
  /** A text the server cut inside the tail ends in a bar, or in the start of a label: that unfinished end says nothing. */
  const bar = clean.lastIndexOf(' |');
  if (value.length >= SERVER_CUT && bar > 0) {
    const end = clean.slice(bar + 2).trim();
    if (LABELS.some((label) => label.startsWith(end))) clean = clean.slice(0, bar).trim();
  }
  const [first, ...rest] = clean.split(BAR);
  const parts: MemoryParts = { sentence: clean };
  const kept = [first];
  let labelled = false;
  rest.forEach((segment, at) => {
    const found = LABELLED.exec(segment.trim());
    const name = found?.[1].toLowerCase() as 'when' | 'where' | 'involving' | undefined;
    if (found && name && parts[name] === undefined) {
      parts[name] = found[2];
      labelled = true;
    } else if (!found && labelled && at === rest.length - 1) {
      parts.why = segment.trim();
    } else {
      kept.push(segment);
    }
  });
  if (labelled) {
    parts.sentence = kept.join(BAR).trim();
  }
  return parts;
}

/**
 * The text's own "When", where it says more than the day the record already holds: a range, "as of …", words, or another day. `undefined`
 * when there is none, or when it is that same day written out.
 */
export function whenBeyond(when: string | undefined, at: string | null): string | undefined {
  if (when === undefined || at == null) return when;
  /** The day as the person reads it beside this: the record's moment in local time. */
  const day = new Date(at);
  const local = [day.getFullYear(), day.getMonth() + 1, day.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
  return when !== local ? when : undefined;
}

/** The first eight characters of an id: enough to tell two notes apart, short enough for a line. */
export function shortId(id: string): string {
  return cleanMemoryText(id).slice(0, 8);
}
