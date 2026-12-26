/**
 * TENANT-ONLY. What a question is titled with: its first sentence, or where that is long a cut of it at a clause or a word. Nothing
 * of it is lost: what the title does not say goes under it.
 */

/** A longer first sentence is cut: it would take more than three lines of a phone. */
export const TITLE_CHARS = 110;
/** A clause that ends before this says too little to stand for the question. */
const CLAUSE_CHARS = 40;

/** Words that end in a stop and no sentence, in Italian and English. */
const ABBREVIATIONS = new Set(
  'sig sigra sig.ra dott dott.ssa dr ing avv prof prof.ssa spett geom rag art artt nr es ecc pag cfr tel e.g i.e vs etc mr mrs ms st approx cf'.split(
    ' ',
  ),
);

const count = (text: string, mark: string) => text.split(mark).length - 1;

/** Whether a quotation or a piece of code is still open at the end of `text`. */
const unclosed = (text: string) =>
  count(text, '"') % 2 !== 0 ||
  count(text, '`') % 2 !== 0 ||
  count(text, '“') > count(text, '”') ||
  count(text, '«') > count(text, '»');

/** Where the first sentence of a line ends: a question mark, or a stop before a capital, outside a quotation or code. */
function firstSentence(line: string): string {
  for (const stop of line.matchAll(/\?(?=\s)|[.!](?=\s+["“«'`(]?\p{Lu})/gu)) {
    const sentence = line.slice(0, stop.index + 1);
    const word = /[\p{L}.]*$/u.exec(line.slice(0, stop.index))?.[0].toLowerCase() ?? '';
    if (!unclosed(sentence) && (stop[0] !== '.' || !ABBREVIATIONS.has(word))) {
      return sentence;
    }
  }
  return line;
}

export function headline(line: string): string {
  const sentence = firstSentence(line).replace(/[\s:,;]+$/, '');
  if (sentence.length <= TITLE_CHARS) {
    return sentence;
  }
  const head = sentence.slice(0, TITLE_CHARS);
  const clause = [...head.matchAll(/[,;:](?=\s)|\s(?=\(|[-–] )/g)].pop()?.index ?? 0;
  const cut = clause >= CLAUSE_CHARS ? head.slice(0, clause) : head.replace(/\s+\S*$/, '');
  return `${cut.replace(/[\s.,;:]+$/, '')}…`;
}

/** What is read under `title`: the rest of `whole` where the title is its beginning, else all of it. */
export function under(whole: string, title: string): string | undefined {
  if (!whole.startsWith(title)) {
    return whole;
  }
  return whole.slice(title.length).replace(/^[\s:,;]+/, '') || undefined;
}
