import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { GateAsk as GateAskModel, PasswordAsk } from '~/hooks/useTenantAsks';
import { TenantAskError } from '~/hooks/useTenantAsks';
import SecretAsk, { SENT_LINGER_MS } from '../SecretAsk';
import AskStack from '../AskStack';
import { asksInScope, isPlausiblePassword, minutesLeft } from '../askModel';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) =>
      ((globalThis as { __lang?: string }).__lang === 'it' ? it : en)[key]?.replace(
        /\{\{(\w+)\}\}/g,
        (_match: string, name: string) => String(values?.[name] ?? values?.[Number(name)] ?? ''),
      ) ?? key,
  };
});
jest.mock('@librechat/client', () => ({
  /** `Reveal`, which the cards arrive through, lives in packages/chat and draws its classes with the package's `cn`. */
  cn: (...classes: unknown[]) => classes.filter((c) => typeof c === 'string' && c !== '').join(' '),
  /** Like the library's: a `loading` button is busy and ignores a press, and stays enabled. */
  Button: ({
    children,
    variant,
    size: _size,
    loading,
    onClick,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
    size?: string;
    loading?: boolean;
  }) => (
    <button
      data-variant={variant}
      aria-busy={loading || undefined}
      onClick={loading === true ? undefined : onClick}
      {...props}
    >
      {children}
    </button>
  ),
}));

const mockHook = {
  asks: [] as Array<PasswordAsk | GateAskModel>,
  submitSecret: jest.fn(),
  cancelSecret: jest.fn(),
};
jest.mock('~/hooks/useTenantAsks', () => ({
  ...jest.requireActual('~/hooks/useTenantAsks'),
  useTenantAsks: () => mockHook,
}));

/** A value no other string in this file contains: the assertions look for it everywhere it must not be. */
const CANARY = 'Zq9-canary-PASSWORD-7731';
const NOW = Date.parse('2026-10-20T12:00:00Z');
const GATE = 'gate-0a1b2c3d-0000-4000-8000-000000000001';

const password = (over: Partial<PasswordAsk> = {}): PasswordAsk => ({
  id: GATE,
  kind: 'password',
  status: 'pending',
  createdAt: '2026-10-20T11:55:00Z',
  expiresAt: '2026-10-20T12:05:00Z',
  profile: 'personal',
  host: 'portal.client.example',
  origin: 'https://portal.client.example',
  label: 'Portal login',
  reason: 'to read the invoices',
  title: 'Sign in',
  initiator: 'person',
  ...over,
});

