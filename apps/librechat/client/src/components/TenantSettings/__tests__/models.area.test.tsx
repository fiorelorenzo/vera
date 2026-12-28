import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import Models from '../areas/Models';
import { EMPTY_STAGED, stage } from '../ops';
import type { Staged } from '../ops';
import type { CredentialRow, SettingsState } from '../types';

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

let mockOwnAgents = false;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { subscriptionProxyEnabled: false, ...(mockOwnAgents && { ownAgents: true }) },
  }),
}));
/** What the accounts read answers when it is asked at all. */
let mockAnswer: unknown;
jest.mock('../accounts/useAccounts', () => ({
  ...jest.requireActual('../accounts/useAccounts'),
  useAccounts: (enabled: boolean) => ({
    isLoading: false,
    isError: false,
    data: enabled ? mockAnswer : undefined,
    refetch: jest.fn(),
  }),
}));
jest.mock('../usage/useUsage', () => ({
  useUsageWindows: () => ({
    isLoading: false,
    isError: false,
    data: undefined,
    refetch: jest.fn(),
  }),
  useUsageReport: () => ({ isLoading: false, isError: false, data: undefined, refetch: jest.fn() }),
}));
jest.mock('../models/AddDialog', () => ({
  AddDialog: () => <div role="dialog" aria-label="Add dialog" />,
}));

const mockSave = jest.fn();
const mockTest = jest.fn();
let mockSaveError: unknown = null;
jest.mock('../useTenantSettings', () => ({
  useSaveChange: () => ({
    mutate: mockSave,
    isLoading: false,
    error: mockSaveError,
    reset: jest.fn(),
  }),
  useTestModel: () => ({ mutate: mockTest, isLoading: false, reset: jest.fn() }),
  useRefreshModels: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  useCatalogAction: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  problemText: (error: { message?: string } | null) => error?.message ?? '',
}));

const KEY = 'sk-typed-secret-4242';

const cred = (over: Partial<CredentialRow>): CredentialRow => ({
  ref: 'ANTHROPIC_API_KEY',
  set: true,
  updatedAt: '2026-09-01T08:00:00.000Z',
  source: 'vault',
  editable: true,
  reason: null,
  usedBy: [],
  ...over,
});

const config = {
  voices: [
    { id: 'main', label: 'Vera', model: 'claude/claude-opus-5', servers: [] },
    { id: 'side', label: 'Side', model: 'claude/claude-haiku-5', servers: [] },
  ],
  servers: [],
  credentials: { ANTHROPIC_API_KEY: 'anthropic.secret', CONN_BOX_KEY: 'conn_box_key.secret' },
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
      {
        id: 'box',
        kind: 'openai-compatible',
        label: 'Box',
        baseURL: 'https://llm.example.com/v1',
        credential: 'CONN_BOX_KEY',
        models: [{ id: 'llama-3', label: 'Llama' }],
      },
      { id: 'openai', kind: 'openai', label: 'OpenAI', models: [{ id: 'gpt-x', label: 'GPT' }] },
      {
        id: 'bedrock',
        kind: 'bedrock',
        label: 'Bedrock',
        region: 'eu-west-1',
        models: [{ id: 'eu.x', label: 'Bedrock X' }],
      },
    ],
    routing: { chat: 'claude/claude-opus-5', memoryAgent: 'claude/claude-haiku-5' },
    defaults: { maxContextTokens: 200000, maxOutputTokens: 8000 },
    titles: { language: 'conversation' },
    services: { titles: { model: 'claude/claude-haiku-5' } },
  },
};

const state = (over: Partial<SettingsState> = {}): SettingsState => ({
  revision: 'rev-1',
  config,
  credentials: [cred({}), cred({ ref: 'CONN_BOX_KEY', updatedAt: '2026-10-21T09:00:00.000Z' })],
  modelTests: {
    claude: { at: '2026-10-20T10:00:00.000Z', ok: true, latencyMs: 421, models: 12 },
    box: { at: '2026-10-20T10:00:00.000Z', ok: false, code: 'auth' },
  },
  jobs: [],
  capabilities: ['settings.read', 'settings.write', 'credentials.write', 'users.manage'],
  ...over,
});

