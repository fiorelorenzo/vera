import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import Models from '../areas/Models';
import { EMPTY_STAGED, stage } from '../ops';
import type { Staged } from '../ops';
import type { AccountsAnswer } from '../accounts/types';
import type { SettingsState } from '../types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const plural =
        typeof values?.count === 'number'
          ? strings[`${key}_${values.count === 1 ? 'one' : 'other'}`]
          : undefined;
      return (plural ?? strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      );
    },
  };
});

let mockProxyEnabled = true;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { subscriptionProxyEnabled: mockProxyEnabled } }),
}));

type Query<T> = { isLoading: boolean; isError: boolean; data?: T; refetch: () => void };
let mockAccounts: Query<AccountsAnswer>;
let mockWindows: Query<unknown>;
const mockGive = jest.fn();
jest.mock('../accounts/useAccounts', () => ({
  ...jest.requireActual('../accounts/useAccounts'),
  useAccounts: () => mockAccounts,
  useAccountAccess: () => ({
    mutate: mockGive,
    mutateAsync: mockGive,
    isLoading: false,
    error: null,
  }),
  useRemoveAccount: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
}));
jest.mock('../usage/useUsage', () => ({
  useUsageWindows: () => mockWindows,
  useUsageReport: () => ({
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
    data: {
      from: '2026-10-01',
      to: '2026-10-26',
      groupBy: 'person',
      scope: 'all',
      currency: 'USD',
      groups: [
        {
          key: 'u1',
          label: 'Ada',
          tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
          costUsd: 4.2,
          subscriptionCostUsd: 0,
          billableCostUsd: 4.2,
          agentCostUsd: 0,
          agentSubscriptionCostUsd: 0,
          subscription: false,
          rows: 3,
        },
        {
          key: 'u2',
          label: 'Luca',
          tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
          costUsd: 1.1,
          subscriptionCostUsd: 0,
          billableCostUsd: 1.1,
          agentCostUsd: 0,
          agentSubscriptionCostUsd: 0,
          subscription: false,
          rows: 1,
        },
      ],
      totals: {
        tokens: { input: 1100, output: 550, cacheRead: 0, cacheWrite: 0 },
        costUsd: 5.3,
        subscriptionCostUsd: 0,
        billableCostUsd: 5.3,
        agentCostUsd: 0,
        agentSubscriptionCostUsd: 0,
        subscription: false,
        rows: 4,
      },
    },
  }),
}));
jest.mock('../models/AddDialog', () => ({
  AddDialog: (p: { initialPlan?: string; blocked: boolean; proxy: string }) => (
    <div role="dialog" aria-label="Add dialog" data-plan={p.initialPlan} data-blocked={p.blocked} />
  ),
}));
jest.mock('../useTenantSettings', () => ({
  useSaveChange: () => ({ mutate: jest.fn(), isLoading: false, error: null, reset: jest.fn() }),
  useTestModel: () => ({ mutate: jest.fn(), isLoading: false, reset: jest.fn() }),
  useRefreshModels: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  useCatalogAction: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  problemText: (error: { message?: string } | null) => error?.message ?? '',
}));

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

const everyModel = (...who: string[]) => who.map((entry) => ({ who: entry, models: ['*'] }));

const account = (over: Record<string, unknown> = {}) => ({
  id: 'claude-ada.json',
  service: 'claude' as const,
  label: 'Ada work',
  name: null,
  email: 'ada@example.com',
  state: 'ok' as const,
  addedAt: null,
  mine: false,
  given: false,
  owner: { id: 'u1', name: 'ada@example.com' },
  grants: [{ who: 'ada@example.com', models: ['*'] }],
  windows: [
    { id: '5h', label: '5 hours', utilization: 0.42, resetsAt: inHours(2) },
    { id: '7d', label: 'Weekly', utilization: 0.88, resetsAt: inHours(70) },
  ],
  ...over,
});

