import { EMPTY_STAGED, stage } from '../ops';
import type { Account } from '../accounts/types';
import {
  SECTIONS,
  areaFor,
  attentionOf,
  defaultsOf,
  filterCounts,
  isSection,
  matchesFilter,
  modelRows,
  slotsOf,
} from '../models/pool';
import type { AttentionInput } from '../models/pool';
import type { ModelCatalog, ModelCatalogModel } from '../types';

const words = {
  plan: (service: string) => (service === 'claude' ? 'Claude plan' : 'ChatGPT plan'),
  window: (id: string) => (id === '5h' ? '5-hour window' : 'Weekly window'),
  uses: () => 'Vera',
  service: (id: string) =>
    ({
      skills: 'Learned skills',
      research: 'Web research',
      titles: 'Conversation titles',
    })[id] ?? id,
};

const slotWords = {
  chat: 'Normal turns',
  memory: 'Memory',
  browser: 'Browser work',
  reading: 'Reading',
  services: {
    skills: 'Learned skills',
    research: 'Web research',
    titles: 'Conversation titles',
    quickPrompts: 'Quick prompts',
    cards: 'Approval cards',
    writing: 'Writing in your name',
    secondRead: 'Second read',
    initiative: 'Initiative',
  },
};

const config = {
  voices: [
    { id: 'main', label: 'Vera', model: 'claude/opus' },
    { id: 'side', label: 'Side', model: 'claude/haiku' },
  ],
  roles: [
    { name: 'Admins', admin: true, members: [] },
    { name: 'Staff', members: [], models: ['claude/haiku'] },
  ],
  access: { member: {} },
  models: {
    providers: [
      {
        id: 'claude',
        kind: 'anthropic',
        label: 'Claude',
        models: [
          { id: 'opus', label: 'Opus' },
          { id: 'haiku', label: 'Haiku' },
        ],
      },
    ],
    routing: { chat: 'claude/opus', memoryAgent: 'claude/haiku' },
    titles: { language: 'conversation' },
    services: { titles: { model: 'claude/haiku' } },
  },
};

const account = (over: Partial<Account> = {}): Account => ({
  id: 'claude-ada.json',
  service: 'claude',
  label: 'Ada work',
  name: null,
  email: 'ada@example.com',
  state: 'ok',
  addedAt: null,
  mine: false,
  given: false,
  owner: { id: 'u1', name: 'ada@example.com' },
  grants: [{ who: 'ada@example.com', models: ['*'] }],
  windows: [
    { id: '5h', label: '5 hours', utilization: 0.42, resetsAt: null },
    { id: '7d', label: 'Weekly', utilization: 0.82, resetsAt: null },
  ],
  ...over,
});

const keyRow = (ref: string, updatedAt = '2026-10-01T00:00:00.000Z') => ({
  ref,
  set: true,
  updatedAt,
  source: 'vault' as const,
  editable: true,
  reason: null,
  usedBy: [],
});

const input = (over: Partial<AttentionInput> = {}): AttentionInput => ({
  config,
  staged: EMPTY_STAGED,
  credentials: [keyRow('ANTHROPIC_API_KEY')],
  modelTests: undefined,
  catalog: undefined,
  accounts: { proxy: { state: 'up' }, services: ['claude'], accounts: [account()], people: [] },
  alerts: [0.8, 0.95],
  words,
  ...over,
});

describe('the old addresses of the merged areas', () => {
  it('open the Models area, and the ones that were parts of it scroll to their part', () => {
    expect(areaFor('accounts')).toEqual({ id: 'models', section: 'accounts' });
    expect(areaFor('usage')).toEqual({ id: 'models', section: 'spend' });
    // `models` is the area's own id: it opens the area from the top, and scrolls to nothing.
    expect(areaFor('models')).toEqual({ id: 'models' });
    expect(areaFor('people')).toEqual({ id: 'people' });
    expect(areaFor(null)).toEqual({ id: null });
  });

  it.each(['connectors', 'browsers', 'machines'])(
    'open the Connections area on the tab that was ?area=%s',
    (old) => {
      expect(areaFor(old)).toEqual({ id: 'connections', tab: old });
    },
  );

  it('has the Connections area itself open from its first tab, with no tab of its own to scroll to', () => {
    expect(areaFor('connections')).toEqual({ id: 'connections' });
  });

  it('has no part for the model table any more', () => {
    expect(SECTIONS).toEqual(['accounts', 'services', 'spend']);
    expect(isSection('models')).toBe(false);
  });
});

