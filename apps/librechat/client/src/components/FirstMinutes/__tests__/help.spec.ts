import type { CatalogEntry } from '~/components/TenantSettings/connectors/wizard/api';
import type { HelpRow, HelpSources } from '../help';
import { firstQuestion } from '../question';
import { helpRows } from '../help';

const entry = (id: string, kind: string, extra: Partial<CatalogEntry['auth']> = {}) =>
  ({ id, name: id, added: [], auth: { kind, ...extra } }) as unknown as CatalogEntry;

const CATALOG = [
  entry('google-workspace', 'hosted'),
  entry('telegram', 'messaging', { hosted: 'telegram' } as never),
  entry('linear', 'oauth'),
  entry('github', 'key'),
];

const sources = (over: Partial<HelpSources> = {}, state: Record<string, unknown> = {}) =>
  ({
    state: {
      mine: [],
      signIns: [],
      voices: [{ id: 'chat', client: false }],
      may: { supported: true, custom: false },
      capabilities: [],
      config: { servers: [] },
      credentials: [],
      ...state,
    },
    entries: CATALOG,
    google: { enabled: true },
    linked: {
      accounts: [],
      may: { add: { whatsapp: false, telegram: true } },
      telegram: { needsKey: false, canSaveKey: false },
    },
    statuses: {},
    ...over,
  }) as unknown as HelpSources;

const ids = (rows: HelpRow[]) => rows.flatMap((row) => row.products.map((product) => product.id));

it('offers only what this person may connect here and now', () => {
  /* A key is saved with a permission this person lacks; the Google account needs it too. */
  expect(ids(helpRows(sources(), 'it'))).toEqual(['telegram', 'linear']);
  expect(ids(helpRows(sources({}, { ownKeys: true }), 'it'))).toEqual([
    'google-workspace',
    'telegram',
    'linear',
    'github',
  ]);
  /* The installation hosts no Google account, and its Telegram application is not saved. */
  const none = sources(
    {
      google: { enabled: false, reason: 'no' },
      linked: {
        accounts: [],
        may: { add: { whatsapp: false, telegram: true } },
        telegram: { needsKey: true, canSaveKey: false },
      } as never,
    },
    { ownKeys: true },
  );
  expect(ids(helpRows(none, 'it'))).toEqual(['linear', 'github']);
});

it('has no row where there is nothing to connect', () => {
  expect(helpRows(sources({ entries: undefined }, { may: { supported: false } }), 'it')).toEqual(
    [],
  );
  /* A person with no voice of their own that could carry a connector. */
  expect(helpRows(sources({}, { voices: [{ id: 'clienti', client: true }] }), 'it')).toEqual([]);
});

it('offers a shared sign-in to a person who may add nothing, and marks it once signed in', () => {
  const state = {
    may: { supported: false },
    signIns: ['lavoro'],
    config: {
      servers: [
        { name: 'lavoro', title: 'Linear', transport: { url: 'https://mcp.linear.app/mcp' } },
      ],
    },
  };
  const [row] = helpRows(sources({ entries: undefined }, state), 'it');
  expect(row).toMatchObject({ kind: 'work', connected: false });
  expect(row.products[0].action).toEqual({
    type: 'wizard',
    door: 'supported',
    extra: { step: 'check', server: 'lavoro' },
  });
  const signedIn = { lavoro: { authorizationState: 'authorized' } } as never;
  const [done] = helpRows(sources({ entries: undefined, statuses: signedIn }, state), 'it');
  expect(done).toMatchObject({ connected: true, products: [{ action: undefined }] });
});

it('asks the first question by what is connected', () => {
  const row = (kind: HelpRow['kind'], connected = true): HelpRow => ({
    kind,
    connected,
    products: [],
  });
  expect(firstQuestion([row('mail'), row('work')], 9)).toBe('com_welcome_question_mail');
  expect(firstQuestion([row('mail')], 14)).toBe('com_welcome_question_calendar');
  expect(firstQuestion([row('mail', false), row('work')], 9)).toBe('com_welcome_question_waiting');
  expect(firstQuestion([row('messages')], 9)).toBe('com_welcome_question_waiting');
  expect(firstQuestion([row('code', false)], 9)).toBe('com_welcome_question_none');
});
