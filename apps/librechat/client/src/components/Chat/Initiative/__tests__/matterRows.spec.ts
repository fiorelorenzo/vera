import { aboutTitles, chatOf, promptOf, rowOfChecked, rowOfMatter } from '../matterRows';
import { localize as strings } from '../localize.fixture';
import type { MatterRow } from '~/data-provider/Initiative/matters';

const matter: MatterRow = {
  id: 'a',
  voice: 'acme',
  voiceLabel: 'Acme',
  title: 'Call at eleven',
  summary: 'Acme wants the figures.',
  work: [{ kind: 'file', path: 'Vera/2026-03-02-a/figures.xlsx' }],
  sources: [{ kind: 'mail', ref: 'm1' }],
  state: 'waiting',
  note: 'You are in two places at eleven',
  also: [
    {
      id: 'b',
      voice: 'rebase',
      voiceLabel: 'Rebase',
      title: 'Interview at eleven',
      summary: 'The candidate waits.',
      work: [],
      sources: [],
    },
  ],
};
/** The fixture takes any key; the row's own signature names the keys of the English table. */
const localize = strings as Parameters<typeof rowOfMatter>[1];
const act = jest.fn().mockResolvedValue(undefined);

beforeEach(() => act.mockClear());

it('opens a chat of the matter voice by its id, with no word of it in the address', () => {
  const url = new URL(chatOf(matter), 'http://head');
  expect(url.pathname).toBe('/c/new');
  expect([...url.searchParams]).toEqual([
    ['spec', 'acme'],
    ['matter', 'a'],
  ]);
  const prompt = promptOf(matter, localize);
  expect(prompt).toContain('Vera/2026-03-02-a/figures.xlsx');
  expect(prompt).toContain('mail m1');
});

it('records what the person says on every matter of the row, and says why when it cannot', async () => {
  const row = rowOfMatter(matter, localize, act);
  expect(row.actions.map((action) => action.id)).toEqual([
    'open',
    'done',
    'put_off',
    'not_interested',
  ]);
  expect(row.items?.map((item) => item.title)).toEqual(['Interview at eleven']);
  expect(row.actions.slice(1).map((action) => action.said)).toEqual([
    localize('com_ui_matter_said_done'),
    localize('com_ui_matter_said_later'),
    localize('com_ui_matter_said_dismissed'),
  ]);
  await row.actions[2].run({ draft: {} });
  expect(act).toHaveBeenCalledWith(['b', 'a'], 'put_off');
  act.mockRejectedValueOnce(new Error('500'));
  await expect(row.actions[1].run({ draft: {} })).rejects.toThrow(
    localize('com_ui_ask_error_unreachable'),
  );
});

it('makes one quiet line of what was checked, and none when nothing was', () => {
  expect(rowOfChecked([], localize)).toBeNull();
  const row = rowOfChecked(
    [{ id: 'c', voice: 'acme', voiceLabel: 'Acme', title: 'Invoice paid' }],
    localize,
  );
  expect(row).toMatchObject({ state: 'done', items: [{ title: 'Invoice paid', note: 'Acme' }] });
});

it('names the matters the opening line speaks of, those grouped under a row too', () => {
  const line = { text: 'Two places at eleven', about: ['b', 'a'] };
  expect(aboutTitles({ line, rows: [matter], checked: [] })).toBe(
    'Interview at eleven, Call at eleven',
  );
});
