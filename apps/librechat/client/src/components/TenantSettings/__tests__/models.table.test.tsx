import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ModelsTable } from '../models/ModelsTable';
import { EMPTY_STAGED, stage } from '../ops';
import type { Staged } from '../ops';
import type { ModelCatalog, ModelCatalogModel } from '../types';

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

const mockRefresh = jest.fn();
const mockAction = jest.fn();
let mockRefreshState: { isLoading: boolean; error?: unknown } = { isLoading: false };
jest.mock('../useTenantSettings', () => ({
  useRefreshModels: () => ({ mutate: mockRefresh, ...mockRefreshState }),
  useCatalogAction: () => ({ mutate: mockAction, isLoading: false, error: null }),
  problemText: (error: { message?: string } | null) => error?.message ?? '',
}));

const listed = [
  { id: 'claude-opus-5', label: 'Opus' },
  { id: 'claude-haiku-5', label: 'Haiku' },
  { id: 'claude-legacy', label: 'Legacy' },
  { id: 'claude-old', label: 'Old' },
];

const config = {
  voices: [
    { id: 'main', label: 'Vera', model: 'claude/claude-opus-5', servers: [] },
    { id: 'side', label: 'Side', model: 'claude/claude-legacy', servers: [] },
  ],
  servers: [],
  roles: [
    { name: 'Admins', admin: true, members: [] },
    { name: 'Staff', members: [], models: ['claude/claude-haiku-5', 'claude/claude-old'] },
  ],
  access: { member: { models: ['claude/claude-old'] } },
  models: {
    providers: [
      { id: 'claude', kind: 'anthropic', label: 'Claude', models: listed },
      {
        id: 'bedrock',
        kind: 'bedrock',
        label: 'Bedrock',
        region: 'eu-west-1',
        models: [{ id: 'eu.x', label: 'Bedrock X' }],
      },
    ],
    routing: { chat: 'claude/claude-opus-5' },
    titles: { language: 'conversation' },
    services: { titles: { model: 'claude/claude-haiku-5' } },
  },
};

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

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const catalogOf = (claude: Record<string, unknown> = {}): ModelCatalog => ({
  providers: [
    {
      id: 'claude',
      label: 'Claude',
      kind: 'anthropic',
      listable: true,
      checkedAt: hoursAgo(3),
      ok: true,
      counts: { enabled: 4, new: 1, available: 1, hidden: 1, retired: 2 },
      models: [
        row('claude-opus-5', { label: 'Opus', enabled: true }),
        row('claude-haiku-5', { label: 'Haiku', enabled: true }),
        row('claude-legacy', { label: 'Legacy', enabled: true, retired: true, upstream: 'gone' }),
        row('claude-old', { label: 'Old', enabled: true, retired: true, upstream: 'gone' }),
        row('claude-sonnet-5', { label: 'Sonnet 5', new: true }),
        row('claude-sonnet-4', { label: 'Sonnet 4' }),
        row('claude-ancient', { label: 'Ancient', hidden: true }),
      ],
      ...claude,
    },
    {
      id: 'bedrock',
      label: 'Bedrock',
      kind: 'bedrock',
      listable: false,
      checkedAt: null,
      ok: null,
      counts: { enabled: 1, new: 0, available: 0, hidden: 0, retired: 0 },
      models: [row('eu.x', { label: 'Bedrock X', enabled: true, upstream: 'unknown' })],
    },
  ],
  retired: [],
});

const setup = (over: Partial<React.ComponentProps<typeof ModelsTable>> = {}) => {
  const onChange = jest.fn();
  const props: React.ComponentProps<typeof ModelsTable> = {
    config,
    staged: EMPTY_STAGED as Staged,
    providerId: 'claude',
    catalog: catalogOf(),
    lang: 'en',
    canWrite: true,
    canManage: true,
    onChange,
    ...over,
  };
  const view = render(<ModelsTable {...props} />);
  return { ...view, onChange, props };
};

const line = (ref: string) => screen.getByTestId(`model-${ref}`);
const manage = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name: `Manage ${name}` }));

