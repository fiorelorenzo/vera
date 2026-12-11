import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { LinkAccountDialog } from '../linked/LinkAccountDialog';
import { LINKED_KEY } from '../useLinkedAccounts';
import type { Account, Flow, TelegramApp } from '../linked/ops';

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
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: () => null,
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
const mockDelete = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    put: (...args: unknown[]) => mockPut(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const ID = '0123456789abcdef01234567';
const BASE = '/api/tenant/settings/linked-accounts';
const flow = (over: Partial<Flow>): Flow => ({
  id: ID,
  kind: 'telegram',
  method: null,
  status: 'number',
  awaiting: 'phone',
  qr: null,
  pairingCode: null,
  codeVia: null,
  as: null,
  chats: null,
  errorCode: null,
  waitSeconds: null,
  expiresAt: '2026-10-30T10:10:00.000Z',
  ...over,
});
const accountOf = (over: Partial<Account> = {}): Account => ({
  kind: 'telegram',
  server: 'telegram-ann',
  owner: 'ann@example.com',
  mine: true,
  state: 'not-linked',
  as: null,
  blocked: null,
  canLink: true,
  canRemove: true,
  tools: [],
  flow: null,
  ...over,
});

/** What the list answers now; a test moves it as the service would. */
let listed: Account;
/** The installation's Telegram application, as the list answers it now. */
let application: TelegramApp;
const noKey: TelegramApp = { needsKey: false, keyPending: false, canSaveKey: true };
const answerNow = () => ({
  accounts: [listed],
  may: { add: { whatsapp: true, telegram: true } },
  telegram: application,
});
/** What a read of the flow answers when a test sets it; otherwise it answers what the last request of the page answered. */
let current: Flow | null;

const consoleSpies = ['log', 'info', 'warn', 'error', 'debug'].map((name) =>
  jest.spyOn(console, name as 'log').mockImplementation(() => undefined),
);

let client: QueryClient;
const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const open = (account: Account, onJob = jest.fn(), telegram: TelegramApp = noKey) => {
  listed = account;
  application = telegram;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } }, logger: quiet });
  // The list is already read when a person opens the dialog (the Connections page draws their rows from it).
  client.setQueryData(LINKED_KEY, answerNow());
  return render(
    <QueryClientProvider client={client}>
      <LinkAccountDialog account={account} onClose={jest.fn()} onJob={onJob} />
    </QueryClientProvider>,
  );
};

const tick = async (ms = 0) => {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
};

const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

/** Everything that left the page or stayed in its caches, as text: a secret must be in the body of its request and nowhere else. */
const everywhereButBodies = () =>
  JSON.stringify([
    mockGet.mock.calls,
    mockDelete.mock.calls,
    mockPost.mock.calls.map(([url]) => url),
    mockPut.mock.calls.map(([url]) => url),
    consoleSpies.map((spy) => spy.mock.calls),
    client
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey),
    client
      .getMutationCache()
      .getAll()
      .map((m) => [m.options.mutationKey, m.state.variables]),
  ]);