type Props = Partial<React.ComponentProps<typeof Models>>;
const setup = (over: Props = {}) => {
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

beforeEach(() => {
  jest.clearAllMocks();
  mockSaveError = null;
  mockAnswer = undefined;
  mockOwnAgents = false;
});

describe('the keys of the accounts and keys table, from the service state', () => {
  it('lists each key with its kind, its key state, its last test and its model count', () => {
    setup();
    const claude = screen.getByTestId('provider-claude');
    expect(within(claude).getByText('Claude')).toBeTruthy();
    expect(within(claude).getByText('Key saved')).toBeTruthy();
    expect(claude.textContent).toContain('2 models');
    expect(claude.textContent).toMatch(/Worked /);

    const box = screen.getByTestId('provider-box');
    expect(box.textContent).toContain('1 model');
    expect(box.textContent).toContain('Failed');
    expect(box.textContent).toContain('The provider refused the key.');
    // The key was written (21 Oct) after the test (20 Oct).
    expect(box.textContent).toContain('The key changed after the last test: test again.');
    expect(claude.textContent).not.toContain('The key changed after the last test');

    const openai = screen.getByTestId('provider-openai');
    expect(within(openai).getByText('Key missing')).toBeTruthy();
    expect(openai.textContent).toContain('Not tested yet');

    const bedrock = screen.getByTestId('provider-bedrock');
    expect(within(bedrock).getByText('No key needed')).toBeTruthy();
    expect(bedrock.textContent).toContain('Not tested yet');
    expect(within(bedrock).getByRole('button', { name: 'Test Bedrock' })).toBeTruthy();
  });

  it("names who uses a key from the roles' model lists, and gives no percentage or cost of its own", () => {
    setup();
    const claude = screen.getByTestId('provider-claude');
    expect(claude.textContent).toContain('Staff');
    expect(claude.textContent).not.toMatch(/%|\$/);
  });

  it('never draws a drop-down', () => {
    const { container } = setup();
    expect(container.querySelector('select')).toBeNull();
    expect(container.querySelector('[role="combobox"]')).toBeNull();
  });

  it('says nothing is connected, with the one way to add, when there is no key and no account', () => {
    const empty = { ...config, models: { ...config.models, providers: [] } };
    setup({ state: state({ config: empty, modelTests: {} }) });
    expect(screen.getByText('Nothing is connected yet')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Add' })[0]).toBeEnabled();
  });

  it('is read only without settings.write: no add of a key, no test, and the reason in words', () => {
    setup({ canWrite: false, state: state({ capabilities: ['settings.read'] }) });
    expect(screen.getByText(/You can look at the models but not change them/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Add' })[0]).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Test Claude' })).toBeDisabled();
  });

  it('hands the add flow the edits that wait to be saved, which it cannot send over', () => {
    const staged = stage(EMPTY_STAGED, config, ['voices', 0, 'model'], 'claude/claude-haiku-5');
    setup({ staged });
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[0]);
    expect(screen.getByRole('dialog', { name: 'Add dialog' })).toBeTruthy();
  });
});

describe('testing a saved provider', () => {
  it('asks the service about that provider by id and says how it went', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Test Claude' }));
    expect(mockTest).toHaveBeenCalledWith({ provider: 'claude' }, expect.any(Object));
    const { onSuccess } = mockTest.mock.calls[0][1];
    act(() => onSuccess({ ok: true, latencyMs: 300, status: 200 }));
    expect(within(screen.getByTestId('provider-claude')).getByRole('status').textContent).toContain(
      'It works: it answered in 300 ms.',
    );
  });

  it('words a failed test by its code and a refused call by the service message', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Test Box' }));
    const { onSuccess, onError } = mockTest.mock.calls[0][1];
    act(() => onSuccess({ ok: false, code: 'rate_limited', reason: 'English' }));
    const box = screen.getByTestId('provider-box');
    expect(within(box).getByRole('status').textContent).toContain('too many requests');
    expect(within(box).getByRole('status').textContent).not.toContain('English');
    act(() => onError({ message: 'You may not test providers' }));
    expect(within(box).getByRole('status').textContent).toContain('You may not test providers');
  });
});