const answer = (over: Partial<AccountsAnswer> = {}): AccountsAnswer => ({
  proxy: { state: 'up' },
  services: ['claude'],
  accounts: [account()],
  people: ['ada@example.com', 'luca@example.com'],
  ...over,
});

const config = {
  voices: [{ id: 'main', label: 'Vera', model: 'claude/claude-opus-5', servers: [] }],
  servers: [],
  credentials: { ANTHROPIC_API_KEY: 'anthropic.secret' },
  roles: [
    { name: 'Admins', admin: true, members: [] },
    { name: 'Staff', members: [], models: ['claude/claude-haiku-5'] },
  ],
  access: { member: {} },
  models: {
    providers: [
      {
        id: 'claude',
        kind: 'anthropic',
        label: 'Claude',
        models: [
          { id: 'claude-opus-5', label: 'Opus' },
          { id: 'claude-haiku-5', label: 'Haiku' },
        ],
      },
    ],
    routing: { chat: 'claude/claude-opus-5', memoryAgent: 'claude/claude-haiku-5' },
    titles: { language: 'conversation' },
    services: { titles: { model: 'claude/claude-haiku-5' } },
  },
};

const state = (over: Partial<SettingsState> = {}): SettingsState => ({
  revision: 'rev-1',
  config,
  credentials: [
    {
      ref: 'ANTHROPIC_API_KEY',
      set: true,
      updatedAt: '2026-09-01T08:00:00.000Z',
      source: 'vault',
      editable: true,
      reason: null,
      usedBy: [],
    },
  ],
  jobs: [],
  capabilities: ['settings.read', 'settings.write', 'credentials.write', 'users.manage'],
  ...over,
});

const setup = (over: Partial<React.ComponentProps<typeof Models>> = {}) => {
  const onChange = jest.fn();
  const onJob = jest.fn();
  const props = {
    schema: {},
    state: state(),
    staged: EMPTY_STAGED as Staged,
    lang: 'en',
    canWrite: true,
    catalog: { servers: {}, own: {} },
    onChange,
    onFile: jest.fn(),
    onJob,
    ...over,
  } as React.ComponentProps<typeof Models>;
  const view = render(<Models {...props} />);
  return { ...view, onChange, onJob, props };
};

const ok = <T,>(data: T): Query<T> => ({
  isLoading: false,
  isError: false,
  data,
  refetch: jest.fn(),
});

