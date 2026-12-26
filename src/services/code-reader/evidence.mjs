// What the readers of a research run were really shown, and whether a claim rests on it. Lines are recorded as they are put in front of
// a model, never as they were fetched: a line that was cut from an answer was not read. Pure.

/** A quoted text shorter than this (without spaces at the ends), or made of punctuation and keywords alone, would match anything. */
export const QUOTE_MIN = 12;
/** The most lines one claim may cite. */
export const CITED_LINES = 60;

const squash = (text) => String(text).replace(/\s+/g, " ").trim();

const KEYWORDS = new Set("abstract and async await break case catch class const constructor continue def default defer delete elif else enum except export extends false final finally for from func function get implements import interface let match mod new nil none not null override package pass private protected public raise readonly return self set static struct super switch this throw throws trait true try type typeof undefined use var void while with yield".split(" "));

/** Whether a quote tells one place from another: long enough, with a name in it. */
export const telling = (quote) => quote.length >= QUOTE_MIN && (quote.match(/[\p{L}_][\p{L}\p{N}_]{2,}/gu) ?? []).some((word) => !KEYWORDS.has(word.toLowerCase()));

export function createEvidence() {
  /** `<repository>\0<path>` -> line number -> its text. */
  const files = new Map();
  const key = (repository, path) => `${repository}\0${path}`;

  /**
   * Where `wanted` stands among the lines read of a file, nearest to line `near`: `{ from, to }`, or null. A quote may run over
   * several lines, but only over lines that follow one another: what was not read is not between them.
   */
  function locate(seen, wanted, near) {
    let best = null;
    const numbers = [...seen.keys()].sort((a, b) => a - b);
    for (let start = 0; start < numbers.length; ) {
      let end = start;
      while (numbers[end + 1] === numbers[end] + 1) end += 1;
      let joined = "";
      /** The offset each line of the run starts at. */
      const starts = [];
      for (let index = start; index <= end; index += 1) {
        const text = squash(seen.get(numbers[index]));
        if (text && joined) joined += " ";
        starts.push(joined.length);
        joined += text;
      }
      const lineAt = (offset) => {
        let index = starts.length - 1;
        while (index > 0 && starts[index] > offset) index -= 1;
        return numbers[start + index];
      };
      for (let at = joined.indexOf(wanted); at !== -1; at = joined.indexOf(wanted, at + 1)) {
        const found = { from: lineAt(at), to: lineAt(at + wanted.length - 1) };
        if (!best || Math.abs(found.from - near) < Math.abs(best.from - near)) best = found;
      }
      start = end + 1;
    }
    return best;
  }

  return {
    see(repository, path, line, text) {
      const id = key(repository, path);
      let seen = files.get(id);
      if (!seen) files.set(id, (seen = new Map()));
      // A search cuts a long line shorter than a reading does: the longer one is kept.
      if (!(seen.get(line)?.length >= text.length)) seen.set(line, text);
    },

    /**
     * `{ from, to, checked }`: checked only when a telling quote stands on the lines the reader itself cited, all of them read. A
     * quote found elsewhere in what was read moves the citation there, unchecked: the reader did not say that. Unchecked too when the
     * cited lines were read and the quote is not there or tells nothing. `null` when neither: the claim rests on nothing.
     */
    check({ repository, path, from, to, quote }) {
      const seen = files.get(key(repository, path));
      if (!seen) return null;
      const first = Number.isInteger(from) && from > 0 ? from : 0;
      const last = first ? Math.min(Number.isInteger(to) && to >= first ? to : first, first + CITED_LINES - 1) : 0;
      let read = first > 0;
      for (let line = first; read && line <= last; line += 1) read = seen.has(line);
      const wanted = squash(quote ?? "");
      if (telling(wanted)) {
        const found = locate(seen, wanted, first || 1);
        if (found) return read && found.from >= first && found.to <= last ? { from: first, to: last, checked: true } : { ...found, checked: false };
      }
      return read ? { from: first, to: last, checked: false } : null;
    },
  };
}