beforeEach(() => {
  jest.useFakeTimers();
  for (const fn of [mockGet, mockPost, mockPut, mockDelete]) fn.mockReset();
  for (const spy of consoleSpies) spy.mockClear();
  current = null;
  mockGet.mockImplementation((url: string) => {
    if (url === BASE) return Promise.resolve(answerNow());
    if (current) return Promise.resolve({ flow: current });
    const last = [...mockPost.mock.results].reverse().find((r) => r.type === 'return');
    return Promise.resolve(last?.value).then((answer) => answer ?? { flow: flow({}) });
  });
  mockDelete.mockResolvedValue({ flow: flow({ status: 'cancelled' }) });
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addListener: () => undefined,
    removeListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => jest.useRealTimers());

describe('the Telegram wizard', () => {
  it('asks for the number, then the code, and sends each only in the body of its request', async () => {
    mockPost
      .mockResolvedValueOnce({ flow: flow({ status: 'number', awaiting: 'phone' }) })
      .mockResolvedValueOnce({ flow: flow({ status: 'code', awaiting: 'code', codeVia: 'app' }) })
      .mockResolvedValueOnce({ flow: flow({ status: 'checking', awaiting: null }) });
    open(accountOf());
    await tick();
    expect(mockPost).toHaveBeenCalledWith(`${BASE}/flows`, { kind: 'telegram' });

    type('Telegram number', '+393331234567');
    fireEvent.click(screen.getByRole('button', { name: 'Send the code' }));
    await tick();
    expect(mockPost).toHaveBeenLastCalledWith(`${BASE}/flows/${ID}/input`, {
      field: 'phone',
      value: '+393331234567',
    });

    const code = screen.getByLabelText('Code') as HTMLInputElement;
    expect(code.getAttribute('inputmode')).toBe('numeric');
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    fireEvent.change(code, { target: { value: '48151' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check the code' }));
    expect(code.value).toBe('');
    await tick();
    expect(mockPost).toHaveBeenLastCalledWith(`${BASE}/flows/${ID}/input`, {
      field: 'code',
      value: '48151',
    });
    const seen = everywhereButBodies();
    expect(seen).not.toContain('48151');
    expect(seen).not.toContain('393331234567');
    expect(document.body.innerHTML).not.toContain('48151');
  });

  it('keeps the code step when a code is refused, empties the field and shows the reason under it', async () => {
    mockPost
      .mockResolvedValueOnce({ flow: flow({ status: 'code', awaiting: 'code', codeVia: 'app' }) })
      .mockResolvedValueOnce({
        flow: flow({ status: 'code', awaiting: 'code', errorCode: 'bad_code' }),
      });
    open(accountOf());
    await tick();
    const code = screen.getByLabelText('Code') as HTMLInputElement;
    fireEvent.change(code, { target: { value: '11111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check the code' }));
    await tick();
    expect(screen.getByText(/That code was not accepted/)).toBeTruthy();
    expect((screen.getByLabelText('Code') as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('button', { name: 'Link again' })).toBeNull();
  });

  it('keeps the number in its field when it is refused, so it can be corrected', async () => {
    mockPost
      .mockResolvedValueOnce({ flow: flow({ status: 'number', awaiting: 'phone' }) })
      .mockResolvedValueOnce({
        flow: flow({ status: 'number', awaiting: 'phone', errorCode: 'bad_phone' }),
      });
    open(accountOf());
    await tick();
    type('Telegram number', '3331234567');
    fireEvent.click(screen.getByRole('button', { name: 'Send the code' }));
    await tick();
    expect(screen.getByText(/That number was not accepted/)).toBeTruthy();
    expect((screen.getByLabelText('Telegram number') as HTMLInputElement).value).toBe('3331234567');
  });

  it('shows the password step only when Telegram asks for it, as a field that is never echoed', async () => {
    mockPost
      .mockResolvedValueOnce({ flow: flow({ status: 'password', awaiting: 'password' }) })
      .mockResolvedValueOnce({ flow: flow({ status: 'checking', awaiting: null }) });
    open(accountOf());
    await tick();
    const field = screen.getByLabelText('Two-step verification password') as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.getAttribute('autocomplete')).toBe('current-password');
    fireEvent.change(field, { target: { value: 'hunter2-pass' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(field.value).toBe('');
    await tick();
    expect(mockPost).toHaveBeenLastCalledWith(`${BASE}/flows/${ID}/input`, {
      field: 'password',
      value: 'hunter2-pass',
    });
    expect(everywhereButBodies()).not.toContain('hunter2-pass');
    expect(document.body.innerHTML).not.toContain('hunter2-pass');
  });

  it('ends on the real count of conversations once the flow reads linked', async () => {
    mockPost.mockResolvedValueOnce({ flow: flow({ status: 'checking', awaiting: null }) });
    open(accountOf());
    await tick();
    await tick();
    current = flow({ status: 'linked', awaiting: null, as: '@ada', chats: 42 });
    await tick(2_000);
    await tick();
    expect(screen.getByTestId('linked-done').textContent).toBe('Linked as @ada.');
    expect(screen.getByTestId('linked-chats').textContent).toBe('Conversations found: 42');
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
  });

  it('shows a hard failure with its own sentence and starts again from Link again', async () => {
    mockPost
      .mockResolvedValueOnce({ flow: flow({ status: 'code', awaiting: 'code' }) })
      .mockResolvedValueOnce({
        flow: flow({ status: 'failed', awaiting: null, errorCode: 'timeout' }),
      })
      .mockResolvedValueOnce({ flow: flow({ id: 'f'.repeat(24), status: 'number' }) });
    open(accountOf());
    await tick();
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: '22222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check the code' }));
    await tick();
    expect(screen.getByText(/took too long/)).toBeTruthy();
    expect(screen.queryByLabelText('Code')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Link again' }));
    await tick();
    expect(mockPost).toHaveBeenLastCalledWith(`${BASE}/flows`, { kind: 'telegram' });
  });

  it('counts a wait down and brings Link again back when it ends', async () => {
    mockPost.mockResolvedValueOnce({
      flow: flow({ status: 'failed', awaiting: null, errorCode: 'wait', waitSeconds: 90 }),
    });
    open(accountOf());
    await tick();
    // The countdown is drawn; a screen reader is given the length once, as a fixed sentence.
    expect(screen.getAllByText('Telegram asks you to wait 1:30 before trying again.')).toHaveLength(
      2,
    );
    const again = screen.getByRole('button', { name: 'Link again' }) as HTMLButtonElement;
    expect(again.disabled).toBe(true);
    await tick(30_000);
    expect(screen.getAllByText('Telegram asks you to wait 1:00 before trying again.')).toHaveLength(
      1,
    );
    expect(screen.getAllByText('Telegram asks you to wait 1:30 before trying again.')).toHaveLength(
      1,
    );
    await tick(60_000);
    expect((screen.getByRole('button', { name: 'Link again' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('cancels a flow that goes on when the dialog is closed', async () => {
    mockPost.mockResolvedValueOnce({ flow: flow({ status: 'code', awaiting: 'code' }) });
    open(accountOf());
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await tick();
    expect(mockDelete).toHaveBeenCalledWith(`${BASE}/flows/${ID}`);
  });

  it('opens on the key step when the installation holds no Telegram application, and sends the hash only in the body of the key request', async () => {
    mockPut.mockResolvedValueOnce({ saved: true, job: { id: 'job-1' } });
    mockPost.mockResolvedValueOnce({ flow: flow({ status: 'number' }) });
    const onJob = jest.fn();
    open(accountOf({ state: 'not-running' }), onJob, { ...noKey, needsKey: true });
    await tick();
    // No flow is started before the key is taken up.
    expect(mockPost).not.toHaveBeenCalled();
    type('API id', '123456');
    const hash = screen.getByLabelText('API hash') as HTMLInputElement;
    expect(hash.type).toBe('password');
    fireEvent.change(hash, { target: { value: 'a'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the key' }));
    expect(hash.value).toBe('');
    await tick();
    expect(mockPut).toHaveBeenCalledWith(`${BASE}/telegram/key`, {
      apiId: '123456',
      apiHash: 'a'.repeat(32),
    });
    expect(onJob).toHaveBeenCalledWith('job-1');
    // The service is starting with the key: the dialog waits for the list to say so, and only then starts the flow.
    expect(screen.getByText('Starting Telegram with the application')).toBeTruthy();
    expect(mockPost).not.toHaveBeenCalled();
    listed = accountOf({ state: 'not-linked' });
    application = noKey;
    await act(async () => {
      await client.invalidateQueries();
    });
    await tick();
    expect(mockPost).toHaveBeenCalledWith(`${BASE}/flows`, { kind: 'telegram' });
    expect(everywhereButBodies()).not.toContain('a'.repeat(32));
    expect(document.body.innerHTML).not.toContain('a'.repeat(32));
  });

  it('offers no key fields to a person who may not save keys, and says so', async () => {
    open(accountOf({ state: 'not-running' }), jest.fn(), {
      needsKey: true,
      keyPending: false,
      canSaveKey: false,
    });
    await tick();
    expect((screen.getByLabelText('API id') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('API hash') as HTMLInputElement).disabled).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Save the key' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText(/needs permission to manage keys/)).toBeTruthy();
  });

  it('takes up a flow a reloaded page found open, without starting another', async () => {
    current = flow({ status: 'code', awaiting: 'code' });
    open(accountOf({ flow: flow({ status: 'code', awaiting: 'code' }) }));
    await tick();
    expect(screen.getByLabelText('Code')).toBeTruthy();
    expect(mockPost).not.toHaveBeenCalled();
  });
});

describe('the WhatsApp wizard', () => {
  const wa = (over: Partial<Account> = {}) =>
    accountOf({ kind: 'whatsapp', server: 'whatsapp-ann', ...over });
  const waFlow = (over: Partial<Flow>) => flow({ kind: 'whatsapp', awaiting: null, ...over });

  it('starts with the page before the link, and asks the service for nothing until Next', async () => {
    open(wa());
    await tick();
    expect(screen.getByText(/approval card/)).toBeTruthy();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('on a desktop opens on the QR, with a text alternative and the way to link with a number', async () => {
    mockPost.mockResolvedValueOnce({
      flow: waFlow({ status: 'qr', method: 'qr', qr: 'data:image/png;base64,AAAA' }),
    });
    open(wa());
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await tick();
    expect(mockPost).toHaveBeenCalledWith(`${BASE}/flows`, { kind: 'whatsapp', method: 'qr' });
    const picture = screen.getByTestId('linked-qr') as HTMLImageElement;
    expect(picture.src).toContain('data:image/png');
    expect(picture.alt.length).toBeGreaterThan(10);
    expect(screen.getByRole('button', { name: 'Link with a phone number instead' })).toBeTruthy();
  });

  it('on a phone opens on the number, since a phone cannot scan its own screen, with the QR as the second option', async () => {
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addListener: () => undefined,
      removeListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    mockPost.mockResolvedValueOnce({
      flow: waFlow({ status: 'code', method: 'code', pairingCode: 'ABCD1234' }),
    });
    open(wa());
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await tick();
    // Nothing is asked of the service until the number is typed.
    expect(mockPost).not.toHaveBeenCalled();
    expect(screen.queryByTestId('linked-qr')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Scan a QR code from another screen instead' }),
    ).toBeTruthy();
    type('WhatsApp number', '+393331234567');
    fireEvent.click(screen.getByRole('button', { name: 'Get the code' }));
    await tick();
    expect(mockPost).toHaveBeenCalledWith(`${BASE}/flows`, {
      kind: 'whatsapp',
      method: 'code',
      phone: '+393331234567',
    });
    expect(screen.getByTestId('linked-pairing-code').textContent).toContain('ABCD');
    expect(everywhereButBodies()).not.toContain('393331234567');
  });

  it('replaces a link that exists when it is linked again', async () => {
    mockPost.mockResolvedValueOnce({
      flow: waFlow({ status: 'qr', method: 'qr', qr: 'data:image/png;base64,AAAA' }),
    });
    open(wa({ state: 'linked', as: '+393331234567' }));
    await tick();
    expect(screen.getByText(/\+393331234567 is linked now/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await tick();
    expect(mockPost).toHaveBeenCalledWith(`${BASE}/flows`, {
      kind: 'whatsapp',
      method: 'qr',
      replace: true,
    });
  });

  it('offers a new code after three that nobody scanned', async () => {
    mockPost.mockResolvedValueOnce({
      flow: waFlow({ status: 'qr', method: 'qr', qr: 'data:image/png;base64,AAAA' }),
    });
    open(wa());
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await tick();
    await tick();
    expect(screen.queryByRole('button', { name: 'Get a new code' })).toBeNull();
    for (const picture of ['BBBB', 'CCCC']) {
      current = waFlow({ status: 'qr', method: 'qr', qr: `data:image/png;base64,${picture}` });
      await tick(2_000);
      await tick();
    }
    expect(screen.getByRole('button', { name: 'Get a new code' })).toBeTruthy();
  });
});