beforeEach(() => {
  jest.clearAllMocks();
  mockProxyEnabled = true;
  mockAccounts = ok(answer());
  mockWindows = ok({
    at: new Date().toISOString(),
    alerts: [0.8, 0.95],
    scope: 'all',
    readings: [
      // The guard also reads each plan account: its reading must not be drawn beside the account's own row.
      {
        providerId: 'claude',
        kind: 'subscription',
        who: 'ada@example.com',
        userId: 'u1',
        accountId: 'claude-ada.json',
        accountLabel: 'Ada work',
        service: 'claude',
        limits: [{ id: '5h', usedFraction: 0.42, resetsAt: inHours(2) }],
      },
      {
        providerId: 'spend',
        kind: 'api-key',
        who: 'luca@example.com',
        userId: 'u2',
        limits: [{ id: 'budget', usedFraction: 0.37, resetsAt: inHours(100) }],
      },
    ],
  });
  (window.HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView = jest.fn();
});

describe('the one area, in three tables', () => {
  it('has the strip, the jumps and the three tables, each under its own heading, and no table of models', () => {
    setup();
    const jumps = within(screen.getByRole('navigation', { name: 'Parts of this page' }));
    expect(jumps.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Accounts and keys',
      'Internal services',
      'Spend',
    ]);
    const titles = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(titles).toEqual(
      expect.arrayContaining(['Accounts and keys', 'Internal services', 'Spend']),
    );
    expect(titles).not.toContain('Models');
    expect(screen.getByTestId('accounts-grid')).toBeTruthy();
    expect(screen.queryByTestId('models-table')).toBeNull();
    expect(screen.getByTestId('services-table')).toBeTruthy();
    expect(screen.getByTestId('usage-table')).toBeTruthy();
  });

  it('keeps the titles and limits at the end of the accounts part', () => {
    setup();
    const accounts = document.getElementById('pool-accounts')!;
    const limits = within(accounts).getByRole('heading', { level: 4, name: 'Titles and limits' });
    expect(accounts.contains(limits)).toBe(true);
    expect(within(accounts).getByLabelText('Context window')).toBeTruthy();
  });

  it('puts the preview of what a person sees first, before the strip, for an administrator only', () => {
    setup();
    const preview = screen.getByRole('region', { name: 'What does a person see?' });
    const strip = screen.getByTestId('pool-strip');
    expect(preview.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(preview).getByRole('option', { name: 'ada@example.com' })).toBeTruthy();
    expect(within(preview).queryByTestId('picker-preview')).toBeNull();
  });

  it('has no preview without the permission to manage people, or when the service sent no people', () => {
    const { unmount } = setup({
      state: state({ capabilities: ['settings.read', 'settings.write', 'credentials.write'] }),
    });
    expect(screen.queryByRole('region', { name: 'What does a person see?' })).toBeNull();
    unmount();
    mockAccounts = ok(answer({ people: undefined }));
    setup();
    expect(screen.queryByRole('region', { name: 'What does a person see?' })).toBeNull();
  });

  it('jumps to a part when its chip is pressed', () => {
    setup();
    fireEvent.click(
      within(screen.getByRole('navigation', { name: 'Parts of this page' })).getByRole('button', {
        name: 'Spend',
      }),
    );
    const scroll = window.HTMLElement.prototype.scrollIntoView as jest.Mock;
    expect(scroll).toHaveBeenCalledTimes(1);
    expect((scroll.mock.instances[0] as HTMLElement).id).toBe('pool-spend');
  });

  it('scrolls to the part an old address names, once the tables are read', () => {
    setup({ section: 'spend' });
    const scroll = window.HTMLElement.prototype.scrollIntoView as jest.Mock;
    expect((scroll.mock.instances[0] as HTMLElement).id).toBe('pool-spend');
  });

  it('opens the one Add dialog from the Add button, and on the plan of an account that signed out', () => {
    mockAccounts = ok(answer({ accounts: [account({ state: 'expired', windows: [] })] }));
    setup();
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[0]);
    expect(screen.getByRole('dialog', { name: 'Add dialog' })).not.toHaveAttribute('data-plan');
    cleanupDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    expect(screen.getByRole('dialog', { name: 'Add dialog' })).toHaveAttribute(
      'data-plan',
      'claude',
    );
  });

  it('tells the add flow that edits are waiting, which it cannot send a key over', () => {
    setup({ staged: stage(EMPTY_STAGED, config, ['voices', 0, 'model'], 'claude/claude-haiku-5') });
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[0]);
    expect(screen.getByRole('dialog', { name: 'Add dialog' })).toHaveAttribute(
      'data-blocked',
      'true',
    );
  });
});

function cleanupDialog() {
  // The stub dialog has no close control: the next press opens a fresh one over it.
}

describe('a figure has one home', () => {
  it("draws an account's window percentage once, in its row, and not again from the guard's reading", () => {
    setup();
    expect(screen.getAllByText('42% used')).toHaveLength(1);
    expect(screen.getAllByText('88% used')).toHaveLength(1);
    const row = screen.getByTestId('account-claude-ada.json');
    expect(
      within(row)
        .getAllByRole('meter')
        .map((m) => m.getAttribute('aria-valuenow')),
    ).toEqual(['42', '88']);
  });

  it('says only the state, with the account and the window, in the strip: never a percentage or a cost', () => {
    setup();
    const strip = screen.getByTestId('pool-strip');
    expect(strip.textContent).toContain(
      'Ada work (Claude plan) is close to its Weekly window limit.',
    );
    expect(strip.textContent).not.toMatch(/%|\$|\d{2}/);
    expect(within(strip).getByRole('button', { name: 'Show' })).toBeTruthy();
  });

  it('keeps every cost in the spend table: none in the account or model tables', () => {
    setup();
    for (const grid of ['accounts-grid']) {
      expect(screen.getByTestId(grid).textContent).not.toMatch(/\$\d/);
    }
    expect(screen.getByText('$5.30')).toBeTruthy();
  });

  it("draws an allowance's percentage once, on the allowance row", () => {
    setup();
    expect(screen.getAllByText('37% used')).toHaveLength(1);
    expect(screen.getByTestId('allowance-u2').textContent).toContain('luca@example.com');
  });
});

