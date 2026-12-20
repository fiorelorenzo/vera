import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { AccountsTable } from '../models/AccountsTable';
import { EMPTY_STAGED } from '../ops';
import type { Staged } from '../ops';
import type { AccountsAnswer } from '../accounts/types';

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

const mockAccess = jest.fn();
jest.mock('../accounts/useAccounts', () => ({
  ...jest.requireActual('../accounts/useAccounts'),
  useAccountAccess: () => ({
    mutate: mockAccess,
    mutateAsync: mockAccess,
    isLoading: false,
    error: null,
  }),
  useRemoveAccount: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
}));
jest.mock('../useTenantSettings', () => ({
  useTestModel: () => ({ mutate: jest.fn(), isLoading: false, reset: jest.fn() }),
  useRefreshModels: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  useCatalogAction: () => ({ mutate: jest.fn(), isLoading: false, error: null }),
  problemText: (error: { message?: string } | null) => error?.message ?? '',
}));

const plan = {
  id: 'plan',
  kind: 'subscription',
  service: 'claude',
  label: 'Claude plan',
  models: [
    { id: 'plan-opus', label: 'Plan Opus' },
    { id: 'plan-haiku', label: 'Plan Haiku' },
    { id: 'plan-sonnet', label: 'Plan Sonnet' },
  ],
};

const key = {
  id: 'claude',
  kind: 'anthropic',
  label: 'Claude key',
  models: [
    { id: 'claude-opus-5', label: 'Opus' },
    { id: 'claude-haiku-5', label: 'Haiku' },
  ],
};

const config = {
  voices: [],
  servers: [],
  credentials: {},
  roles: [
    { name: 'Admins', admin: true, members: [] },
    { name: 'Sales', members: ['bo@example.com'] },
    // The older way to give a key's models: a role's own list of references.
    { name: 'Staff', members: [], models: ['claude/claude-opus-5', 'plan/plan-opus'] },
  ],
  access: { member: {} },
  models: {
    providers: [plan, key],
    routing: { chat: 'plan/plan-opus', memoryAgent: 'plan/plan-haiku' },
    titles: { language: 'conversation' },
    services: {},
  },
};

const account = (over: Record<string, unknown> = {}) => ({
  id: 'claude-tech.json',
  service: 'claude' as const,
  label: 'tech@example.com',
  name: 'Claude di Seaview',
  email: 'tech@example.com',
  state: 'ok' as const,
  addedAt: null,
  mine: false,
  given: false,
  owner: { id: 'u1', name: 'tech@example.com' },
  grants: [
    { who: 'ann@example.com', models: ['*'] },
    { who: 'bo@example.com', models: ['plan-opus'] },
    { who: 'role:Sales', models: ['plan-opus', 'plan-haiku'] },
  ],
  windows: [],
  ...over,
});

const answer = (over: Partial<AccountsAnswer> = {}): AccountsAnswer => ({
  proxy: { state: 'up' },
  services: ['claude'],
  accounts: [account()],
  people: ['ann@example.com', 'bo@example.com', 'cy@example.com'],
  roles: ['Sales', 'Staff', 'member'],
  serviceHolders: ['service:translation'],
  ...over,
});

const setup = (data: AccountsAnswer = answer(), over: Record<string, unknown> = {}) => {
  const onChange = jest.fn();
  const view = render(
    <AccountsTable
      accounts={{ isLoading: false, isError: false, data, refetch: jest.fn() }}
      proxyEnabled
      config={config}
      staged={EMPTY_STAGED as Staged}
      catalog={undefined}
      credentials={[]}
      modelTests={undefined}
      lang="en"
      revision="rev-1"
      canWrite
      canKeys
      canManage
      alerts={[0.8, 0.95]}
      readings={[]}
      removeBlocked={false}
      onChange={onChange}
      onJob={jest.fn()}
      onAdd={jest.fn()}
      onRemoveProvider={jest.fn()}
      addButton={null}
      {...over}
    />,
  );
  return { ...view, onChange };
};

const chips = (testId: string) =>
  within(screen.getByTestId(testId))
    .getAllByRole('listitem')
    .map((chip) => chip.textContent);

beforeEach(() => jest.clearAllMocks());

describe('who uses an account, with which models', () => {
  it('names the account as the administrator did, with its plan and address under it', () => {
    setup();
    const row = screen.getByTestId('account-claude-tech.json');
    expect(within(row).getByText('Claude di Seaview')).toBeTruthy();
    expect(row.textContent).toContain('Claude plan · tech@example.com');
  });

  it('draws one chip per grant, so two people on one account are told apart by their models', () => {
    setup();
    expect(chips('account-given-claude-tech.json')).toEqual([
      'ann@example.com · all models',
      'bo@example.com · 1 of 3 models',
      'Sales (role) · 2 of 3 models',
    ]);
  });

  it('says in amber that nobody uses an account, and not what it cannot know without an administrator', () => {
    setup(answer({ accounts: [account({ grants: [] })] }));
    expect(screen.getByTestId('account-given-claude-tech.json').textContent).toBe('Nobody yet');
  });

  it("still shows what a role's own model list gives of a key, as that role's grant, and that administrators have every model", () => {
    setup();
    expect(chips('provider-given-claude')).toEqual(['Staff (role) · 1 of 2 models']);
    expect(screen.getByTestId('provider-claude').textContent).toContain(
      'Administrators have every model.',
    );
  });
});

