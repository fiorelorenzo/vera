/**
 * TENANT-ONLY. What a question is titled with: its first sentence, or where that is long a cut of it at a clause or a word. Nothing
 * of it is lost: what the title does not say goes under it.
 */

/** A longer first sentence is cut: it would take more than three lines of a phone. */
export const TITLE_CHARS = 110;
/** A clause that ends before this says too little to stand for the question. */
const CLAUSE_CHARS = 40;

/** Where the first sentence of a line ends: a question mark, or a stop before a capital, outside a quotation. */
function firstSentence(line: string): string {
  for (const stop of line.matchAll(/\?(?=\s)|[.!](?=\s+["“«'`(]?\p{Lu})/gu)) {
    const sentence = line.slice(0, stop.index + 1);
    if ((sentence.split('"').length - 1) % 2 === 0) {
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