describe('what needs the administrator', () => {
  it('counts what needs attention, worst first, from every table', () => {
    mockAccounts = ok(
      answer({
        accounts: [account(), account({ id: 'b', label: 'Spare', grants: [] })],
      }),
    );
    setup({
      state: state({
        config: {
          ...config,
          roles: [
            { name: 'Admins', admin: true, members: [] },
            { name: 'Staff', members: [], models: ['claude/claude-haiku-5'] },
          ],
        },
      }),
    });
    const strip = screen.getByTestId('pool-strip');
    expect(within(strip).getAllByRole('status')[0].textContent).toBe('3 things need you');
    expect(strip.textContent).toContain('Spare (Claude plan) is given to nobody');
  });

  it('says everything is working when nothing needs anyone', () => {
    mockAccounts = ok(
      answer({
        accounts: [
          account({ windows: [{ id: '5h', label: '', utilization: 0.1, resetsAt: null }] }),
        ],
      }),
    );
    setup();
    expect(screen.getByTestId('pool-strip').textContent).toBe('Everything is working.');
  });

  it('says nothing yet while the accounts are still being read, rather than guess', () => {
    mockAccounts = { isLoading: true, isError: false, refetch: jest.fn() };
    setup();
    expect(screen.queryByTestId('pool-strip')).toBeNull();
  });

  it('draws one loading mark for the whole area while the accounts are read, and no table of its own', () => {
    mockAccounts = { isLoading: true, isError: false, refetch: jest.fn() };
    const { container } = setup();
    expect(container.querySelectorAll('[role=status][aria-busy=true]')).toHaveLength(1);
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    expect(screen.queryByTestId('accounts-table')).toBeNull();
  });
});