beforeEach(() => {
  jest.clearAllMocks();
  mockRefreshState = { isLoading: false };
});

describe('the model table', () => {
  it('has one row per model of the provider it is given, the provider a line of the row', () => {
    setup();
    const grid = screen.getByTestId('models-grid');
    expect(within(grid).getAllByRole('row').length).toBe(1 + 6); // the header and every model of Claude that is not hidden
    // A model reads by its name; the raw id is the tooltip, not a second line beside it.
    expect(line('claude/claude-opus-5').textContent).toContain('Opus');
    expect(line('claude/claude-opus-5').textContent).not.toContain('claude-opus-5');
    expect(within(line('claude/claude-opus-5')).getByTitle('claude-opus-5')).toBeTruthy();
    expect(screen.queryByTestId('model-bedrock/eu.x')).toBeNull();
  });

  it('says when the lists were read', () => {
    setup();
    expect(screen.getByTestId('models-read').textContent).toContain('3 hours ago');
  });

  it.each([
    ['auth', 'The provider refused the key.'],
    ['rate_limited', 'too many requests'],
    ['something_new', 'It could not be read.'],
  ])('says in words why a list could not be read: %s', (code, words) => {
    setup({ catalog: catalogOf({ ok: false, code }) });
    const note = screen.getByText(/Last read failed/);
    expect(note.textContent).toContain('Claude');
    expect(note.textContent).toContain(words);
  });

  it('states each model: offered, new, off, retired, with words and never a colour alone', () => {
    setup();
    expect(within(line('claude/claude-haiku-5')).getByText('Offered')).toBeTruthy();
    expect(within(line('claude/claude-sonnet-5')).getByText('New')).toBeTruthy();
    expect(within(line('claude/claude-sonnet-4')).getByText('Off')).toBeTruthy();
    const legacy = line('claude/claude-legacy');
    expect(within(legacy).getByText('Retired')).toBeTruthy();
    expect(legacy.textContent).toContain('Still used by Side');
    expect(legacy.textContent).toContain('choose another model');
    const old = line('claude/claude-old');
    expect(within(old).getByText('Retired')).toBeTruthy();
    expect(old.textContent).toContain('Nothing uses it');
  });

  it('says what a model is the default of from the voices and uses, and draws no column of who has it', () => {
    setup();
    expect(screen.getByTestId('model-default-claude/claude-opus-5').textContent).toBe(
      'Vera, Normal turns',
    );
    // The cards and quick prompts with no model of their own are written by the title model.
    expect(screen.getByTestId('model-default-claude/claude-haiku-5').textContent).toBe(
      'Conversation titles, Quick prompts, Approval cards',
    );
    expect(screen.queryByText('Given to')).toBeNull();
    expect(screen.queryByTestId('model-given-claude/claude-old')).toBeNull();
  });

  it('filters by what a person looks for, and keeps hidden models apart', () => {
    setup();
    expect(screen.queryByTestId('model-claude/claude-ancient')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'New (1)' }));
    expect(screen.getAllByTestId(/^model-claude\//)).toHaveLength(1);
    fireEvent.click(screen.getByRole('radio', { name: 'Hidden (1)' }));
    const ancient = line('claude/claude-ancient');
    fireEvent.click(within(ancient).getByRole('button', { name: 'Show Ancient again' }));
    expect(mockAction).toHaveBeenCalledWith({
      action: 'show',
      provider: 'claude',
      models: ['claude-ancient'],
    });
  });

  it('never draws a drop-down', () => {
    const { container } = setup();
    expect(container.querySelector('select')).toBeNull();
    expect(container.querySelector('[role="combobox"]')).toBeNull();
  });
});

