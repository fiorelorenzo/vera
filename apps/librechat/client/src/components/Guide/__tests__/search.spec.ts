import { marked, searchGuide } from '../search';
import type { GuidePage } from '../api';

const page = (id: string, title: string, text: string): GuidePage => ({
  id,
  door: 'use',
  title,
  body: `# ${title}\n\n${text}\n`,
});

const PAGES = [
  page('use/a', 'Lingua e accesso', '- **Password**: premi [Password dimenticata?](x.md).'),
  page('use/b', 'Browser e password', 'Vera può chiedere la password a te.'),
  page('use/c', 'La memoria', 'Ciò che ricorda.'),
];

describe('the search of the guide', () => {
  it('puts the pages that say it in their title first, with the line that holds it', () => {
    expect(searchGuide(PAGES, 'PASSWORD').map((hit) => [hit.page.id, hit.snippet])).toEqual([
      ['use/b', 'Vera può chiedere la password a te.'],
      ['use/a', 'Password: premi Password dimenticata?.'],
    ]);
  });

  it('asks every word, without minding accents, and never matches a link’s address', () => {
    expect(searchGuide(PAGES, 'cio ricorda').map((hit) => hit.page.id)).toEqual(['use/c']);
    expect(searchGuide(PAGES, 'password memoria')).toEqual([]);
    expect(searchGuide(PAGES, 'x.md')).toEqual([]);
  });

  it('marks the words where they are in the text as written', () => {
    expect(marked('Ciò che può', ['cio', 'puo'])).toEqual([
      { text: 'Ciò', hit: true },
      { text: ' che ', hit: false },
      { text: 'può', hit: true },
    ]);
  });
});