const gate = (over: Partial<GateAskModel> = {}): GateAskModel => ({
  id: 'gate-0a1b2c3d-0000-4000-8000-000000000002',
  kind: 'gate',
  status: 'pending',
  createdAt: '2026-10-20T11:55:00Z',
  question: 'Which account should I use?',
  options: ['Business', 'Personal'],
  profile: null,
  run: null,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockHook.asks = [];
  (globalThis as { __lang?: string }).__lang = 'en';
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

const field = () => screen.getByTestId('ask-secret-input') as HTMLInputElement;
const type = (value: string) => fireEvent.input(field(), { target: { value } });

describe('askModel', () => {
  it('knows what a password may look like and how long a request has left', () => {
    expect(isPlausiblePassword('1234567')).toBe(false);
    expect(isPlausiblePassword('12345678')).toBe(true);
    expect(isPlausiblePassword('a\nbcdefgh')).toBe(false);
    expect(isPlausiblePassword('x'.repeat(1025))).toBe(false);
    expect(minutesLeft('2026-10-20T12:05:00Z', NOW)).toBe(5);
    expect(minutesLeft('2026-10-20T11:00:00Z', NOW)).toBe(0);
    expect(minutesLeft('nope', NOW)).toBeNull();
  });

  it('draws cards for password requests only, of one profile or of all', () => {
    const asks = [password(), gate(), password({ id: 'gate-other', profile: 'seaview' })];
    expect(asksInScope(asks, { profile: 'personal' }).map((a) => a.id)).toEqual([GATE]);
    expect(asksInScope(asks, 'passwords').map((a) => a.id)).toEqual([GATE, 'gate-other']);
  });
});

describe('SecretAsk', () => {
  const setup = (
    over: Partial<PasswordAsk> = {},
    props: Partial<React.ComponentProps<typeof SecretAsk>> = {},
  ) => {
    const onSubmit = jest.fn(async () => undefined);
    const onCancel = jest.fn(async () => undefined);
    const onDone = jest.fn();
    render(
      <SecretAsk
        ask={password(over)}
        onSubmit={onSubmit}
        onCancel={onCancel}
        onDone={onDone}
        now={() => NOW}
        {...props}
      />,
    );
    return { onSubmit, onCancel, onDone };
  };

  it('shows what is asked from the service’s facts, and marks the assistant’s words as its own', () => {
    setup();
    expect(
      screen.getByRole('heading', {
        name: 'Vera asks for your password for portal.client.example',
      }),
    ).toBeTruthy();
    expect(screen.getByTestId('ask-secret-site').textContent).toContain(
      'https://portal.client.example',
    );
    expect(screen.getByText('personal')).toBeTruthy();
    expect(screen.getByText('Sign in')).toBeTruthy();
    const words = screen.getByTestId('ask-secret-model-words').textContent ?? '';
    expect(words).toContain('Portal login');
    expect(words).toContain("The assistant's own words, not checked");
    expect(screen.getByTestId('ask-secret-expiry').textContent?.trim()).toBe('Expires in 5 min.');
    // The facts are behind "Details", closed until asked for.
    expect(screen.getByTestId('ask-secret-details').hidden).toBe(true);
    fireEvent.click(screen.getByTestId('ask-secret-details-toggle'));
    expect(screen.getByTestId('ask-secret-details').hidden).toBe(false);
  });

  it('is one field and one button, shaped so a password manager does not offer to save it', () => {
    setup();
    const input = field();
    expect(input.type).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('one-time-code');
    expect(input.getAttribute('data-1p-ignore')).not.toBeNull();
    expect(input.getAttribute('data-lpignore')).toBe('true');
    expect((screen.getByTestId('ask-secret-send') as HTMLButtonElement).disabled).toBe(true);
    type('short');
    expect((screen.getByTestId('ask-secret-send') as HTMLButtonElement).disabled).toBe(true);
    type(CANARY);
    expect((screen.getByTestId('ask-secret-send') as HTMLButtonElement).disabled).toBe(false);
  });

  it('sends exactly what was typed, clears the field, says it was sent, and folds away after a moment', async () => {
    jest.useFakeTimers();
    const { onSubmit, onDone } = setup();
    type(CANARY);
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-secret-form'));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(GATE, CANARY);
    expect(screen.getByTestId('ask-secret-closed').textContent).toContain('Sent.');
    expect(document.body.innerHTML).not.toContain(CANARY);
    expect(onDone).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(SENT_LINGER_MS + 10);
    });
    expect(onDone).toHaveBeenCalledWith(GATE);
  });

  it('keeps the field and says what went wrong when the send fails, and sends again on retry', async () => {
    const onSubmit = jest
      .fn()
      .mockRejectedValueOnce(new TenantAskError('badValue', 422, 'x'))
      .mockResolvedValueOnce(undefined);
    setup({}, { onSubmit });
    type(CANARY);
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-secret-form'));
    });
    expect(screen.getByTestId('ask-secret-error').textContent).toContain('8 to 1024 characters');
    expect(field().value).toBe(CANARY);
    expect(screen.getByTestId('ask-secret-send').textContent).toBe('Try again');
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-secret-form'));
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('ask-secret-closed')).toBeTruthy();
  });

  it('does not send a second time while one is in flight', async () => {
    let release: () => void = () => undefined;
    const onSubmit = jest.fn(() => new Promise<void>((resolve) => (release = resolve)));
    setup({}, { onSubmit });
    type(CANARY);
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-secret-form'));
    });
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-secret-form'));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ask-secret-send').textContent).toContain('Sending');
    await act(async () => release());
  });

  it('cancels from the same card and sends nothing', async () => {
    const { onCancel, onSubmit } = setup();
    type(CANARY);
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-secret-cancel'));
    });
    expect(onCancel).toHaveBeenCalledWith(GATE);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('ask-secret-closed').textContent).toContain('Cancelled');
    expect(document.body.innerHTML).not.toContain(CANARY);
  });

  it('says so when it was answered elsewhere, cancelled or expired, and when its own clock ran out', () => {
    for (const [status, words] of [
      ['answered', 'Already answered, on another device'],
      ['cancelled', 'Cancelled'],
      ['expired', 'expired'],
    ] as const) {
      const { unmount } = render(
        <SecretAsk
          ask={password({ status })}
          onSubmit={jest.fn()}
          onCancel={jest.fn()}
          now={() => NOW}
        />,
      );
      expect(screen.getByTestId('ask-secret-closed').textContent).toContain(words);
      unmount();
    }
    render(
      <SecretAsk
        ask={password({ expiresAt: '2026-10-20T11:59:00Z' })}
        onSubmit={jest.fn()}
        onCancel={jest.fn()}
        now={() => NOW}
      />,
    );
    expect(screen.getByTestId('ask-secret-closed').textContent).toContain('expired');
    expect(screen.queryByTestId('ask-secret-input')).toBeNull();
  });

  it('keeps the typed value out of the page, the storage and every log, whatever the send ends in', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation(() => undefined),
    );
    const onSubmit = jest
      .fn()
      .mockRejectedValueOnce(new Error(`the service echoed ${CANARY}`))
      .mockResolvedValueOnce(undefined);
    setup({}, { onSubmit });
    type(CANARY);
    expect(document.body.innerHTML).not.toContain(CANARY);
    fireEvent.click(screen.getByRole('button', { name: 'Show the password' }));
    expect(document.body.innerHTML).not.toContain(CANARY);
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-secret-form'));
    });
    // A failure is said in the card's own words: what the service answered is never drawn.
    expect(screen.getByTestId('ask-secret-error').textContent).toContain('Nothing was sent');
    expect(document.body.innerHTML).not.toContain(CANARY);
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-secret-form'));
    });
    expect(onSubmit).toHaveBeenNthCalledWith(2, GATE, CANARY);
    const kept = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
    expect(kept.join('')).not.toContain(CANARY);
    expect(document.body.innerHTML).not.toContain(CANARY);
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(CANARY);
      spy.mockRestore();
    }
  });

  it('draws the send in the card’s button: the V inside it while the value goes, nothing else sent', async () => {
    let release: () => void = () => undefined;
    const onSubmit = jest.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const { onCancel } = setup({}, { onSubmit });
    type(CANARY);
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-secret-form'));
    });
    expect(screen.getByTestId('ask-secret-send').getAttribute('aria-busy')).toBe('true');
    expect(screen.getByTestId('ask-secret').getAttribute('data-tone')).toBe('waiting');
    // "No" is off while the value is on its way: the two never race.
    expect((screen.getByTestId('ask-secret-cancel') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => release());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByTestId('ask-secret-closed').textContent).toContain('Sent.');
  });

  it('takes the keyboard to the field when it was opened from a push', () => {
    setup({}, { takeFocus: true });
    expect(document.activeElement).toBe(field());
  });

  it('speaks Italian when the head does', () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    setup();
    expect(
      screen.getByRole('heading', { name: 'Vera ti chiede la password di portal.client.example' }),
    ).toBeTruthy();
    expect(screen.getByTestId('ask-secret-send').textContent).toBe('Invia la password');
  });
});

