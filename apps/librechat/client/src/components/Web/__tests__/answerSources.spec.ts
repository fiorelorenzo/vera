import { ContentTypes } from 'librechat-data-provider';
import type { SearchResultData, TMessageContentParts } from 'librechat-data-provider';
import { numberSources, resolveCitation, textsOf } from '../answerSources';

const results = {
  '0': {
    organic: [
      { link: 'https://www.garanteprivacy.it/a', title: 'Linee guida', snippet: 'Dati sanitari' },
      { link: 'https://salute.gov.it/b', title: 'Conservazione' },
      { link: 'https://eur-lex.europa.eu/c', title: 'Regolamento (UE) 2016/679' },
    ],
    topStories: [{ link: 'https://news.example.com/d', title: 'Notizia' }],
  },
  '1': { organic: [{ link: 'https://salute.gov.it/b', title: 'Conservazione' }] },
} as unknown as Record<string, SearchResultData>;

const cite = (turn: number, type: string, index: number) => `\\ue202turn${turn}${type}${index}`;

describe('numberSources', () => {
  it('numbers the sources in the order the text first cites them, not the order of the results', () => {
    const text = `Primo.${cite(0, 'search', 2)} Secondo.${cite(0, 'search', 0)} Terzo.${cite(0, 'news', 0)}`;
    const { sources, numberOf } = numberSources([text], results);

    expect(sources.map((s) => [s.n, s.domain])).toEqual([
      [1, 'eur-lex.europa.eu'],
      [2, 'garanteprivacy.it'],
      [3, 'news.example.com'],
    ]);
    expect(sources[1]).toMatchObject({ title: 'Linee guida', snippet: 'Dati sanitari' });
    expect(numberOf({ turn: 0, refType: 'search', index: 2 })).toBe(1);
    expect(numberOf({ turn: 0, refType: 'SEARCH', index: 0 })).toBe(2);
  });

  it('gives one number to a source cited twice, even from another search turn or in a group', () => {
    const text = `A.${cite(0, 'search', 1)} B.\\ue200${cite(1, 'search', 0)}${cite(0, 'search', 0)}\\ue201`;
    const { sources, numberOf } = numberSources([text], results);

    expect(sources.map((s) => s.domain)).toEqual(['salute.gov.it', 'garanteprivacy.it']);
    expect(sources[0].keys).toEqual(['0:organic:1', '1:organic:0']);
    expect(numberOf({ turn: 1, refType: 'search', index: 0 })).toBe(1);
    expect(numberOf({ turn: 0, refType: 'search', index: 0 })).toBe(2);
  });

  it('numbers across the text parts of the answer, in order', () => {
    const { sources } = numberSources(
      [`A.${cite(0, 'search', 1)}`, `B.${cite(0, 'search', 0)}`],
      results,
    );
    expect(sources.map((s) => s.n)).toEqual([1, 2]);
    expect(sources[0].domain).toBe('salute.gov.it');
  });

  it('numbers nothing for an answer with no citation, a file, or a source the search does not hold', () => {
    expect(numberSources(['Nessuna fonte.'], results).sources).toEqual([]);
    const text = `File.${cite(0, 'file', 0)} Lost.${cite(5, 'search', 0)} Beyond.${cite(0, 'search', 9)}`;
    const { sources, numberOf } = numberSources([text], results);
    expect(sources).toEqual([]);
    expect(numberOf({ turn: 5, refType: 'search', index: 0 })).toBeUndefined();
    expect(numberSources([text], undefined).sources).toEqual([]);
  });

  it('reads the citation written as the private-use characters too', () => {
    const { sources } = numberSources(['Fatto.\ue202turn0search1'], results);
    expect(sources).toHaveLength(1);
  });
});

describe('resolveCitation', () => {
  it('reads a kind by its alias and defaults the fields a result may lack', () => {
    expect(resolveCitation(results, { turn: 0, refType: 'news', index: 0 })).toMatchObject({
      link: 'https://news.example.com/d',
      refType: 'news',
      snippet: '',
      attribution: '',
    });
    expect(resolveCitation(results, { turn: 0, refType: 'search', index: 9 })).toBeUndefined();
  });
});

describe('textsOf', () => {
  it('keeps the text of the text parts only, whichever shape carries it', () => {
    const content = [
      { type: ContentTypes.TEXT, text: 'uno' },
      { type: ContentTypes.TEXT, text: { value: 'due' } },
      { type: ContentTypes.THINK, think: 'non qui' },
      undefined,
      { type: ContentTypes.TEXT, text: '' },
    ] as unknown as Array<TMessageContentParts | undefined>;
    expect(textsOf(content)).toEqual(['uno', 'due']);
  });
});
