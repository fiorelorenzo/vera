import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import AccountsPanel from '../accounts/AccountsPanel';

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

let mockChoices: Array<{ kind: string; service?: string }> = [
  { kind: 'subscription', service: 'claude' },
  { kind: 'subscription', service: 'codex' },
];
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { modelChoices: mockChoices } }),
}));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockDelete = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const wrap = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } }, logger: quiet })}
    >
      <AccountsPanel lang="en" />
    </QueryClientProvider>,
  );

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const account = (over: Record<string, unknown> = {}) => ({
  id: 'claude-ada.json',
  service: 'claude',
  label: 'Ada work',
  name: null,
  email: 'ada@example.com',
  state: 'ok',
  addedAt: '2026-10-20T09:00:00.000Z',
  mine: true,
  given: true,
  owner: { id: 'u1', name: 'ada@example.com' },
  windows: [
    { id: '5h', label: '5 hours', utilization: 0.42, resetsAt: inHours(2) },
    { id: '7d', label: 'Weekly', utilization: 0.9, resetsAt: inHours(70) },
  ],
  ...over,
});
const answer = (over: Record<string, unknown> = {}) => ({
  proxy: { state: 'up' },
  services: ['claude'],
  accounts: [] as unknown[],
  ...over,
});

const openSpy = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  for (const fn of [mockGet, mockPost, mockDelete]) fn.mockReset();
  mockChoices = [
    { kind: 'subscription', service: 'claude' },
    { kind: 'subscription', service: 'codex' },
  ];
  window.open = openSpy;
});

describe('the list', () => {
  it('shows the one loader while the list is on its way, and nothing else of the block', () => {
    mockGet.mockReturnValue(new Promise(() => undefined));
    wrap();
    expect(screen.getByTestId('loading')).toBeInTheDocument();
    expect(screen.queryByTestId('accounts-panel')).toBeNull();
  });

  it('guides an empty list with a way to add the first account', async () => {
    mockGet.mockResolvedValue(answer());
    wrap();
    expect(await screen.findByText('No accounts yet')).toBeInTheDocument();
    expect(mockGet.mock.calls[0][0]).toBe('/api/tenant/accounts');
    expect(screen.getAllByRole('button', { name: 'Add account' })[0]).toBeEnabled();
  });

  it('draws each account with its plan, a state in words and both windows as bars with their reset', async () => {
    mockGet.mockResolvedValue(
      answer({
        accounts: [
          account(),
          account({
            id: 'codex-ada.json',
            service: 'codex',
            label: 'Ada ChatGPT',
            email: 'ada@example.com',
            state: 'expired',
            windows: [],
          }),
          account({ id: 'claude-bad.json', label: 'Broken', state: 'error', windows: [] }),
        ],
      }),
    );
    wrap();
    const rows = await screen.findAllByTestId('account-row');
    expect(rows).toHaveLength(3);
    const ok = rows[0];
    expect(within(ok).getByText('Ada work')).toBeInTheDocument();
    expect(ok).toHaveTextContent('Claude plan');
    expect(ok).toHaveTextContent('Your account');
    expect(ok).toHaveTextContent('Working');
    const meters = within(ok).getAllByRole('meter');
    expect(meters.map((m) => m.getAttribute('aria-valuenow'))).toEqual(['42', '90']);
    expect(meters[0]).toHaveAccessibleName('5-hour window');
    expect(meters[1]).toHaveAccessibleName('Weekly window');
    expect(ok.textContent).toMatch(/Resets in 2 hours/);
    const expired = rows.find((row) => row.textContent?.includes('Ada ChatGPT'))!;
    expect(expired).toHaveTextContent('Sign-in expired');
    expect(within(expired).queryByRole('meter')).toBeNull();
    expect(within(expired).getByRole('button', { name: 'Sign in again' })).toBeEnabled();
    const broken = rows.find((row) => row.textContent?.includes('Broken'))!;
    expect(broken).toHaveTextContent('Not working');
    expect(broken).toHaveTextContent('Sign in again');
    expect(within(broken).getByRole('button', { name: 'Sign in again' })).toBeEnabled();
  });

  it("names who connected each account and whom it is given to when the list is an administrator's, and says when nobody owns one", async () => {
    mockGet.mockResolvedValue(
      answer({
        people: ['bo@example.com', 'cy@example.com'],
        accounts: [
          account({
            mine: false,
            given: false,
            owner: { id: 'u2', name: 'bo@example.com' },
            name: 'Claude di Seaview',
            grants: [
              { who: 'bo@example.com', models: ['*'] },
              { who: 'role:Sales', models: ['m1'] },
              { who: 'role:member', models: ['*'] },
            ],
          }),
          account({
            id: 'claude-x.json',
            label: 'Loose',
            mine: false,
            given: false,
            owner: null,
            grants: [],
          }),
        ],
      }),
    );
    wrap();
    const rows = await screen.findAllByTestId('account-row');
    expect(rows[0]).toHaveTextContent('Connected by bo@example.com');
    expect(rows[0]).toHaveTextContent('Claude di Seaview');
    expect(rows[0]).toHaveTextContent('Given to bo@example.com, Sales (role), Everyone else');
    expect(rows[1]).toHaveTextContent('Nobody owns this account yet');
    expect(rows[1]).toHaveTextContent('Given to nobody: no chat spends it');
  });

  it('tells a person an account is given to them, without naming its owner or holders', async () => {
    mockGet.mockResolvedValue(
      answer({ accounts: [account({ mine: false, given: true, owner: null })] }),
    );
    wrap();
    const row = await screen.findByTestId('account-row');
    expect(row).toHaveTextContent('Given to you');
    expect(row).not.toHaveTextContent('Connected by');
    expect(within(row).queryByRole('button', { name: /Choose who uses/ })).toBeNull();
  });

  it('says in words that the proxy is down or not turned on, and does not offer to add', async () => {
    mockGet.mockResolvedValueOnce(answer({ proxy: { state: 'down' } }));
    const { unmount } = wrap();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'subscription proxy is not answering',
    );
    expect(screen.getByRole('button', { name: 'Add account' })).toBeDisabled();
    unmount();
    mockGet.mockResolvedValueOnce(answer({ proxy: { state: 'off' } }));
    wrap();
    expect(await screen.findByText(/not turned on for this installation/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Add account' })[0]).toBeDisabled();
  });

  it('says the list could not be read, with a retry that asks again', async () => {
    mockGet.mockRejectedValueOnce({ response: { status: 403 } }).mockResolvedValueOnce(answer());
    wrap();
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be read');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No accounts yet')).toBeInTheDocument();
  });
});

