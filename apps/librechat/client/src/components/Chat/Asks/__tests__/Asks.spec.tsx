import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { GateAsk as GateAskModel, PasswordAsk } from '~/hooks/useTenantAsks';
import { TenantAskError } from '~/hooks/useTenantAsks';
import SecretAsk, { SENT_LINGER_MS } from '../SecretAsk';
import GateAsk from '../GateAsk';
import AskStack from '../AskStack';
import { forgetAnsweredHere, noteAnsweredHere } from '~/hooks/answeredHere';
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
  answerGate: jest.fn(),
};
jest.mock('~/hooks/useBrowserLive', () => ({ useBrowserPanelEnabled: () => mockPanel }));
let mockPanel = true;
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
  mockPanel = true;
  forgetAnsweredHere();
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

  it('scopes questions to a profile, to none, or to everything', () => {
    const asks = [password(), gate(), password({ id: 'gate-other', profile: 'seaview' })];
    expect(asksInScope(asks, { profile: 'personal' }).map((a) => a.id)).toEqual([GATE]);
    expect(asksInScope(asks, 'unscoped').map((a) => a.kind)).toEqual(['gate']);
    expect(asksInScope(asks, 'all')).toHaveLength(3);
    // No browser panel: the tasks panel shows the password requests too.
    expect(asksInScope(asks, 'unscoped', false)).toHaveLength(3);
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
      screen.getByRole('heading', { name: 'Password for portal.client.example' }),
    ).toBeTruthy();
    expect(screen.getByTestId('ask-secret-site').textContent).toContain(
      'https://portal.client.example',
    );
    expect(screen.getByText('personal')).toBeTruthy();
    expect(screen.getByText('Sign in')).toBeTruthy();
    const words = screen.getByTestId('ask-secret-model-words').textContent ?? '';
    expect(words).toContain('Portal login');
    expect(words).toContain("The assistant's own words, not checked");
    expect(screen.getByTestId('ask-secret-expiry').textContent).toBe('Expires in 5 min');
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
    expect(screen.getByTestId('action-card-chip').textContent).toBe('Sending');
    // Cancel is off while the value is on its way: the two never race.
    expect((screen.getByTestId('ask-secret-cancel') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => release());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByTestId('action-card-chip').textContent).toBe('Sent');
  });

  it('takes the keyboard to the field when it was opened from a push', () => {
    setup({}, { takeFocus: true });
    expect(document.activeElement).toBe(field());
  });

  it('speaks Italian when the head does', () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    setup();
    expect(
      screen.getByRole('heading', { name: 'Password per portal.client.example' }),
    ).toBeTruthy();
    expect(screen.getByTestId('ask-secret-send').textContent).toBe('Invia al browser');
  });
});