describe('accounts and keys', () => {
  it('draws a plan account with its plan, its state in words, who has it and whose it is', () => {
    setup();
    const row = screen.getByTestId('account-claude-ada.json');
    expect(row.textContent).toContain('Ada work');
    expect(row.textContent).toContain('Claude plan · ada@example.com');
    expect(row.textContent).toContain('Working');
    expect(row.textContent).toContain('Connected by ada@example.com');
    expect(screen.getByTestId('account-given-claude-ada.json').textContent).toBe(
      'ada@example.com · all models',
    );
  });

  it('says in amber, with words, that an account is given to nobody', () => {
    mockAccounts = ok(answer({ accounts: [account({ grants: [] })] }));
    setup();
    expect(screen.getByTestId('account-given-claude-ada.json').textContent).toBe('Nobody yet');
  });

  it('gives an account to a person added in its grid, at once, with every model', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Manage Ada work' }));
    expect(screen.getByRole('checkbox', { name: 'ada@example.com: all models' })).toBeChecked();
    fireEvent.change(screen.getByLabelText('Person, role or service'), {
      target: { value: 'luca@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add the chosen person, role or service' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockGive).toHaveBeenCalledWith({
      id: 'claude-ada.json',
      name: '',
      grants: everyModel('ada@example.com', 'luca@example.com'),
    });
  });

  it('adds a person by email to the grid of an account, lowercased, with every model', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Manage Ada work' }));
    fireEvent.change(screen.getByLabelText('Add someone else by email'), {
      target: { value: 'Marta@Example.com' },
    });
    fireEvent.click(
      within(screen.getByTestId('account-claude-ada.json')).getByRole('button', { name: 'Add' }),
    );
    expect(screen.getByRole('checkbox', { name: 'marta@example.com: all models' })).toBeChecked();
  });

  it('cannot give an account without the permission to manage people, and says so', () => {
    setup({ state: state({ capabilities: ['settings.read', 'settings.write'] }) });
    fireEvent.click(screen.getByRole('button', { name: 'Manage Ada work' }));
    expect(screen.getByText(/Only someone who manages people/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('says a plan the installation offers has no account yet, and offers to connect one', () => {
    mockAccounts = ok(answer({ accounts: [] }));
    setup({
      state: state({
        config: {
          ...config,
          models: {
            ...config.models,
            providers: [
              ...config.models.providers,
              {
                id: 'chatgpt',
                kind: 'subscription',
                service: 'codex',
                label: 'ChatGPT plan',
                models: [{ id: 'gpt-x', label: 'GPT' }],
              },
            ],
          },
        },
      }),
    });
    const plan = screen.getByTestId('plan-chatgpt');
    expect(plan.textContent).toContain('No account is connected');
    fireEvent.click(within(plan).getByRole('button', { name: 'Connect an account' }));
    expect(screen.getByRole('dialog', { name: 'Add dialog' })).toHaveAttribute(
      'data-plan',
      'codex',
    );
  });

  it('says the proxy is down, and keeps the keys listed', () => {
    mockAccounts = ok(answer({ proxy: { state: 'down' } }));
    setup();
    expect(screen.getAllByText(/subscription proxy is not answering/).length).toBeGreaterThan(0);
    expect(screen.getByTestId('provider-claude')).toBeTruthy();
  });

  it('says the accounts could not be read, with a retry, and keeps the keys listed', () => {
    mockAccounts = { isLoading: false, isError: true, refetch: jest.fn() };
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockAccounts.refetch).toHaveBeenCalled();
    expect(screen.getByTestId('provider-claude')).toBeTruthy();
  });

  it('draws no plan at all where the head has no subscription proxy', () => {
    mockProxyEnabled = false;
    mockAccounts = { isLoading: false, isError: false, refetch: jest.fn() };
    setup();
    expect(screen.getByTestId('provider-claude')).toBeTruthy();
    expect(screen.queryByText(/subscription proxy/)).toBeNull();
  });

  it('draws the installation gateway with the windows the guard reads for it', () => {
    const gateway = {
      id: 'gateway',
      kind: 'omp-gateway',
      label: 'Gateway',
      models: [{ id: 'claude-x', label: 'Claude X' }],
    };
    mockWindows = ok({
      at: null,
      alerts: [0.8, 0.95],
      scope: 'all',
      readings: [
        {
          providerId: 'gateway',
          kind: 'omp-gateway',
          who: null,
          userId: null,
          limits: [{ id: '5h', usedFraction: 0.5, resetsAt: null }],
        },
      ],
    });
    setup({
      state: state({
        config: {
          ...config,
          voices: [],
          models: {
            ...config.models,
            providers: [gateway],
            routing: { chat: 'gateway/claude-x', memoryAgent: 'gateway/claude-x' },
            titles: { language: 'conversation' },
            services: { titles: { model: 'gateway/claude-x' } },
          },
        },
        credentials: [
          {
            ref: 'OMP_GATEWAY_TOKEN',
            set: true,
            updatedAt: null,
            source: 'file',
            editable: false,
            reason: null,
            usedBy: [],
          },
        ],
      }),
    });
    const row = screen.getByTestId('provider-gateway');
    expect(within(row).getAllByRole('meter')).toHaveLength(1);
    expect(row.textContent).toContain('50% used');
  });
});

describe('who sees what', () => {
  it('is read only without settings.write: the edits cannot be made and the reason is in words', () => {
    setup({ canWrite: false, state: state({ capabilities: ['settings.read'] }) });
    expect(screen.getByText(/You can look at the models but not change them/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Test Claude' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Read all now' })).toBeNull();
  });
});

describe('the internal services', () => {
  const plan = {
    id: 'plan',
    kind: 'subscription',
    service: 'claude',
    label: 'Claude plan',
    models: [{ id: 'plan-opus', label: 'Plan Opus' }],
  };
  const bedrock = {
    id: 'bedrock',
    kind: 'bedrock',
    label: 'Bedrock',
    region: 'eu-west-1',
    models: [{ id: 'eu.x', label: 'Bedrock X' }],
  };
  const withServices = (services: Record<string, unknown>) =>
    state({
      config: {
        ...config,
        models: {
          ...config.models,
          providers: [...config.models.providers, plan, bedrock],
          services,
        },
      },
    });
  const holders = ['service:translation', 'service:skills', 'service:research'];
  const row = (id: string) => screen.getByTestId(`service-${id}`);

  it('draws one row per service, each with its name, its help and a picker of models', () => {
    setup({ state: withServices({ translation: { model: 'claude/claude-haiku-5' } }) });
    expect(screen.getByTestId('services-table')).toBeTruthy();
    const names = {
      translation: 'Translation',
      skills: 'Learned skills',
      research: 'Web research',
      titles: 'Conversation titles',
    };
    for (const [id, name] of Object.entries(names)) {
      expect(within(row(id)).getByText(name)).toBeTruthy();
      expect(within(row(id)).getByRole('radiogroup', { name })).toBeTruthy();
    }
    const translation = within(row('translation')).getByRole('radiogroup', { name: 'Translation' });
    expect(within(translation).getByRole('radio', { name: 'Haiku' })).toBeChecked();
    expect(within(translation).getByRole('radio', { name: 'Off' })).not.toBeChecked();
    const skills = within(row('skills')).getByRole('radiogroup', { name: 'Learned skills' });
    expect(within(skills).getByRole('radio', { name: 'Off' })).toBeChecked();
  });

  it('stages the service model path with the chosen reference, and switching off takes the entry away', () => {
    const { onChange } = setup({
      state: withServices({ translation: { model: 'claude/claude-haiku-5' } }),
    });
    fireEvent.click(within(row('skills')).getByRole('radio', { name: 'Opus' }));
    expect(onChange).toHaveBeenLastCalledWith(
      ['models', 'services', 'skills', 'model'],
      'claude/claude-opus-5',
    );
    fireEvent.click(within(row('translation')).getByRole('radio', { name: 'Off' }));
    expect(onChange).toHaveBeenLastCalledWith(['models', 'services', 'translation'], undefined);
  });

  it('offers research only the models of a provider with a web search of its own, and says why', () => {
    setup({ state: withServices({}) });
    const research = row('research');
    expect(within(research).getByRole('radio', { name: 'Opus' })).toBeTruthy();
    expect(within(research).getByRole('radio', { name: 'Plan Opus' })).toBeTruthy();
    expect(within(research).queryByRole('radio', { name: 'Bedrock X' })).toBeNull();
    expect(within(row('translation')).getByRole('radio', { name: 'Bedrock X' })).toBeTruthy();
    expect(
      within(research).getByText(/other providers have no web search of their own/),
    ).toBeTruthy();
  });

  it("says the provider's key pays for a model on an API-key provider, and the person's for titles", () => {
    setup({
      state: withServices({
        translation: { model: 'claude/claude-haiku-5' },
        titles: { model: 'plan/plan-opus' },
      }),
    });
    expect(row('translation').textContent).toContain("The provider's key (Claude).");
    expect(within(row('translation')).queryByRole('button', { name: /Manage/ })).toBeNull();
    expect(row('titles').textContent).toContain('The person whose chat it is.');
    expect(within(row('titles')).queryByRole('button', { name: /Manage/ })).toBeNull();
    expect(row('skills').textContent).toContain('Off: it spends nothing.');
  });

  it('lists the accounts given to a service on a plan, by name', () => {
    mockAccounts = ok(
      answer({
        accounts: [account({ grants: everyModel('ada@example.com', 'service:research') })],
        serviceHolders: holders,
      }),
    );
    setup({ state: withServices({ research: { model: 'plan/plan-opus' } }) });
    expect(screen.getByTestId('service-accounts-research').textContent).toBe(
      'Ada work (ada@example.com)',
    );
    expect(screen.queryByTestId('service-warning-research')).toBeNull();
  });

  it('warns, in the row and in the strip, when a service on a plan has no account given to it', () => {
    mockAccounts = ok(answer({ serviceHolders: holders }));
    setup({ state: withServices({ research: { model: 'plan/plan-opus' } }) });
    const warning = screen.getByTestId('service-warning-research');
    expect(warning.textContent).toContain('No account (Claude plan) is given to this service.');
    expect(warning.textContent).toContain('web research answers with an error');
    expect(screen.getByTestId('pool-strip').textContent).toContain(
      'The “Web research” service has no account',
    );
  });

  it('opens the accounts of the plan from Manage, and gives the service the ticked account at once', async () => {
    mockAccounts = ok(answer({ serviceHolders: holders }));
    setup({ state: withServices({ research: { model: 'plan/plan-opus' } }) });
    fireEvent.click(within(row('research')).getByRole('button', { name: 'Manage Web research' }));
    const panel = screen.getByRole('group', { name: 'Accounts that pay for Web research' });
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Ada work/ }));
    await act(async () => {
      fireEvent.click(within(row('research')).getByRole('button', { name: 'Save' }));
    });
    expect(mockGive).toHaveBeenCalledWith({
      id: 'claude-ada.json',
      grants: everyModel('ada@example.com', 'service:research'),
    });
  });

  it('takes the service off an account without touching the people on it', async () => {
    mockAccounts = ok(
      answer({
        accounts: [
          account({
            grants: everyModel('ada@example.com', 'service:research', 'service:skills'),
          }),
        ],
        serviceHolders: holders,
      }),
    );
    setup({ state: withServices({ research: { model: 'plan/plan-opus' } }) });
    fireEvent.click(within(row('research')).getByRole('button', { name: 'Manage Web research' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Ada work/ }));
    await act(async () => {
      fireEvent.click(within(row('research')).getByRole('button', { name: 'Save' }));
    });
    expect(mockGive).toHaveBeenCalledWith({
      id: 'claude-ada.json',
      grants: everyModel('ada@example.com', 'service:skills'),
    });
  });

  it('lists the services next to the people in the grid of an account, and sends the one added', () => {
    mockAccounts = ok(answer({ serviceHolders: holders }));
    setup({ state: withServices({}) });
    fireEvent.click(screen.getByRole('button', { name: 'Manage Ada work' }));
    const pick = screen.getByLabelText('Person, role or service');
    for (const name of ['Translation', 'Learned skills', 'Web research']) {
      expect(within(pick).getByRole('option', { name })).toBeTruthy();
    }
    expect(within(pick).queryByRole('option', { name: /service:/ })).toBeNull();
    expect(within(pick).queryByRole('option', { name: /Conversation titles/ })).toBeNull();
    fireEvent.change(pick, { target: { value: 'service:translation' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add the chosen person, role or service' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockGive).toHaveBeenCalledWith({
      id: 'claude-ada.json',
      name: '',
      grants: everyModel('ada@example.com', 'service:translation'),
    });
  });

  it("reads a service among an account's grants as its name, never as the raw holder", () => {
    mockAccounts = ok(
      answer({
        accounts: [account({ grants: everyModel('ada@example.com', 'service:skills') })],
        serviceHolders: holders,
      }),
    );
    setup();
    const given = screen.getByTestId('account-given-claude-ada.json');
    expect(given.textContent).toBe('ada@example.com · all modelsLearned skills · all models');
    expect(screen.queryByText(/service:skills/)).toBeNull();
  });
});
