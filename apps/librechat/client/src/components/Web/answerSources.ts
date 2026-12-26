import { ContentTypes } from 'librechat-data-provider';
import { getCleanDomain } from '@librechat/chat/components';
import type { SearchResultData, TMessageContentParts } from 'librechat-data-provider';
import type * as t from './types';
import { STANDALONE_PATTERN } from '~/utils/citations';

/** A citation as the text carries it: the turn of the search, the kind of result and its place in that kind. */
export type CitationRef = { turn: number; refType: string; index: number };

/** The list of `SearchResultData` a citation's kind names (`search` reads `organic`, `news` reads `topStories`, `image` reads `images`). */
const FIELD_OF_TYPE: Record<string, string> = {
  search: 'organic',
  ref: 'references',
  news: 'topStories',
  file: 'references',
  image: 'images',
  video: 'videos',
};

const fieldOf = (refType: string): string => FIELD_OF_TYPE[refType.toLowerCase()] ?? refType;

/** One identity for a citation, whatever case or alias its kind was written in. */
export const citationKey = ({ turn, refType, index }: CitationRef): string =>
  `${turn}:${fieldOf(refType)}:${index}`;

/** The source a citation points at in the message's search results, shaped as the citation components read it. */
export function resolveCitation(
  searchResults: Record<string, SearchResultData> | undefined,
  { turn, refType, index }: CitationRef,
): (t.Citation & t.Reference & { link: string }) | undefined {
  const source = (
    searchResults?.[turn] as unknown as Record<string, Array<Record<string, unknown>>> | undefined
  )?.[fieldOf(refType)]?.[index];
  if (source == null) {
    return undefined;
  }
  return {
    ...source,
    turn,
    refType: refType.toLowerCase(),
    index,
    link: (source.link as string | undefined) ?? '',
    title: (source.title as string | undefined) ?? '',
    snippet: (source['snippet'] as string | undefined) ?? '',
    attribution: (source.attribution as string | undefined) ?? '',
  };
}

/** One web source of an answer, numbered in the order the text first cites it. */
export type NumberedSource = {
  n: number;
  link: string;
  title: string;
  domain: string;
  snippet: string;
  /** Every citation of the text that points at this source (a source can be cited from several search turns). */
  keys: string[];
};

export type AnswerSources = {
  sources: NumberedSource[];
  /** The number of the source a citation points at, or undefined when it is not a numbered web source. */
  numberOf: (ref: CitationRef) => number | undefined;
};

/** The text of every text part of an answer, in order: the places its citations are written. */
export function textsOf(content: Array<TMessageContentParts | undefined> | undefined): string[] {
  const texts: string[] = [];
  for (const part of content ?? []) {
    if (part?.type !== ContentTypes.TEXT) {
      continue;
    }
    const text = typeof part.text === 'string' ? part.text : part.text?.value;
    if (text) {
      texts.push(text);
    }
  }
  return texts;
}

/**
 * The web sources an answer cites, numbered 1, 2, 3 in the order its text first cites them, one number per link. A citation of a file
 * (`file`) or one the search results do not hold has no number: files keep the pill they had, and an unresolved one draws nothing.
 */
export function numberSources(
  texts: string[],
  searchResults: Record<string, SearchResultData> | undefined,
): AnswerSources {
  const byLink = new Map<string, NumberedSource>();
  const byKey = new Map<string, number>();
  for (const text of texts) {
    const pattern = new RegExp(STANDALONE_PATTERN.source, 'g');
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const ref = { turn: Number(match[1]), refType: match[2], index: Number(match[3]) };
      if (ref.refType === 'file') {
        continue;
      }
      const resolved = resolveCitation(searchResults, ref);
      if (resolved == null || resolved.link === '') {
        continue;
      }
      const key = citationKey(ref);
      let source = byLink.get(resolved.link);
      if (source == null) {
        source = {
          n: byLink.size + 1,
          link: resolved.link,
          title: resolved.title,
          domain: getCleanDomain(resolved.link),
          snippet: resolved.snippet,
          keys: [],
        };
        byLink.set(resolved.link, source);
      }
      if (!source.keys.includes(key)) {
        source.keys.push(key);
      }
      byKey.set(key, source.n);
    }
  }
  return {
    sources: [...byLink.values()],
    numberOf: (ref) => byKey.get(citationKey(ref)),
  };
}