describe('GateAsk', () => {
  it('sends the option as the schema’s answer, shows the chosen one while sending, and says what was answered', async () => {
    jest.useFakeTimers();
    let release: () => void = () => undefined;
    const onAnswer = jest.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const onDone = jest.fn();
    const ask = gate();
    render(<GateAsk ask={ask} onAnswer={onAnswer} onDone={onDone} />);
    expect(screen.getByTestId('ask-gate-question').textContent).toBe('Which account should I use?');
    fireEvent.click(screen.getByTestId('ask-gate-option-1'));
    fireEvent.click(screen.getByTestId('ask-gate-option-0'));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith(ask.id, {
      action: 'accept',
      content: { answer: 'Personal' },
    });
    expect((screen.getByTestId('ask-gate-option-0') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('heading').textContent).toBe('A question is waiting for you');
    await act(async () => release());
    expect(screen.getByTestId('ask-gate-closed').textContent).toBe('Answered: Personal');
    // An answered card is not "a question is waiting": its title says what became of it.
    expect(screen.getByRole('heading').textContent).toBe('Question answered');
    act(() => {
      jest.advanceTimersByTime(5000);
    });
    expect(onDone).toHaveBeenCalledWith(ask.id);
  });

  it('is a text field when the gate offered no options', async () => {
    const onAnswer = jest.fn(async () => undefined);
    const ask = gate({ options: [] });
    render(<GateAsk ask={ask} onAnswer={onAnswer} takeFocus />);
    expect(document.activeElement).toBe(screen.getByTestId('ask-gate-input'));
    expect((screen.getByTestId('ask-gate-send') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('ask-gate-input'), {
      target: { value: '  the second one ' },
    });
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ask-gate-input').closest('form') as HTMLFormElement);
    });
    expect(onAnswer).toHaveBeenCalledWith(ask.id, {
      action: 'accept',
      content: { answer: 'the second one' },
    });
  });

  it('answers once: the chosen button carries the V, the others are off, and nothing is left to press after', async () => {
    let release: () => void = () => undefined;
    const onAnswer = jest.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const ask = gate({ options: ['Business', 'Personal', 'Neither'] });
    render(<GateAsk ask={ask} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByTestId('ask-gate-option-2'));
    expect(screen.getByTestId('ask-gate-option-2').getAttribute('aria-busy')).toBe('true');
    expect(screen.getByTestId('action-card-chip').textContent).toBe('Sending');
    // The chosen one is busy and ignores a second press; the others are off.
    fireEvent.click(screen.getByTestId('ask-gate-option-2'));
    fireEvent.click(screen.getByTestId('ask-gate-option-0'));
    fireEvent.click(screen.getByTestId('ask-gate-option-1'));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith(ask.id, {
      action: 'accept',
      content: { answer: 'Neither' },
    });
    await act(async () => release());
    expect(screen.queryByTestId('ask-gate-option-0')).toBeNull();
    expect(screen.queryByTestId('ask-gate-option-2')).toBeNull();
    expect(screen.getByTestId('action-card-chip').textContent).toBe('Answered');
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('sends a free-text answer once even when the form is submitted twice', async () => {
    let release: () => void = () => undefined;
    const onAnswer = jest.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const ask = gate({ options: [] });
    render(<GateAsk ask={ask} onAnswer={onAnswer} />);
    fireEvent.change(screen.getByTestId('ask-gate-input'), { target: { value: 'the second one' } });
    const form = screen.getByTestId('ask-gate-input').closest('form') as HTMLFormElement;
    await act(async () => {
      fireEvent.submit(form);
    });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ask-gate-send').getAttribute('aria-busy')).toBe('true');
    await act(async () => release());
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('keeps the question open and says why when the answer fails', async () => {
    const onAnswer = jest.fn().mockRejectedValue(new TenantAskError('unreachable', 0, 'x'));
    render(<GateAsk ask={gate()} onAnswer={onAnswer} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-gate-option-0'));
    });
    expect(screen.getByTestId('ask-gate-error').textContent).toContain('Nothing was sent');
    expect((screen.getByTestId('ask-gate-option-0') as HTMLButtonElement).disabled).toBe(false);
  });

  it('says so when the question was answered elsewhere or closed', () => {
    const { unmount } = render(<GateAsk ask={gate({ status: 'answered' })} onAnswer={jest.fn()} />);
    expect(screen.getByTestId('ask-gate-closed').textContent).toContain('Already answered');
    expect(screen.getByRole('heading').textContent).toBe('Question answered');
    expect(screen.queryByTestId('ask-gate-option-0')).toBeNull();
    unmount();
    render(<GateAsk ask={gate({ status: 'expired' })} onAnswer={jest.fn()} />);
    expect(screen.getByTestId('ask-gate-closed').textContent).toContain('closed');
    expect(screen.getByRole('heading').textContent).toBe('Question closed');
  });

  it('shows the worker’s text as plain text, never as markup', () => {
    render(
      <GateAsk
        ask={gate({ question: '<img src=x onerror=alert(1)> [click](https://evil.example)' })}
        onAnswer={jest.fn()}
      />,
    );
    expect(document.querySelector('img')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('GateAsk, a drafted card', () => {
  const drafted = gate({
    options: ['File it', 'Discard'],
    requestedSchema: {
      properties: {
        answer: { enum: ['File it', 'Discard'] },
        title: { title: 'Title', maxLength: 200, default: 'Export drops a row' },
        description: { title: 'Description', maxLength: 6000, default: 'Observed.' },
      },
    },
  });

  it('is filed as it is, or with what the person changed', async () => {
    const onAnswer = jest.fn().mockResolvedValue(undefined);
    render(<GateAsk ask={drafted} onAnswer={onAnswer} />);
    expect(screen.queryByTestId('ask-gate-field-title')).toBeNull();
    fireEvent.click(screen.getByTestId('ask-gate-edit'));
    const title = screen.getByTestId('ask-gate-field-title') as HTMLInputElement;
    expect(title.value).toBe('Export drops a row');
    fireEvent.input(title, { target: { value: 'Export drops the last row' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-gate-option-0'));
    });
    expect(onAnswer).toHaveBeenCalledWith(drafted.id, {
      action: 'accept',
      content: { answer: 'File it', title: 'Export drops the last row' },
    });
  });
});

describe('GateAsk, a lease’s question', () => {
  const lease = (over: Partial<GateAskModel> = {}) =>
    gate({
      question: 'The run asks to use the key "team-ssh" for the host prod.example.com. Allow it?',
      options: ['Allow once', 'Allow for 30 days', 'Deny'],
      lease: {
        secret: 'team-ssh',
        type: 'ssh-key',
        class: 'shared',
        scope: 'host:prod.example.com',
        asker: 'ENG-1149',
      },
      ...over,
    });

  it('says which key, for which host and who asks instead of the question’s text, and offers the three answers in words', () => {
    render(<GateAsk ask={lease()} onAnswer={jest.fn()} />);
    expect(screen.getByRole('heading').textContent).toBe('A key asks for your permission');
    const facts = screen.getByTestId('ask-lease').textContent ?? '';
    expect(facts).toContain('team-ssh');
    expect(facts).toContain('ssh-key · shared');
    expect(facts).toContain('host prod.example.com');
    expect(facts).toContain('ENG-1149');
    expect(screen.queryByTestId('ask-gate-question')).toBeNull();
    expect([0, 1, 2].map((i) => screen.getByTestId(`ask-gate-option-${i}`).textContent)).toEqual([
      'Allow once',
      'Allow for 30 days',
      'Deny',
    ]);
    expect(screen.getByTestId('ask-gate-option-2').getAttribute('data-variant')).toBe(
      'destructive-soft',
    );
    expect(screen.getByTestId('ask-lease-note').textContent).toMatch(
      /holds only for this key on this host/,
    );
  });

  it('answers with the service’s own words for the option, not the translated ones', async () => {
    const onAnswer = jest.fn().mockResolvedValue(undefined);
    const ask = lease();
    render(<GateAsk ask={ask} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByTestId('ask-gate-option-1'));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith(ask.id, {
        action: 'accept',
        content: { answer: ask.options[1] },
      }),
    );
    expect(screen.getByTestId('ask-gate-closed').textContent).toBe('Answered: Allow for 30 days');
  });

  it('has no longer yes to offer when the lease has no host or repository, and says so under the buttons', () => {
    render(
      <GateAsk
        ask={lease({
          options: ['Allow once', 'Deny'],
          lease: { secret: 'team-ssh', type: null, class: null, scope: null, asker: null },
        })}
        onAnswer={jest.fn()}
      />,
    );
    expect(screen.queryByTestId('ask-gate-option-2')).toBeNull();
    expect(screen.getByTestId('ask-lease-note').textContent).toMatch(/Each time it asks/);
    expect(screen.getByTestId('ask-lease').textContent).not.toMatch(/host|repository/);
  });

  it('speaks Italian when the head does', () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    render(<GateAsk ask={lease()} onAnswer={jest.fn()} />);
    expect(screen.getByRole('heading').textContent).toBe('Una chiave chiede il tuo permesso');
    expect(screen.getByTestId('ask-gate-option-1').textContent).toBe('Consenti per 30 giorni');
    expect(screen.getByTestId('ask-gate-option-2').textContent).toBe('Nega');
    expect(screen.getByTestId('ask-lease').textContent).toContain('host prod.example.com');
  });
});

describe('AskStack', () => {
  it('draws nothing while there is nothing to ask', () => {
    const { container } = render(<AskStack scope="all" />);
    expect(container.innerHTML).toBe('');
  });

  it('shows the questions of its scope, each in its own card', () => {
    mockHook.asks = [password(), password({ id: 'gate-other', profile: 'seaview' }), gate()];
    const { unmount } = render(<AskStack scope={{ profile: 'personal' }} />);
    expect(screen.getAllByTestId('ask-secret')).toHaveLength(1);
    expect(screen.queryByTestId('ask-gate')).toBeNull();
    unmount();
    render(<AskStack scope="unscoped" />);
    expect(screen.getAllByTestId('ask-gate')).toHaveLength(1);
    expect(screen.queryByTestId('ask-secret')).toBeNull();
    expect(screen.getByRole('region', { name: 'Questions waiting for you' })).toBeTruthy();
  });

  it('shows password requests in the tasks panel when the deployment has no browser panel', () => {
    mockPanel = false;
    const soon = new Date(Date.now() + 300_000).toISOString();
    mockHook.asks = [password({ expiresAt: soon }), gate()];
    render(<AskStack scope="unscoped" />);
    expect(screen.getAllByTestId('ask-secret')).toHaveLength(1);
    expect(screen.getAllByTestId('ask-gate')).toHaveLength(1);
  });

  it('shows only password requests in the chat card, whatever the profile', () => {
    const soon = new Date(Date.now() + 300_000).toISOString();
    mockHook.asks = [
      password({ expiresAt: soon }),
      password({ id: 'gate-other', profile: 'seaview', expiresAt: soon }),
      gate(),
    ];
    render(<AskStack scope="passwords" />);
    expect(screen.getAllByTestId('ask-secret')).toHaveLength(2);
    expect(screen.queryByTestId('ask-gate')).toBeNull();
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
    render(<AskStack scope="all" />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await waitFor(() => expect(screen.queryByTestId('ask-secret')).toBeNull());
  });

  it('draws no card for a gate answered in the run panel on this device, and still says "elsewhere" for one answered on another', () => {
    mockHook.asks = [gate({ status: 'answered', run: 'task-1' })];
    const { container, unmount } = render(<AskStack scope="unscoped" />);
    expect(screen.getByTestId('ask-gate-closed').textContent).toContain('on another device');
    unmount();
    noteAnsweredHere(mockHook.asks[0].id);
    const again = render(<AskStack scope="unscoped" />);
    expect(again.container.innerHTML).toBe('');
    expect(container.innerHTML).toBe('');
  });
});
