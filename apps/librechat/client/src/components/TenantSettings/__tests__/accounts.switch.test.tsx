import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SwitchAccounts } from '../accounts/SwitchAccounts';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const table = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const mockGet = jest.fn();
const mockPut = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { get: (...a: unknown[]) => mockGet(...a), put: (...a: unknown[]) => mockPut(...a) },
}));

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const held = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  service: 'claude',
  label: id,
  email: null,
  state: 'ok',
  addedAt: `2026-10-2${id.length}T09:00:00.000Z`,
  mine: true,
  given: true,
  owner: null,
  windows: [],
  ...over,
});
const wrap = (accounts: unknown[]) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } }, logger: quiet })}
    >
      <SwitchAccounts accounts={accounts as never} />
    </QueryClientProvider>,
  );
const preferences = (claude: { autoSwitch: boolean; account: string | null }) => ({
  preferences: { claude, codex: { autoSwitch: true, account: null } },
});

beforeEach(() => {
  mockGet.mockReset();
  mockPut.mockReset().mockResolvedValue({});
});

describe("the switch between a person's accounts", () => {
  it('shows nothing, and asks nothing, with one account of a plan', () => {
    wrap([held('a'), held('b', { service: 'codex' }), held('c', { given: false })]);
    expect(screen.queryByTestId('switch-accounts')).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('is on by default and turning it off saves at once, then offers the accounts to stay on', async () => {
    mockGet.mockResolvedValue(preferences({ autoSwitch: true, account: null }));
    wrap([held('a'), held('bb')]);
    const toggle = await screen.findByRole('switch', { name: /Switch accounts automatically/ });
    expect(toggle).toBeChecked();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/tenant/accounts/preferences', {
        service: 'claude',
        autoSwitch: false,
      }),
    );
  });

  it('with the switch off names the account the person stays on, and a choice is saved at once', async () => {
    mockGet.mockResolvedValue(preferences({ autoSwitch: false, account: null }));
    wrap([held('a'), held('bb')]);
    const group = await screen.findByRole('radiogroup', { name: /account to stay on/ });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'a' })).toBeChecked();
    expect(screen.getByText('Staying on a.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'bb' }));
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith('/api/tenant/accounts/preferences', {
        service: 'claude',
        account: 'bb',
      }),
    );
  });

  it("says so when the chosen account is no longer the person's", async () => {
    mockGet.mockResolvedValue(preferences({ autoSwitch: false, account: 'gone' }));
    wrap([held('a'), held('bb')]);
    expect(await screen.findByText(/not yours any more/)).toBeInTheDocument();
  });
});