describe('what needs the administrator', () => {
  it('is nothing for a plan account within its limits and given to someone', () => {
    expect(
      attentionOf(
        input({
          accounts: {
            proxy: { state: 'up' },
            services: [],
            accounts: [
              account({ windows: [{ id: '5h', label: '', utilization: 0.1, resetsAt: null }] }),
            ],
          },
        }),
      ),
    ).toEqual([]);
  });

  it("names the account and its window state, never the percentage, and is the installation's threshold that decides", () => {
    const [item] = attentionOf(input());
    expect(item).toMatchObject({
      level: 'warn',
      section: 'accounts',
      key: 'com_tenant_settings_pool_att_account_near',
      values: { name: 'Ada work (Claude plan)', window: 'Weekly window' },
    });
    expect(JSON.stringify(item)).not.toMatch(/\d\d/);
    // With the first alert at 90 the same reading is no longer close to anything.
    expect(attentionOf(input({ alerts: [0.9, 0.99] }))).toEqual([]);
  });

  it('puts an account at its limit before one that is merely near, and says who has none', () => {
    const items = attentionOf(
      input({
        accounts: {
          proxy: { state: 'up' },
          services: [],
          accounts: [
            account({ id: 'a' }),
            account({
              id: 'b',
              label: 'Full',
              grants: [],
              windows: [{ id: '5h', label: '', utilization: 0.99, resetsAt: null }],
            }),
          ],
        },
      }),
    );
    expect(items.map((item) => item.key)).toEqual([
      'com_tenant_settings_pool_att_account_limit',
      'com_tenant_settings_pool_att_account_near',
      'com_tenant_settings_pool_att_account_nobody',
    ]);
    expect(items[0].level).toBe('error');
  });

  it('says an account signed out, a broken one and a proxy that does not answer', () => {
    const items = attentionOf(
      input({
        accounts: {
          proxy: { state: 'down' },
          services: [],
          accounts: [account({ state: 'expired' }), account({ id: 'x', state: 'error' })],
        },
      }),
    );
    expect(items.map((item) => item.key)).toEqual([
      'com_tenant_settings_pool_att_proxy_down',
      'com_tenant_settings_pool_att_account_error',
      'com_tenant_settings_pool_att_account_expired',
    ]);
  });

  it('says a key is missing or failed its last test, unless the key changed since', () => {
    const keyed = {
      ...config,
      models: {
        ...config.models,
        providers: [
          ...config.models.providers,
          {
            id: 'box',
            kind: 'openai-compatible',
            label: 'Box',
            credential: 'CONN_BOX_KEY',
            baseURL: 'https://x.example/v1',
            grants: [{ who: 'ada@example.com', models: ['*'] }],
            models: [{ id: 'm', label: 'M' }],
          },
        ],
      },
    };
    const missing = attentionOf(
      input({
        config: keyed,
        accounts: undefined,
        credentials: [keyRow('ANTHROPIC_API_KEY')],
        modelTests: {},
      }),
    );
    expect(missing.map((item) => item.key)).toContain('com_tenant_settings_pool_att_key_missing');

    const rows = [keyRow('ANTHROPIC_API_KEY'), keyRow('CONN_BOX_KEY')];
    const failed = attentionOf(
      input({
        config: keyed,
        accounts: undefined,
        credentials: rows,
        modelTests: { box: { at: '2026-10-02T00:00:00.000Z', ok: false, code: 'auth' } },
      }),
    );
    expect(failed.map((item) => item.key)).toEqual(['com_tenant_settings_pool_att_key_failed']);
    const renewed = attentionOf(
      input({
        config: keyed,
        accounts: undefined,
        credentials: [rows[0], keyRow('CONN_BOX_KEY', '2026-10-03T00:00:00.000Z')],
        modelTests: { box: { at: '2026-10-02T00:00:00.000Z', ok: false, code: 'auth' } },
      }),
    );
    expect(renewed).toEqual([]);
  });

  it('says a key given to nobody: no grant on it and no role list naming one of its models', () => {
    const nobody = (over: Record<string, unknown>) => ({
      ...config,
      ...over,
      models: {
        ...config.models,
        providers: [
          {
            id: 'box',
            kind: 'openai-compatible',
            label: 'Box',
            credential: 'CONN_BOX_KEY',
            baseURL: 'https://x.example/v1',
            models: [{ id: 'm', label: 'M' }],
          },
        ],
      },
    });
    const rows = [keyRow('CONN_BOX_KEY')];
    const ask = (config: Record<string, unknown>, staged = EMPTY_STAGED) =>
      attentionOf(input({ config, staged, accounts: undefined, credentials: rows }));
    const none = ask(nobody({ roles: [{ name: 'Admins', admin: true, members: [] }] }));
    expect(none).toEqual([
      expect.objectContaining({
        id: 'key:box:nobody',
        level: 'warn',
        section: 'accounts',
        key: 'com_tenant_settings_pool_att_key_nobody',
        values: { name: 'Box' },
      }),
    ]);
    // A role's list that names one of its models is a grant of it, and so is the member list.
    expect(ask(nobody({ roles: [{ name: 'Staff', members: [], models: ['box/m'] }] }))).toEqual([]);
    expect(ask(nobody({ roles: [], access: { member: { models: ['box/m'] } } }))).toEqual([]);
    // So is a grant on the key itself, saved or still staged.
    const granted = nobody({ roles: [] });
    (granted.models.providers[0] as Record<string, unknown>).grants = [
      { who: 'ada@example.com', models: ['*'] },
    ];
    expect(ask(granted)).toEqual([]);
    const bare = nobody({ roles: [] });
    const staged = stage(
      EMPTY_STAGED,
      bare,
      ['models', 'providers', 0, 'grants'],
      [{ who: 'role:member', models: ['*'] }],
    );
    expect(ask(bare, staged)).toEqual([]);
  });

  it('says a retired model something still uses, and a provider whose list could not be read', () => {
    const catalog = {
      providers: [
        {
          id: 'claude',
          label: 'Claude',
          kind: 'anthropic',
          listable: true,
          checkedAt: '2026-10-25T00:00:00.000Z',
          ok: false,
          code: 'auth',
          counts: { enabled: 2, new: 0, available: 0, hidden: 0, retired: 1 },
          models: [],
        },
      ],
      retired: [
        {
          provider: 'claude',
          id: 'opus',
          ref: 'claude/opus',
          label: 'Opus',
          goneAt: '2026-10-24T00:00:00.000Z',
          uses: [{ kind: 'service' as const, id: 'titles' as const }],
        },
        {
          provider: 'claude',
          id: 'old',
          ref: 'claude/old',
          label: 'Old',
          goneAt: '2026-10-24T00:00:00.000Z',
          uses: [],
        },
      ],
    } satisfies ModelCatalog;
    const items = attentionOf(input({ accounts: undefined, catalog }));
    expect(items.map((item) => item.key)).toEqual([
      'com_tenant_settings_pool_att_model_retired',
      'com_tenant_settings_pool_att_read_failed',
    ]);
    expect(items[0].values).toEqual({ model: 'Opus', names: 'Vera' });
    expect(items.map((item) => item.section)).toEqual(['accounts', 'accounts']);
  });

  describe('a service on a plan', () => {
    const plan = {
      ...config,
      models: {
        ...config.models,
        providers: [
          ...config.models.providers,
          {
            id: 'plan',
            kind: 'subscription',
            service: 'claude',
            label: 'Plan',
            models: [{ id: 'p', label: 'P' }],
          },
        ],
        services: { research: { model: 'plan/p' } },
      },
    };
    const job = (id: 'research' | 'skills') => ({
      id,
      kind: id,
      group: 'alone',
      help: '',
      holder: id,
      path: ['models', 'services', id, 'model'],
      fallback: null,
    });
    const read = (who: string[]) => ({
      proxy: { state: 'up' as const },
      services: [],
      accounts: [account({ id: 'plan-a', grants: who.map((w) => ({ who: w, models: ['*'] })) })],
      people: ['ada@example.com'],
      serviceHolders: ['service:skills', 'service:research'],
    });
    /** The strip for `config` over `accounts`, with the thresholds out of the way so only the services speak. */
    const strip = (over: Partial<AttentionInput>) =>
      attentionOf(
        input({
          jobs: [job('research'), job('skills')],
          config: plan,
          credentials: [keyRow('ANTHROPIC_API_KEY')],
          alerts: [0.99, 1],
          accounts: read(['ada@example.com']),
          ...over,
        }),
      );

    it('is on the strip while no account is given to it, with the service named', () => {
      const items = strip({});
      expect(items.map((item) => item.id)).toEqual(['service:research:account']);
      expect(items[0]).toMatchObject({
        level: 'warn',
        section: 'accounts',
        key: 'com_tenant_settings_pool_att_service_no_account',
        values: { name: 'Web research' },
      });
    });

    it('is not on the strip once an account is given to it', () => {
      expect(strip({ accounts: read(['ada@example.com', 'service:research']) })).toEqual([]);
    });

    it('is not on the strip when the account given to it is of the other plan', () => {
      const other = read(['service:research']);
      other.accounts = [
        account({
          id: 'gpt-a',
          service: 'codex',
          grants: [{ who: 'service:research', models: ['*'] }],
        }),
      ];
      expect(strip({ accounts: other }).map((item) => item.id)).toEqual([
        'service:research:account',
      ]);
    });

    it('is not judged while the accounts are unread, the proxy is down, or the caller cannot see who has an account', () => {
      expect(strip({ accounts: undefined })).toEqual([]);
      expect(
        strip({ accounts: { ...read(['ada@example.com']), proxy: { state: 'down' } } }),
      ).toEqual([expect.objectContaining({ id: 'proxy:down' })]);
      const { people: _people, ...member } = read(['ada@example.com']);
      expect(strip({ accounts: member })).toEqual([]);
    });

    it('is not on the strip for a service on an API key, or one with no model', () => {
      expect(attentionOf(input({ alerts: [0.99, 1] }))).toEqual([]);
      expect(strip({ config: { ...plan, models: { ...plan.models, services: {} } } })).toEqual([]);
    });

    it('reads the staged model: one chosen and not saved yet is judged, one switched off is not', () => {
      const free = { ...plan, models: { ...plan.models, services: {} } };
      const staged = stage(EMPTY_STAGED, free, ['models', 'services', 'skills', 'model'], 'plan/p');
      expect(strip({ config: free, staged }).map((item) => item.id)).toEqual([
        'service:skills:account',
      ]);
      const off = stage(EMPTY_STAGED, plan, ['models', 'services', 'research', 'model'], undefined);
      expect(strip({ staged: off })).toEqual([]);
    });

    it('is never asked for an account when it is the titles: the person whose chat it is pays', () => {
      const titles = {
        ...plan,
        models: { ...plan.models, services: { titles: { model: 'plan/p' } } },
      };
      expect(strip({ config: titles })).toEqual([]);
    });
  });
});