describe("a plan account's access grid", () => {
  const open = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Manage Claude di Seaview' }));
  const box = (name: string) => screen.getByRole('checkbox', { name });

  it('shows a row per person and role and a column per model of the plan, with an all-models box', () => {
    setup();
    open();
    const grid = screen.getByTestId('access-grid');
    expect(
      within(grid)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual([
      'Person or role',
      'All models',
      'Plan Opus',
      'Plan Haiku',
      'Plan Sonnet',
      'Actions',
    ]);
    expect(box('ann@example.com: all models')).toBeChecked();
    expect(box('ann@example.com: Plan Sonnet')).toBeChecked();
    expect(box('bo@example.com: Plan Opus')).toBeChecked();
    expect(box('bo@example.com: Plan Haiku')).not.toBeChecked();
    expect(box('Sales (role): Plan Haiku')).toBeChecked();
  });

  it('saves the name and the grants together, as one call', () => {
    setup();
    open();
    fireEvent.change(screen.getByLabelText('Name'), {
      target: { value: '  Claude  di Seaview 2 ' },
    });
    fireEvent.click(box('bo@example.com: Plan Haiku'));
    // Taking one model off a row that has every model leaves the other models.
    fireEvent.click(box('ann@example.com: Plan Opus'));
    fireEvent.click(screen.getByRole('button', { name: 'Save who uses it' }));
    expect(mockAccess).toHaveBeenCalledTimes(1);
    expect(mockAccess).toHaveBeenCalledWith({
      id: 'claude-tech.json',
      name: 'Claude di Seaview 2',
      grants: [
        { who: 'ann@example.com', models: ['plan-haiku', 'plan-sonnet'] },
        { who: 'bo@example.com', models: ['plan-opus', 'plan-haiku'] },
        { who: 'role:Sales', models: ['plan-opus', 'plan-haiku'] },
      ],
    });
  });

  it('drops a row when its last model is unticked, adds a person or a role with every model, and sends nothing until Save', () => {
    setup();
    open();
    expect(screen.getByRole('button', { name: 'Save who uses it' })).toBeDisabled();
    fireEvent.click(box('bo@example.com: Plan Opus'));
    expect(screen.queryByTestId('grant-bo@example.com')).toBeNull();
    fireEvent.change(screen.getByLabelText('Person, role or service'), {
      target: { value: 'role:Staff' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add the chosen person, role or service' }));
    fireEvent.change(screen.getByLabelText('Add someone else by email'), {
      target: { value: 'Cy@Example.com' },
    });
    fireEvent.click(
      within(screen.getByTestId('account-claude-tech.json')).getByRole('button', { name: 'Add' }),
    );
    expect(mockAccess).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save who uses it' }));
    expect(mockAccess).toHaveBeenCalledWith({
      id: 'claude-tech.json',
      name: 'Claude di Seaview',
      grants: [
        { who: 'ann@example.com', models: ['*'] },
        { who: 'role:Sales', models: ['plan-opus', 'plan-haiku'] },
        { who: 'role:Staff', models: ['*'] },
        { who: 'cy@example.com', models: ['*'] },
      ],
    });
  });

  it('gives a service every model only, and cannot be changed without users.manage', () => {
    setup(
      answer({ accounts: [account({ grants: [{ who: 'service:translation', models: ['*'] }] })] }),
    );
    open();
    expect(box('Translation: all models')).toBeDisabled();
    expect(box('Translation: Plan Opus')).toBeDisabled();
  });

  it('is read only without users.manage, with the reason in words', () => {
    setup(answer(), { canManage: false });
    open();
    expect(screen.getByText(/Only someone who manages people/)).toBeTruthy();
    expect(box('ann@example.com: Plan Opus')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save who uses it' })).toBeDisabled();
  });
});

describe("a key's access grid", () => {
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Manage Claude key' }));

  it("stages the grants of the provider and takes the key's models out of the role lists they came from, in the same stage", () => {
    const { onChange } = setup();
    open();
    // The Staff row is what the role's own list gave: the grid reads it as a grant to the role.
    expect(screen.getByRole('checkbox', { name: 'Staff (role): Opus' })).toBeChecked();
    fireEvent.change(screen.getByLabelText('Person, role or service'), {
      target: { value: 'role:Sales' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add the chosen person, role or service' }));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledWith(
      ['models', 'providers', 1, 'grants'],
      [
        { who: 'role:Staff', models: ['claude-opus-5'] },
        { who: 'role:Sales', models: ['*'] },
      ],
    );
    // Staff's list also names the plan's model: only this provider's reference goes.
    expect(onChange).toHaveBeenCalledWith(['roles', 2, 'models'], ['plan/plan-opus']);
  });

  it('stages the removal of the last row as no grants at all, and lists no service to give a key to', () => {
    const { onChange } = setup();
    open();
    expect(screen.queryByRole('option', { name: 'Translation' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Staff (role): Opus' }));
    expect(onChange).toHaveBeenCalledWith(['models', 'providers', 1, 'grants'], undefined);
    expect(onChange).toHaveBeenCalledWith(['roles', 2, 'models'], ['plan/plan-opus']);
  });

  it('cannot be changed without users.manage', () => {
    setup(answer(), { canManage: false });
    open();
    expect(screen.getByRole('checkbox', { name: 'Staff (role): Opus' })).toBeDisabled();
  });
});