describe('turning a model on', () => {
  it("stages the provider's whole list with the model appended, for the foot bar to review", () => {
    const { onChange } = setup();
    fireEvent.click(
      within(line('claude/claude-sonnet-5')).getByRole('button', { name: 'Enable Sonnet 5' }),
    );
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(
      ['models', 'providers', 0, 'models'],
      [...listed, { id: 'claude-sonnet-5', label: 'Sonnet 5' }],
    );
    expect(mockAction).not.toHaveBeenCalled();
  });

  it('shows a model whose turning on is staged as waiting to be saved, with no button left', () => {
    const staged = stage(
      EMPTY_STAGED,
      config,
      ['models', 'providers', 0, 'models'],
      [...listed, { id: 'claude-sonnet-5', label: 'Sonnet 5' }],
    );
    setup({ staged });
    const fresh = line('claude/claude-sonnet-5');
    expect(fresh.textContent).toContain('Enabled (waiting to be saved)');
    expect(within(fresh).queryByRole('button', { name: /^Enable/ })).toBeNull();
  });

  it('appends to the staged list, not the saved one, when a second model is turned on', () => {
    const first = [...listed, { id: 'claude-sonnet-5', label: 'Sonnet 5' }];
    const staged = stage(EMPTY_STAGED, config, ['models', 'providers', 0, 'models'], first);
    const { onChange } = setup({ staged });
    fireEvent.click(
      within(line('claude/claude-sonnet-4')).getByRole('button', { name: 'Enable Sonnet 4' }),
    );
    expect(onChange).toHaveBeenCalledWith(
      ['models', 'providers', 0, 'models'],
      [...first, { id: 'claude-sonnet-4', label: 'Sonnet 4' }],
    );
  });

  it('hides and marks as seen at once, without staging anything', () => {
    const { onChange } = setup();
    manage('Sonnet 5');
    fireEvent.click(screen.getByRole('button', { name: 'Hide Sonnet 5' }));
    expect(mockAction).toHaveBeenLastCalledWith({
      action: 'hide',
      provider: 'claude',
      models: ['claude-sonnet-5'],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Mark Sonnet 5 as seen' }));
    expect(mockAction).toHaveBeenLastCalledWith({
      action: 'seen',
      provider: 'claude',
      models: ['claude-sonnet-5'],
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('offers an off model that is not new no Mark as seen', () => {
    setup();
    manage('Sonnet 4');
    expect(screen.getByRole('button', { name: 'Hide Sonnet 4' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /as seen/ })).toBeNull();
  });
});

describe('what a model is the default of', () => {
  it('makes it the default of a voice or a use, staged where it is stored today', () => {
    const { onChange } = setup();
    manage('Haiku');
    const group = screen.getByRole('group', { name: 'Make it the default for' });
    fireEvent.click(within(group).getByRole('button', { name: 'Vera' }));
    expect(onChange).toHaveBeenCalledWith(['voices', 0, 'model'], 'claude/claude-haiku-5');
    fireEvent.click(within(group).getByRole('button', { name: 'Normal turns' }));
    expect(onChange).toHaveBeenLastCalledWith(
      ['models', 'routing', 'chat'],
      'claude/claude-haiku-5',
    );
    // It already is the title model: pressed, and a default is changed by choosing another model.
    expect(within(group).getByRole('button', { name: 'Conversation titles' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(group).getByRole('button', { name: 'Conversation titles' })).toBeDisabled();
  });

  it('makes it the default of a service through the service edits, and not of one that cannot take it', () => {
    const withResearch = {
      ...config,
      models: {
        ...config.models,
        services: {
          titles: { model: 'claude/claude-haiku-5' },
          research: { model: 'claude/claude-haiku-5' },
        },
      },
    };
    const { onChange } = setup({ config: withResearch });
    manage('Opus');
    const group = screen.getByRole('group', { name: 'Make it the default for' });
    fireEvent.click(within(group).getByRole('button', { name: 'Conversation titles' }));
    expect(onChange).toHaveBeenCalledWith(
      ['models', 'services', 'titles', 'model'],
      'claude/claude-opus-5',
    );
    // Opus is on a provider with a web search of its own, so research can take it too.
    expect(within(group).getByRole('button', { name: 'Web research' })).toBeEnabled();
  });

  it('does not offer research a model on a provider with no web search of its own, and says why', () => {
    const withResearch = {
      ...config,
      models: {
        ...config.models,
        services: { research: { model: 'claude/claude-haiku-5' } },
      },
    };
    setup({ config: withResearch, providerId: 'bedrock' });
    manage('Bedrock X');
    const group = screen.getByRole('group', { name: 'Make it the default for' });
    expect(within(group).getByRole('button', { name: 'Web research' })).toBeDisabled();
    expect(within(group).getByRole('button', { name: 'Normal turns' })).toBeEnabled();
    expect(screen.getByText(/other providers have no web search of their own/)).toBeTruthy();
  });

  it('lets a retired model that is still used be replaced for each thing that uses it', () => {
    const { onChange } = setup();
    manage('Legacy');
    expect(screen.getByText('Choose another model for Side')).toBeTruthy();
    const picker = screen.getByRole('radiogroup', { name: 'Choose another model for Side' });
    fireEvent.click(within(picker).getByRole('radio', { name: 'Haiku' }));
    expect(onChange).toHaveBeenCalledWith(['voices', 1, 'model'], 'claude/claude-haiku-5');
  });
});

describe('turning a model off', () => {
  it('stages it out of the provider and out of every role and member list that holds it', () => {
    const { onChange } = setup();
    manage('Old');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Old from the catalog' }));
    expect(onChange).toHaveBeenCalledWith(
      ['models', 'providers', 0, 'models'],
      listed.filter((m) => m.id !== 'claude-old'),
    );
    expect(onChange).toHaveBeenCalledWith(['roles', 1, 'models'], ['claude/claude-haiku-5']);
    expect(onChange).toHaveBeenCalledWith(['access', 'member', 'models'], []);
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('is not offered while a voice or the routing uses the model, and names what does', () => {
    setup();
    manage('Opus');
    expect(screen.getByRole('button', { name: 'Remove Opus from the catalog' })).toBeDisabled();
    expect(screen.getByText(/while Vera, Normal turns use it/)).toBeTruthy();
  });

  it("is not offered for a provider's last enabled model, which says so", () => {
    setup({ providerId: 'bedrock' });
    manage('Bedrock X');
    expect(
      screen.getByRole('button', { name: 'Remove Bedrock X from the catalog' }),
    ).toBeDisabled();
    expect(screen.getByText('A provider keeps at least one model.')).toBeTruthy();
  });

  it('is not offered for a model a role holds to someone who cannot change the role lists', () => {
    setup({ canManage: false });
    manage('Old');
    expect(screen.getByRole('button', { name: 'Remove Old from the catalog' })).toBeDisabled();
  });

  it('shows the removal as waiting to be saved', () => {
    const staged = stage(
      EMPTY_STAGED,
      config,
      ['models', 'providers', 0, 'models'],
      listed.filter((m) => m.id !== 'claude-old'),
    );
    setup({ staged });
    expect(line('claude/claude-old').textContent).toContain('Removal waiting to be saved');
  });
});

describe('reading the lists now', () => {
  it('reads the one provider through the refresh call', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Read this list again' }));
    expect(mockRefresh).toHaveBeenCalledWith({ provider: 'claude' });
  });

  it('is busy while a read runs', () => {
    mockRefreshState = { isLoading: true };
    setup();
    expect(screen.getByRole('button', { name: 'Reading all...' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('shows a refused call in words', () => {
    mockRefreshState = { isLoading: false, error: { message: 'Forbidden' } };
    setup();
    expect(screen.getByRole('alert').textContent).toContain('Forbidden');
  });
});

describe('a person who may only read', () => {
  it('sees every state, with no button that changes anything', () => {
    setup({ canWrite: false, canManage: false });
    expect(within(line('claude/claude-legacy')).getByText('Retired')).toBeTruthy();
    expect(within(line('claude/claude-sonnet-5')).getByText('New')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Read this list again' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Enable Sonnet 5' })).toBeDisabled();
    manage('Sonnet 4');
    expect(screen.getByRole('button', { name: 'Hide Sonnet 4' })).toBeDisabled();
  });
});
