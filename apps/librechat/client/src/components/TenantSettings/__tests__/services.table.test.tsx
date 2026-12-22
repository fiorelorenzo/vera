import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ServicesTable } from '../models/ServicesTable';
import { EMPTY_STAGED, stage } from '../ops';
import type { Staged } from '../ops';
import type { Account, AccountsAnswer } from '../accounts/types';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const mockGive = jest.fn();
jest.mock('../accounts/useAccounts', () => ({
  useAccountAccess: () => ({
    mutateAsync: mockGive,
    mutate: mockGive,
    isLoading: false,
    error: null,
  }),
}));

const everyModel = (...who: string[]) => who.map((entry) => ({ who: entry, models: ['*'] }));
jest.mock('../useTenantSettings', () => ({
  problemText: (error: { message?: string } | null) => error?.message ?? '',
}));

const config = {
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
      {
        id: 'plan',
        kind: 'subscription',
        service: 'claude',
        label: 'Claude plan',
        models: [{ id: 'plan-opus', label: 'Plan Opus' }],
      },
      {
        id: 'local',
        kind: 'openai-compatible',
        label: 'Local',
        baseURL: 'https://box.example/v1',
        credential: 'CONN_LOCAL_KEY',
        models: [{ id: 'llama', label: 'Llama' }],
      },
    ],
    services: {
      titles: { model: 'claude/haiku' },
      research: { model: 'plan/plan-opus' },
    },
  },
};

const account = (over: Partial<Account> = {}): Account => ({
  id: 'claude-ada.json',
  service: 'claude',
  label: 'Ada work',
  email: 'ada@example.com',
  state: 'ok',
  addedAt: null,
  mine: false,
  given: false,
  owner: null,
  name: null,
  grants: everyModel('ada@example.com'),
  windows: [],
  ...over,
});

const answer = (accounts: Account[] = [account()]): AccountsAnswer => ({
  proxy: { state: 'up' },
  services: ['claude'],
  accounts,
  people: ['ada@example.com'],
  serviceHolders: ['service:skills', 'service:research'],
});

const job = (id: string, fallback: string | null) => ({
  id,
  kind: id,
  path: ['models', 'services', id, 'model'],
  fallback,
});
const jobs = [
  job('skills', 'claude/opus'),
  job('research', 'claude/opus'),
  job('titles', 'claude/haiku'),
  job('cards', 'claude/haiku'),
  job('quickPrompts', 'claude/haiku'),
];

const setup = (over: Partial<React.ComponentProps<typeof ServicesTable>> = {}) => {
  const onChange = jest.fn();
  const view = render(
    <ServicesTable
      config={config}
      staged={EMPTY_STAGED as Staged}
      accounts={answer()}
      jobs={jobs}
      canWrite
      canManage
      onChange={onChange}
      {...over}
    />,
  );
  return { ...view, onChange };
};

const row = (id: string) => screen.getByTestId(`service-${id}`);

beforeEach(() => {
  jest.clearAllMocks();
});

