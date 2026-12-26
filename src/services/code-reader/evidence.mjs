// What the readers of a research run were really shown, and whether a claim rests on it. Lines are recorded as they are put in front of
// a model, never as they were fetched: a line that was cut from an answer was not read. Pure.

/** A quoted text shorter than this (without spaces at the ends) would match anything, so it proves nothing. */
export const QUOTE_MIN = 8;
/** The most lines one claim may cite. */
export const CITED_LINES = 60;

const squash = (text) => String(text).replace(/\s+/g, " ").trim();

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
     * `{ from, to, status }`: `checked` when the quoted text is on lines that were read (the lines are then those where it is),
     * `unquoted` when the cited lines were read but the quote is not there or says nothing. `null` when the lines were never read
     * and the quote is on none that were: the claim rests on nothing.
     */
    check({ repository, path, from, to, quote }) {
      const seen = files.get(key(repository, path));
      if (!seen) return null;
      const first = Number.isInteger(from) && from > 0 ? from : 0;
      const last = first ? Math.min(Number.isInteger(to) && to >= first ? to : first, first + CITED_LINES - 1) : 0;
      let read = first > 0;
      for (let line = first; read && line <= last; line += 1) read = seen.has(line);
      const wanted = squash(quote ?? "");
      if (wanted.length >= QUOTE_MIN) {
        const found = locate(seen, wanted, first || 1);
        // The cited lines stand when the quote is among them; otherwise the claim is cited where its quote really is.
        if (found) return read && found.from >= first && found.to <= last ? { from: first, to: last, status: "checked" } : { ...found, status: "checked" };
      }
      return read ? { from: first, to: last, status: "unquoted" } : null;
    },
  };
}