describe('the model rows', () => {
  const row = (id: string, over: Partial<ModelCatalogModel> = {}): ModelCatalogModel => ({
    id,
    label: id,
    enabled: false,
    upstream: 'listed',
    new: false,
    hidden: false,
    retired: false,
    uses: [],
    givenTo: [],
    ...over,
  });
  const catalog: ModelCatalog = {
    providers: [
      {
        id: 'claude',
        label: 'Claude',
        kind: 'anthropic',
        listable: true,
        checkedAt: null,
        ok: null,
        counts: { enabled: 2, new: 1, available: 1, hidden: 1, retired: 0 },
        models: [
          row('opus', { enabled: true }),
          row('haiku', { enabled: true }),
          row('fresh', { new: true }),
          row('plain'),
          row('gone', { hidden: true }),
        ],
      },
    ],
    retired: [],
  };

  it('are every model of the catalog, with the staged edits over them', () => {
    const rows = modelRows(config, EMPTY_STAGED, catalog);
    expect(rows.map((r) => [r.id, r.state])).toEqual([
      ['opus', 'enabled'],
      ['haiku', 'enabled'],
      ['fresh', 'new'],
      ['plain', 'available'],
      ['gone', 'hidden'],
    ]);
    const staged = stage(
      EMPTY_STAGED,
      config,
      ['models', 'providers', 0, 'models'],
      [
        { id: 'opus', label: 'Opus' },
        { id: 'fresh', label: 'fresh' },
      ],
    );
    expect(modelRows(config, staged, catalog).map((r) => [r.id, r.state])).toEqual([
      ['opus', 'enabled'],
      ['haiku', 'staged_off'],
      ['fresh', 'staged_on'],
      ['plain', 'available'],
      ['gone', 'hidden'],
    ]);
  });

  it('fall back to the enabled models of the file when the service sends no catalog', () => {
    expect(modelRows(config, EMPTY_STAGED, undefined).map((r) => r.ref)).toEqual([
      'claude/opus',
      'claude/haiku',
    ]);
  });

  it('are filtered by what a person is looking for, hidden ones apart', () => {
    const rows = modelRows(config, EMPTY_STAGED, catalog);
    expect(filterCounts(rows)).toEqual({ all: 4, offered: 2, new: 1, off: 2, hidden: 1 });
    expect(rows.filter((r) => matchesFilter('hidden', r)).map((r) => r.id)).toEqual(['gone']);
  });
});