describe('AskStack', () => {
  it('draws nothing while there is no password request', () => {
    mockHook.asks = [gate()];
    const { container } = render(<AskStack scope="passwords" />);
    expect(container.innerHTML).toBe('');
  });

  it('shows the requests of its scope, each in its own card', () => {
    const soon = new Date(Date.now() + 300_000).toISOString();
    mockHook.asks = [
      password({ expiresAt: soon }),
      password({ id: 'gate-other', profile: 'seaview', expiresAt: soon }),
      gate(),
    ];
    const { unmount } = render(<AskStack scope={{ profile: 'personal' }} />);
    expect(screen.getAllByTestId('ask-secret')).toHaveLength(1);
    expect(screen.getByRole('region', { name: 'Questions waiting for you' })).toBeTruthy();
    unmount();
    render(<AskStack scope="passwords" />);
    expect(screen.getAllByTestId('ask-secret')).toHaveLength(2);
  });

  it('wires a card to the hook’s answers and focuses the one a deep link names', async () => {
    mockHook.asks = [password({ expiresAt: new Date(Date.now() + 300_000).toISOString() })];
    mockHook.submitSecret.mockResolvedValue(undefined);
    render(<AskStack scope={{ profile: 'personal' }} focusId={GATE} />);
    expect(document.activeElement).toBe(field());
    type(CANARY);
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-secret-form'));
    });
    expect(mockHook.submitSecret).toHaveBeenCalledWith(GATE, CANARY);
  });

  it('folds a card away when it is closed and then forgets it', async () => {
    jest.useFakeTimers();
    mockHook.asks = [password({ status: 'cancelled' })];
    render(<AskStack scope="passwords" />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await waitFor(() => expect(screen.queryByTestId('ask-secret')).toBeNull());
  });
});