describe('the services table', () => {
  it('is a table of one row per service, in order, with its name and a line of help', () => {
    setup();
    const rows = within(screen.getByRole('table', { name: 'Internal services' })).getAllByRole(
      'row',
    );
    // The header, then the five services.
    expect(rows).toHaveLength(6);
    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Service',
      'Model',
      'Who pays',
      'Actions',
    ]);
    expect(row('titles').textContent).toContain('Gives every conversation a title.');
  });

  it("checks the model the file names, and Vera's default, by its model, where it names none", () => {
    setup();
    const picker = within(row('titles')).getByRole('radiogroup', { name: 'Conversation titles' });
    expect(within(picker).getByRole('radio', { name: 'Haiku' })).toBeChecked();
    expect(within(picker).getByRole('radio', { name: 'Llama' })).toBeTruthy();
    expect(
      within(picker).getByRole('radio', { name: "Vera's default: Haiku (Claude)" }),
    ).not.toBeChecked();
    const skills = within(row('skills')).getByRole('radiogroup', { name: 'Learned skills' });
    expect(
      within(skills).getByRole('radio', { name: "Vera's default: Opus (Claude)" }),
    ).toBeChecked();
  });

  it('stages a chosen model at the service model path, and the default takes only the model out', () => {
    const { onChange } = setup();
    fireEvent.click(within(row('skills')).getByRole('radio', { name: 'Opus' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(['models', 'services', 'skills', 'model'], 'claude/opus');
    onChange.mockClear();
    fireEvent.click(
      within(row('titles')).getByRole('radio', { name: "Vera's default: Haiku (Claude)" }),
    );
    expect(onChange).toHaveBeenLastCalledWith(['models', 'services', 'titles', 'model'], undefined);
  });

  it('shows a staged choice over the file, and a pending return to the default', () => {
    const chosen = stage(
      EMPTY_STAGED,
      config,
      ['models', 'services', 'skills', 'model'],
      'claude/opus',
    );
    const { unmount } = setup({ staged: chosen });
    expect(
      within(within(row('skills')).getByRole('radiogroup')).getByRole('radio', { name: 'Opus' }),
    ).toBeChecked();
    unmount();
    const back = stage(EMPTY_STAGED, config, ['models', 'services', 'titles', 'model'], undefined);
    setup({ staged: back });
    expect(
      within(row('titles')).getByRole('radio', { name: "Vera's default: Haiku (Claude)" }),
    ).toBeChecked();
  });

  it('says so where no listed model can do the job', () => {
    setup({ jobs: [job('skills', null)] });
    expect(
      within(row('skills')).getByRole('radio', { name: 'No listed model can do this' }),
    ).toBeChecked();
  });

  it('leaves research out of the providers with no web search of their own, and says why in one line', () => {
    setup();
    const research = row('research');
    expect(within(research).getByRole('radio', { name: 'Opus' })).toBeTruthy();
    expect(within(research).getByRole('radio', { name: 'Plan Opus' })).toBeTruthy();
    expect(within(research).queryByRole('radio', { name: 'Llama' })).toBeNull();
    expect(
      within(research).getByText(/Only models on a Claude, OpenAI or Google key/),
    ).toBeTruthy();
    expect(within(row('titles')).getByRole('radio', { name: 'Llama' })).toBeTruthy();
  });

  it('changes nothing when the person may not write', () => {
    setup({ canWrite: false });
    expect(within(row('skills')).getByRole('radio', { name: 'Opus' })).toBeDisabled();
    expect(
      within(row('skills')).getByRole('radio', { name: "Vera's default: Opus (Claude)" }),
    ).toBeDisabled();
  });

  it('keeps every touch target at 44px and never scrolls sideways: the chips and the buttons carry min-h-11', () => {
    setup();
    const chip = within(row('titles'))
      .getByRole('radio', { name: 'Haiku' })
      .parentElement!.querySelector('span');
    expect(chip?.className).toContain('min-h-11');
    expect(
      within(row('research')).getByRole('button', { name: 'Manage Web research' }).className,
    ).toContain('min-h-11');
    // A row is one column under 768px, and the picker wraps its chips.
    expect(row('titles').className).toContain('grid-cols-1');
    expect(within(row('titles')).getByRole('radiogroup').innerHTML).toContain('flex-wrap');
  });
});

describe('who pays, per row', () => {
  it("names the provider's key for a model on an API-key provider, with no Manage", () => {
    setup({ config: { models: { ...config.models, services: {} } } });
    expect(row('research').textContent).toContain("The provider's key (Claude).");
    expect(within(row('research')).queryByRole('button', { name: /Manage/ })).toBeNull();
  });

  it('says a service with nothing to run on spends nothing', () => {
    setup({ jobs: [] });
    expect(row('skills').textContent).toContain('Off: it spends nothing.');
  });

  it('says the person whose chat it is pays for titles, with no picker of accounts, even on a plan', () => {
    setup({
      config: { models: { ...config.models, services: { titles: { model: 'plan/plan-opus' } } } },
    });
    expect(row('titles').textContent).toContain('The person whose chat it is.');
    expect(within(row('titles')).queryByRole('button', { name: /Manage/ })).toBeNull();
  });

  it('lists the accounts given to a service on a plan by name, and warns in words when there are none', () => {
    const { unmount } = setup({
      accounts: answer([account({ grants: everyModel('ada@example.com', 'service:research') })]),
    });
    expect(screen.getByTestId('service-accounts-research').textContent).toBe(
      'Ada work (ada@example.com)',
    );
    expect(screen.queryByTestId('service-warning-research')).toBeNull();
    unmount();
    setup();
    const warning = screen.getByTestId('service-warning-research');
    expect(warning.textContent).toContain('No account (Claude plan) is given to this service.');
    expect(warning.textContent).toContain('Until then web research answers with an error.');
  });

  it('does not pretend to know while the accounts are unread', () => {
    setup({ accounts: undefined });
    expect(row('research').textContent).toContain('have not been read');
    expect(screen.queryByTestId('service-warning-research')).toBeNull();
  });
});

describe('the Manage panel of a service', () => {
  const open = () =>
    fireEvent.click(within(row('research')).getByRole('button', { name: 'Manage Web research' }));

  it('lists the accounts of the plan, ticked where the service holds them, and saves only what changed', async () => {
    const spare = account({
      id: 'claude-bo.json',
      label: 'Bo',
      email: null,
      grants: everyModel('bo@example.com'),
    });
    const given = account({ grants: everyModel('ada@example.com', 'service:research') });
    setup({ accounts: answer([given, spare]) });
    open();
    const panel = screen.getByRole('group', { name: 'Accounts that pay for Web research' });
    expect(within(panel).getByRole('checkbox', { name: /Ada work/ })).toBeChecked();
    expect(within(panel).getByRole('checkbox', { name: /Bo/ })).not.toBeChecked();
    expect(
      within(row('research')).getByRole('button', { name: 'Save the accounts' }),
    ).toBeDisabled();
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Bo/ }));
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Ada work/ }));
    await act(async () => {
      fireEvent.click(within(row('research')).getByRole('button', { name: 'Save the accounts' }));
    });
    expect(mockGive).toHaveBeenCalledTimes(2);
    expect(mockGive).toHaveBeenCalledWith({
      id: 'claude-bo.json',
      grants: [
        { who: 'bo@example.com', models: ['*'] },
        { who: 'service:research', models: ['*'] },
      ],
    });
    expect(mockGive).toHaveBeenCalledWith({
      id: 'claude-ada.json',
      grants: [{ who: 'ada@example.com', models: ['*'] }],
    });
  });

  it('warns while nothing is ticked and says how to connect an account when the plan has none', () => {
    setup({ accounts: answer([]) });
    open();
    expect(screen.getByText(/No account of this plan is connected yet/)).toBeTruthy();
  });

  it('does not offer the accounts of the other plan', () => {
    setup({ accounts: answer([account({ id: 'gpt.json', service: 'codex', label: 'GPT user' })]) });
    open();
    expect(screen.queryByRole('checkbox', { name: /GPT user/ })).toBeNull();
  });

  it('is read only, with the reason in words, without the permission to manage people', () => {
    setup({ canManage: false });
    open();
    expect(screen.getByText(/Only someone who manages people/)).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: /Ada work/ })).toBeDisabled();
  });

  it("shows the service's own words when the save is refused, and stays open", async () => {
    mockGive.mockRejectedValueOnce({ message: 'That account is not yours to give.' });
    setup();
    open();
    fireEvent.click(screen.getByRole('checkbox', { name: /Ada work/ }));
    await act(async () => {
      fireEvent.click(within(row('research')).getByRole('button', { name: 'Save the accounts' }));
    });
    expect(screen.getByText('That account is not yours to give.')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Accounts that pay for Web research' })).toBeTruthy();
  });
});