describe('what a model is the default of', () => {
  it('reads the voices and the uses from the file, and a staged change over them', () => {
    const slots = slotsOf(config, EMPTY_STAGED, 'en', slotWords);
    expect(defaultsOf(slots, 'claude/opus').map((s) => s.label)).toEqual(['Vera', 'Normal turns']);
    expect(defaultsOf(slots, 'claude/haiku').map((s) => s.label)).toEqual([
      'Side',
      'Memory',
      'Conversation titles',
      'Quick prompts',
      'Approval cards',
    ]);
    const staged = stage(EMPTY_STAGED, config, ['voices', 1, 'model'], 'claude/opus');
    const next = slotsOf(config, staged, 'en', slotWords);
    expect(defaultsOf(next, 'claude/opus').map((s) => s.label)).toEqual([
      'Vera',
      'Side',
      'Normal turns',
    ]);
  });

  it('lists a service only where it has a model to run on, chosen or default', () => {
    const slots = slotsOf(config, EMPTY_STAGED, 'en', slotWords);
    expect(slots.map((s) => s.id)).toEqual([
      'voice:main',
      'voice:side',
      'chat',
      'memory',
      'service:titles',
      'service:quickPrompts',
      'service:cards',
    ]);
    const jobs = [
      {
        id: 'research',
        kind: 'research',
        group: 'alone',
        help: '',
        path: ['models', 'services', 'research', 'model'],
        fallback: 'claude/haiku',
      },
    ];
    const withDefault = slotsOf(config, EMPTY_STAGED, 'en', slotWords, jobs);
    expect(withDefault.find((s) => s.id === 'service:research')).toMatchObject({
      kind: 'service',
      serviceId: 'research',
      path: ['models', 'services', 'research', 'model'],
      ref: 'claude/haiku',
      chosen: false,
    });
    expect(withDefault.find((s) => s.id === 'service:titles')).toMatchObject({ chosen: true });
  });

  it('reads a service back on its default in the staged edits as no chosen model', () => {
    const back = stage(EMPTY_STAGED, config, ['models', 'services', 'titles', 'model'], undefined);
    const slots = slotsOf(config, back, 'en', slotWords);
    expect(slots.map((s) => s.id)).not.toContain('service:titles');
  });
});