describe('removing an account', () => {
  it('asks first, says what it does, and sends the account by its encoded id', async () => {
    mockGet.mockResolvedValue(
      answer({ accounts: [account({ id: 'claude-ada@example.com.json' })] }),
    );
    mockDelete.mockResolvedValue({ ok: true });
    wrap();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Ada work' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Remove Ada work?');
    expect(dialog).toHaveTextContent('chats can no longer spend this account');
    expect(mockDelete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove account' }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete.mock.calls[0][0]).toBe('/api/tenant/accounts/claude-ada%40example.com.json');
  });
});

describe('adding an account', () => {
  const START = { state: 'st_1', url: 'https://claude.example/authorize?x=1', expiresIn: 300 };
  const PAGE = 'http://localhost:54545/callback?code=abc&state=st_1';

  const start = async (plan = 'ChatGPT plan') => {
    mockGet.mockImplementation((url: string) =>
      Promise.resolve(url.includes('/sign-in') ? { status: 'ok' } : answer()),
    );
    mockPost.mockResolvedValue(START);
    wrap();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Add account' }))[0]);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: new RegExp(`^${plan}`) }));
    return dialog;
  };

  it('picks a plan from cards, never a drop-down, and offers only the plans a model is set up for', async () => {
    mockChoices = [{ kind: 'subscription', service: 'claude' }];
    const dialog = await start('Claude plan');
    expect(document.querySelector('select')).toBeNull();
    expect(within(dialog).getByRole('radio', { name: /^ChatGPT plan/ })).toBeDisabled();
    expect(dialog).toHaveTextContent('No model of this plan is set up for you');
    expect(within(dialog).getByRole('button', { name: 'Next' })).toBeEnabled();
  });

  it('walks three steps: open the page and paste its address on one step, connect and see the account added', async () => {
    const dialog = await start('Claude plan');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next' }));
    await within(dialog).findByRole('button', { name: 'Open sign-in page' });
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/accounts/sign-in', { service: 'claude' });
    expect(dialog).toHaveTextContent('Step 2 of 3');
    expect(dialog).toHaveTextContent('shows a page that does not load');
    expect(dialog).toHaveTextContent('1. Open the sign-in page');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open sign-in page' }));
    expect(openSpy).toHaveBeenCalledWith(START.url, '_blank', 'noopener,noreferrer');

    const field = within(dialog).getByLabelText('2. Paste the address it ends on');
    expect(within(dialog).getByRole('button', { name: 'Connect' })).toBeDisabled();
    fireEvent.change(field, { target: { value: 'hello' } });
    expect(within(dialog).getByRole('alert')).toHaveTextContent('does not look like an address');
    expect(within(dialog).getByRole('button', { name: 'Connect' })).toBeDisabled();
    fireEvent.change(field, {
      target: { value: 'http://localhost:54545/callback?code=abc&state=other' },
    });
    expect(within(dialog).getByRole('alert')).toHaveTextContent('another sign-in');
    fireEvent.change(field, { target: { value: PAGE } });
    expect(within(dialog).queryByRole('alert')).toBeNull();

    mockPost.mockResolvedValueOnce({ status: 'wait' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
    await within(dialog).findByText(/account is connected/);
    expect(mockPost).toHaveBeenLastCalledWith('/api/tenant/accounts/sign-in/complete', {
      state: 'st_1',
      redirectUrl: PAGE,
    });
    expect(mockGet).toHaveBeenCalledWith('/api/tenant/accounts/sign-in?state=st_1');
    expect(within(dialog).getByRole('button', { name: 'Done' })).toBeEnabled();
    // Finished: closing it cancels nothing.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('asks before moving an account someone else holds: says who has it and moves it only on the answer', async () => {
    const dialog = await start('Claude plan');
    mockGet.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('/sign-in')
          ? {
              status: 'confirm',
              accountId: 'claude-zed.json',
              account: {
                label: 'zed@example.com',
                holders: ['ann@example.com', 'bob@example.com'],
              },
              canShare: false,
            }
          : answer(),
      ),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next' }));
    await within(dialog).findByRole('button', { name: 'Open sign-in page' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open sign-in page' }));
    fireEvent.change(within(dialog).getByLabelText('2. Paste the address it ends on'), {
      target: { value: PAGE },
    });
    mockPost.mockResolvedValueOnce({ status: 'wait' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));

    const alert = await within(dialog).findByText('zed@example.com is already connected');
    expect(alert).toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      'This account is already here, given to ann@example.com, bob@example.com. Keep it as it is, or give it to you instead?',
    );
    expect(dialog).toHaveTextContent('Nothing has changed yet');
    // Not an administrator: no way to share it, and nothing was sent yet.
    expect(within(dialog).queryByRole('button', { name: 'Add me to it' })).toBeNull();
    expect(mockPost).not.toHaveBeenCalledWith(
      '/api/tenant/accounts/sign-in/confirm',
      expect.anything(),
    );
    mockPost.mockResolvedValueOnce({ status: 'ok', accountId: 'claude-zed.json' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Give it to me instead' }));
    await within(dialog).findByText(/account is connected/);
    expect(mockPost).toHaveBeenLastCalledWith('/api/tenant/accounts/sign-in/confirm', {
      state: 'st_1',
      choice: 'move',
    });
  });

  it('leaves the account as it was when the answer is to keep it, and closes without cancelling anything', async () => {
    const dialog = await start('Claude plan');
    mockGet.mockImplementation((url: string) =>
      Promise.resolve(
        url.includes('/sign-in')
          ? {
              status: 'confirm',
              accountId: 'claude-zed.json',
              account: { label: 'zed@example.com', holders: ['ann@example.com'] },
              canShare: false,
            }
          : answer(),
      ),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next' }));
    await within(dialog).findByRole('button', { name: 'Open sign-in page' });
    fireEvent.change(within(dialog).getByLabelText('2. Paste the address it ends on'), {
      target: { value: PAGE },
    });
    mockPost.mockResolvedValueOnce({ status: 'wait' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
    await within(dialog).findByText('zed@example.com is already connected');
    mockPost.mockResolvedValueOnce({ status: 'cancelled' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep it as it is' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mockPost).toHaveBeenLastCalledWith('/api/tenant/accounts/sign-in/confirm', {
      state: 'st_1',
      choice: 'keep',
    });
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("shows the proxy's own words when the sign-in fails and starts a fresh one on retry", async () => {
    const dialog = await start('Claude plan');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Open sign-in page' }));
    fireEvent.change(within(dialog).getByLabelText('2. Paste the address it ends on'), {
      target: { value: PAGE },
    });
    mockPost.mockResolvedValueOnce({ status: 'error', error: 'state mismatch' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The sign-in did not finish: state mismatch',
    );
    mockPost.mockResolvedValueOnce({ ...START, state: 'st_2' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(dialog).toHaveTextContent('Step 2 of 3'));
    expect(mockPost).toHaveBeenLastCalledWith('/api/tenant/accounts/sign-in', {
      service: 'claude',
    });
  });

  it('cancels the sign-in at the proxy when the dialog is left before it ended', async () => {
    const dialog = await start('Claude plan');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next' }));
    await within(dialog).findByRole('button', { name: 'Open sign-in page' });
    mockDelete.mockResolvedValue({ ok: true });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete.mock.calls[0][0]).toBe('/api/tenant/accounts/sign-in?state=st_1');
  });

  it('shows the refusal in its own words when the sign-in cannot start', async () => {
    const dialog = await start('Claude plan');
    mockPost.mockRejectedValueOnce({
      response: { data: { message: 'The proxy is not turned on' } },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The proxy is not turned on',
    );
    expect(dialog).toHaveTextContent('Step 1 of 3');
  });
});

describe('a key of one’s own', () => {
  const keys = (over: Record<string, unknown> = {}) => ({
    offered: [{ provider: 'claude-key', label: 'Anthropic', kind: 'anthropic' }],
    mine: [] as unknown[],
    ...over,
  });

  it('is added from the same Add button: pick it, paste it, and it is sent once and held nowhere', async () => {
    mockChoices = [];
    mockGet.mockResolvedValue(answer({ keys: keys() }));
    mockPost.mockResolvedValue({ provider: 'claude-key' });
    wrap();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Add account' }))[0]);
    const dialog = screen.getByRole('dialog');
    /* With no plan on offer the two plans are not drawn. */
    expect(within(dialog).queryByRole('radio', { name: /Claude plan/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole('radio', { name: /Anthropic API key/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next' }));
    fireEvent.change(within(dialog).getByLabelText('Your Anthropic API key'), {
      target: { value: 'sk-own' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check and save' }));
    expect(await within(dialog).findByText(/The key works and is saved/)).toBeInTheDocument();
    expect(mockPost.mock.calls).toEqual([
      ['/api/tenant/accounts/keys', { provider: 'claude-key', key: 'sk-own' }],
    ]);
  });

  it('that the provider refuses stays unsaved, with the reason in words', async () => {
    mockGet.mockResolvedValue(answer({ keys: keys() }));
    mockPost.mockRejectedValue({
      response: { status: 422, data: { code: 'own_key_no_credit', message: 'english' } },
    });
    wrap();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Add account' }))[0]);
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: /Anthropic API key/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next' }));
    fireEvent.change(within(dialog).getByLabelText('Your Anthropic API key'), {
      target: { value: 'sk-empty' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check and save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('no credit or quota left');
  });

  it('that is switched off says why, and can be removed', async () => {
    mockGet.mockResolvedValue(
      answer({
        keys: keys({
          offered: [],
          mine: [
            {
              provider: 'claude-key',
              label: 'Anthropic',
              kind: 'anthropic',
              state: 'off',
              reason: 'permission',
              addedAt: '2026-12-01T10:00:00.000Z',
            },
          ],
        }),
      }),
    );
    mockDelete.mockResolvedValue({ removed: true });
    wrap();
    const row = await screen.findByTestId('own-key-row');
    expect(row).toHaveTextContent('the permission to use your own key was taken away');
    fireEvent.click(within(row).getByRole('button', { name: 'Remove Anthropic API key' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove key' }));
    await waitFor(() =>
      expect(mockDelete).toHaveBeenCalledWith('/api/tenant/accounts/keys/claude-key'),
    );
  });

  it('of somebody else is, for an administrator, only the fact that they have one', async () => {
    mockGet.mockResolvedValue(answer({ keys: keys({ holders: ['bea@example.com'] }) }));
    wrap();
    expect(await screen.findByTestId('key-holders')).toHaveTextContent(
      'Others with an API key of their own: bea@example.com.',
    );
    expect(screen.queryByTestId('own-key-row')).toBeNull();
  });
});
