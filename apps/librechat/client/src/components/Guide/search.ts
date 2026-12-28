import type { GuidePage } from './api';

/** TENANT-ONLY. The guide's search: every word typed has to be in a page's title or text, whatever its case or accents. */
export type GuideHit = { page: GuidePage; snippet: string };

/** Lower case without accents, one character for each of the text's, so that a position found in it is the text's own. */
export function fold(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    out += text[i].normalize('NFD')[0].toLowerCase()[0];
  }
  return out;
}

export function wordsOf(query: string): string[] {
  return fold(query).split(/\s+/).filter(Boolean);
}

/** A page's lines as they are read: no pictures, no link targets, no Markdown marks. */
function linesOf(body: string): string[] {
  return body
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .split('\n')
    .map((line) =>
      line
        .replace(/^(#{1,6}|[-*]|\d+\.)\s+/, '')
        .replace(/\*\*|`/g, '')
        .trim(),
    )
    .filter(Boolean);
}

export function searchGuide(pages: GuidePage[], query: string): GuideHit[] {
  const words = wordsOf(query);
  if (words.length === 0) {
    return [];
  }
  const inTitle: GuideHit[] = [];
  const inText: GuideHit[] = [];
  for (const page of pages) {
    const [, ...lines] = linesOf(page.body);
    const title = fold(page.title);
    const whole = `${title}\n${fold(lines.join('\n'))}`;
    if (!words.every((word) => whole.includes(word))) {
      continue;
    }
    let snippet = '';
    let best = 0;
    for (const line of lines) {
      const folded = fold(line);
      const found = words.filter((word) => folded.includes(word)).length;
      if (found > best) {
        best = found;
        snippet = line;
      }
    }
    (words.some((word) => title.includes(word)) ? inTitle : inText).push({ page, snippet });
  }
  return [...inTitle, ...inText];
}

/** The text cut in the runs that hold a searched word and those that do not, in order. */
export function marked(text: string, words: string[]): Array<{ text: string; hit: boolean }> {
  const folded = fold(text);
  const hits = new Array<boolean>(text.length).fill(false);
  for (const word of words) {
    for (let at = folded.indexOf(word); at !== -1; at = folded.indexOf(word, at + word.length)) {
      hits.fill(true, at, at + word.length);
    }
  }
  const runs: Array<{ text: string; hit: boolean }> = [];
  for (let i = 0; i < text.length; i++) {
    const last = runs[runs.length - 1];
    if (last && last.hit === hits[i]) {
      last.text += text[i];
    } else {
      runs.push({ text: text[i], hit: hits[i] });
    }
  }
  return runs;
}