describe('the language of titles and the token limits', () => {
  it('stages the language of titles', () => {
    const { onChange } = setup();
    fireEvent.click(screen.getByRole('radio', { name: "The site's language" }));
    expect(onChange).toHaveBeenCalledWith(['models', 'titles', 'language'], 'locale');
  });

  it('stores a token limit only while it is a whole number above zero', () => {
    const { onChange } = setup();
    const input = screen.getByLabelText('Context window');
    fireEvent.change(input, { target: { value: '12x' } });
    expect(screen.getByText('Type a whole number above zero.')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '150000' } });
    expect(onChange).toHaveBeenCalledWith(['models', 'defaults', 'maxContextTokens'], 150000);
  });

  it("writes a stored limit with the language's thousands separator", () => {
    setup();
    expect((screen.getByLabelText('Context window') as HTMLInputElement).value).toBe('200,000');
  });
});

describe('replacing a provider key', () => {
  const openEditor = (name: string) =>
    fireEvent.click(screen.getByRole('button', { name: `Manage ${name}` }));

  it('sends the typed key once in the credentials list, clears the field and never renders it', () => {
    const { container, onChange } = setup();
    openEditor('Box');
    fireEvent.click(screen.getByRole('button', { name: 'Replace the key' }));
    const input = screen.getByLabelText('Key') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.autocomplete).toBe('new-password');
    fireEvent.change(input, { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the key' }));

    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][0]).toEqual({
      ops: [],
      credentials: [{ ref: 'CONN_BOX_KEY', action: 'set', value: KEY }],
      expectedRevision: 'rev-1',
    });
    // The field is gone, and the value is nowhere in the page nor in anything staged.
    expect(screen.queryByLabelText('Key')).toBeNull();
    expect(container.innerHTML).not.toContain(KEY);
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(onChange).not.toHaveBeenCalled();
    for (const input of Array.from(document.querySelectorAll('input'))) {
      expect((input as HTMLInputElement).value).not.toBe(KEY);
    }
  });

  it('says the key was replaced only when the service accepted it, and hands the job to the page', () => {
    const { onJob } = setup();
    openEditor('Box');
    fireEvent.click(screen.getByRole('button', { name: 'Replace the key' }));
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the key' }));
    expect(screen.queryByText('The key was replaced.')).toBeNull();
    act(() => mockSave.mock.calls[0][1].onSuccess({ job: { id: 'job-1' } }));
    expect(onJob).toHaveBeenCalledWith('job-1');
    expect(screen.getByText('The key was replaced.')).toBeTruthy();
  });

  it('is disabled with the reason in words when the person may not write keys', () => {
    setup({ state: state({ capabilities: ['settings.read', 'settings.write'] }) });
    openEditor('Box');
    expect(screen.queryByRole('button', { name: 'Replace the key' })).toBeNull();
    expect(screen.getByText(/Only someone who may manage keys can set this one/)).toBeTruthy();
  });

  it('says a key the installation keeps is not changed from here', () => {
    setup({
      state: state({
        credentials: [cred({ editable: false, shared: true }), cred({ ref: 'CONN_BOX_KEY' })],
      }),
    });
    openEditor('Claude');
    expect(screen.getByText(/The installation keeps this key/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Replace the key' })).toBeNull();
  });

  it('shows the service refusal, in its own words, under the key', () => {
    mockSaveError = { message: 'A key cannot be replaced for a provider that is not there' };
    setup();
    openEditor('Box');
    expect(within(screen.getByTestId('provider-box')).getByRole('alert').textContent).toContain(
      'A key cannot be replaced',
    );
  });
});

describe('editing a provider', () => {
  const openEditor = (name: string) =>
    fireEvent.click(screen.getByRole('button', { name: `Manage ${name}` }));

  it("renames a model by staging the provider's whole list, and keeps the id as it is", () => {
    const { onChange } = setup();
    openEditor('Claude');
    const editor = screen.getByTestId('model-claude-opus-5');
    fireEvent.change(within(editor).getByLabelText('Name shown to people'), {
      target: { value: 'Opus 5' },
    });
    expect(onChange).toHaveBeenCalledWith(
      ['models', 'providers', 0, 'models'],
      [
        { id: 'claude-opus-5', label: 'Opus 5' },
        { id: 'claude-haiku-5', label: 'Haiku' },
      ],
    );
    expect(editor.textContent).toContain('Id: claude-opus-5');
  });

  it('keeps a model that a voice, the routing or the titles use, and says who uses it', () => {
    setup();
    openEditor('Claude');
    const opus = screen.getByTestId('model-claude-opus-5');
    expect(within(opus).getByRole('button', { name: 'Remove the model Opus' })).toBeDisabled();
    expect(opus.textContent).toContain('Vera, normal turns use it, so it stays');
  });

  it('removes a model nothing uses, adds one with a new id, and refuses an id already there', () => {
    const { onChange } = setup({
      state: state({
        config: {
          ...config,
          voices: [{ id: 'main', label: 'Vera', model: 'claude/claude-opus-5' }],
          models: {
            ...config.models,
            routing: { chat: 'claude/claude-opus-5', memoryAgent: 'claude/claude-opus-5' },
            titles: { language: 'conversation' },
            services: { titles: { model: 'claude/claude-opus-5' } },
          },
        },
      }),
    });
    openEditor('Claude');
    fireEvent.click(screen.getByRole('button', { name: 'Remove the model Haiku' }));
    expect(onChange).toHaveBeenCalledWith(
      ['models', 'providers', 0, 'models'],
      [{ id: 'claude-opus-5', label: 'Opus' }],
    );
    const editor = screen.getByTestId('provider-claude');
    const newId = within(editor).getAllByLabelText('Model id').at(-1)!;
    fireEvent.change(newId, { target: { value: 'claude-opus-5' } });
    expect(within(editor).getByText('This provider already has that model.')).toBeTruthy();
    expect(within(editor).getByRole('button', { name: 'Add the model' })).toBeDisabled();
    fireEvent.change(newId, { target: { value: 'claude-new' } });
    fireEvent.change(within(editor).getAllByLabelText('Name shown to people').at(-1)!, {
      target: { value: 'New one' },
    });
    fireEvent.click(within(editor).getByRole('button', { name: 'Add the model' }));
    expect(onChange).toHaveBeenLastCalledWith(
      ['models', 'providers', 0, 'models'],
      [
        { id: 'claude-opus-5', label: 'Opus' },
        { id: 'claude-haiku-5', label: 'Haiku' },
        { id: 'claude-new', label: 'New one' },
      ],
    );
  });

  it('stages a price only when it is whole, and never a half-typed one', () => {
    const { onChange } = setup();
    openEditor('Box');
    const editor = screen.getByTestId('model-llama-3');
    fireEvent.click(within(editor).getByRole('button', { name: 'Price of Llama' }));
    fireEvent.change(within(editor).getByLabelText('Input'), { target: { value: '3' } });
    expect(within(editor).getByText('A price needs both input and output.')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(within(editor).getByLabelText('Output'), { target: { value: '15' } });
    expect(onChange).toHaveBeenCalledWith(
      ['models', 'providers', 1, 'models'],
      [{ id: 'llama-3', label: 'Llama', price: { input: 3, output: 15 } }],
    );
  });

  it('stages the name and the address of a provider, and warns that a moved address needs the key again', () => {
    const { onChange, rerender, props } = setup();
    openEditor('Box');
    fireEvent.change(screen.getByLabelText('Address'), {
      target: { value: 'https://new.example.com/v1' },
    });
    expect(onChange).toHaveBeenCalledWith(
      ['models', 'providers', 1, 'baseURL'],
      'https://new.example.com/v1',
    );
    const staged = stage(
      EMPTY_STAGED,
      config,
      ['models', 'providers', 1, 'baseURL'],
      'https://new.example.com/v1',
    );
    rerender(<Models {...props} staged={staged} />);
    expect(screen.getByText(/replace the key as well/)).toBeTruthy();
    // A changed field is marked with a star in its label.
    fireEvent.change(screen.getByLabelText(/^Address/), {
      target: { value: 'http://plain.example.com' },
    });
    expect(onChange).toHaveBeenLastCalledWith(
      ['models', 'providers', 1, 'baseURL'],
      'http://plain.example.com',
    );
  });

  it('says an address that is not https is a problem, in words', () => {
    const staged = stage(
      EMPTY_STAGED,
      config,
      ['models', 'providers', 1, 'baseURL'],
      'http://plain.example.com',
    );
    setup({ staged });
    openEditor('Box');
    expect(within(screen.getByTestId('provider-box')).getByRole('alert').textContent).toContain(
      'https',
    );
  });
});

describe('removing a provider', () => {
  const remove = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: `Manage ${name}` }));
    return screen.getByRole('button', { name: 'Remove the provider' });
  };

  it('is not offered while a voice, the routing or the titles still use it, and names them', () => {
    setup();
    const button = remove('Claude');
    expect(button).toBeDisabled();
    expect(
      screen.getByText(
        /Vera, Side, normal turns, memory, titles still use a model of this provider/,
      ),
    ).toBeTruthy();
  });

  it('asks first, then sends one change with the roles cleaned and the head-made key gone', () => {
    const { onJob } = setup({
      state: state({
        config: {
          ...config,
          voices: [{ id: 'main', label: 'Vera', model: 'claude/claude-opus-5' }],
          roles: [
            { name: 'Admins', admin: true, members: [] },
            { name: 'Staff', members: [], models: ['box/llama-3', 'claude/claude-haiku-5'] },
          ],
        },
      }),
    });
    const button = remove('Box');
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(mockSave).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Remove Box?');
    expect(dialog.textContent).toContain('Removes Box and its 1 model.');
    expect(dialog.textContent).toContain('Takes its models off 1 list');
    expect(dialog.textContent).toContain('Deletes its saved key.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove it' }));
    expect(mockSave.mock.calls[0][0]).toEqual({
      ops: [
        { op: 'set', path: ['roles', 1, 'models'], value: ['claude/claude-haiku-5'] },
        { op: 'unset', path: ['models', 'providers', 1] },
        { op: 'unset', path: ['credentials', 'CONN_BOX_KEY'] },
      ],
      credentials: [{ ref: 'CONN_BOX_KEY', action: 'remove' }],
      expectedRevision: 'rev-1',
    });
    act(() => mockSave.mock.calls[0][1].onSuccess({ job: { id: 'job-2' } }));
    expect(onJob).toHaveBeenCalledWith('job-2');
  });

  it("shows the service's refusal in the dialog, and keeps the dialog open", () => {
    mockSaveError = { message: 'Vera still uses a model of this provider' };
    setup({
      state: state({
        config: {
          ...config,
          voices: [{ id: 'main', label: 'Vera', model: 'claude/claude-opus-5' }],
        },
      }),
    });
    fireEvent.click(remove('Box'));
    expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toContain(
      'Vera still uses a model of this provider',
    );
  });

  it('does not remove the only provider', () => {
    const only = {
      ...config,
      models: { ...config.models, providers: [config.models.providers[0]] },
      roles: [],
    };
    setup({ state: state({ config: only }) });
    fireEvent.click(screen.getByRole('button', { name: 'Manage Claude' }));
    expect(screen.getByRole('button', { name: 'Remove the provider' })).toBeDisabled();
    expect(screen.getByText(/needs at least one/)).toBeTruthy();
  });
});

describe('whose memory waits, on an installation with no plan', () => {
  const memoryJob = {
    id: 'memory',
    kind: 'memory',
    group: 'alone',
    name: 'com_tenant_settings_services_name_memory',
    help: 'com_tenant_settings_services_help_memory',
    path: ['models', 'routing', 'memoryAgent'],
    fallback: 'claude/claude-haiku-5',
    holder: 'memory' as const,
  };
  const answer = {
    proxy: { state: 'off' },
    services: [],
    accounts: [],
    memoryWaiting: ['ada@example.com'],
  };

  it('is read and named on the memory row when memory is on, and nothing of the plans appears', () => {
    mockAnswer = answer;
    setup({
      state: state({ config: { ...config, features: { memory: true } }, modelJobs: [memoryJob] }),
    });
    expect(screen.getByTestId('memory-waiting').textContent).toContain('ada@example.com');
    expect(screen.queryByText(/proxy/i)).toBeNull();
  });

  it('is not asked with memory off', () => {
    mockAnswer = answer;
    setup({ state: state({ modelJobs: [memoryJob] }) });
    expect(screen.queryByTestId('memory-waiting')).toBeNull();
  });
});

it('lists the job of preparing an agent only where the head offers own agents', () => {
  const agentDraft = {
    id: 'agentDraft',
    kind: 'agentDraft',
    group: 'behind',
    name: 'com_tenant_settings_services_name_agentDraft',
    help: 'com_tenant_settings_services_help_agentDraft',
    path: ['models', 'services', 'agentDraft', 'model'],
    fallback: 'claude/claude-haiku-5',
  };
  const off = setup({ state: state({ modelJobs: [agentDraft] }) });
  expect(screen.queryByText('Preparing an agent')).toBeNull();
  off.unmount();

  mockOwnAgents = true;
  setup({ state: state({ modelJobs: [agentDraft] }) });
  expect(screen.getByText('Preparing an agent')).toBeInTheDocument();
});
