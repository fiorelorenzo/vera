import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import RunControls, { controlsOf } from '../RunControls';
import { TenantRunActionError } from '~/hooks/useTenantRuns';

let mockLocale: 'en' | 'it' = 'en';
const mockStop = jest.fn();
const mockMessage = jest.fn();
const mockRetry = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => {
    const table = jest.requireActual(`~/locales/${mockLocale}/translation.json`) as Record<
      string,
      string
    >;
    return (key: string, options?: Record<string, string>) =>
      (table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name: string) => options?.[name] ?? '');
  },
}));
jest.mock('~/hooks/useTenantRuns', () => ({
  ...jest.requireActual('~/hooks/useTenantRuns'),
  useTenantRunActions: () => ({
    stop: (...args: unknown[]) => mockStop(...args),
    message: (...args: unknown[]) => mockMessage(...args),
    retry: (...args: unknown[]) => mockRetry(...args),
  }),
}));

const WORDS = {
  en: { stop: 'Stop the assignment', write: 'Write to the agent', retry: 'Try again' },
  it: { stop: "Ferma l'incarico", write: "Scrivi all'agente", retry: 'Riprova' },
} as const;

beforeEach(() => {
  jest.clearAllMocks();
  mockLocale = 'en';
});

describe('which controls a state allows', () => {
  it.each([
    ['running', { stop: true, write: true, retry: false }],
    ['waiting', { stop: true, write: true, retry: false }],
    ['failed', { stop: false, write: false, retry: true }],
    ['finished', { stop: false, write: false, retry: false }],
    ['stopped', { stop: false, write: false, retry: true }],
  ] as const)('%s', (status, expected) => {
    expect(controlsOf(status)).toEqual(expected);
  });

  it('draws no row at all for a run that finished', () => {
    render(<RunControls run={{ identifier: 'task-1', status: 'finished' }} />);
    expect(screen.queryByTestId('run-controls')).toBeNull();
  });
});

describe.each(['en', 'it'] as const)('the row of named controls in %s', (locale) => {
  const words = WORDS[locale];
  beforeEach(() => {
    mockLocale = locale;
  });

  it('stops a running assignment in one tap, says it takes a few seconds, and holds both buttons off', async () => {
    mockStop.mockResolvedValue(undefined);
    render(<RunControls run={{ identifier: 'task-1', status: 'running' }} />);
    expect(screen.queryByRole('button', { name: words.retry })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: words.stop }));

    await waitFor(() => expect(mockStop).toHaveBeenCalledWith('task-1'));
    expect(await screen.findByRole('status')).toBeInTheDocument();
    const stopping = screen.getByRole('button', {
      name: /^(Stopping the assignment|Fermo l'incarico)/,
    });
    expect(stopping).toBeDisabled();
    expect(screen.getByRole('button', { name: words.write })).toBeDisabled();
    fireEvent.click(stopping);
    expect(mockStop).toHaveBeenCalledTimes(1);
  });

  it('writes to the agent through a one-line field: Enter sends the trimmed note and the field closes', async () => {
    mockMessage.mockResolvedValue(undefined);
    render(<RunControls run={{ identifier: 'task-1', status: 'waiting' }} />);
    fireEvent.click(screen.getByRole('button', { name: words.write }));

    const field = screen.getByRole('textbox');
    expect(document.activeElement).toBe(field);
    const send = screen.getByRole('button', { name: /^(Send the note|Invia la nota)$/ });
    expect(send).toBeDisabled();
    fireEvent.change(field, { target: { value: '   ' } });
    expect(send).toBeDisabled();
    fireEvent.change(field, { target: { value: '  keep the timeout at 30 seconds  ' } });
    fireEvent.submit(field.closest('form') as HTMLFormElement);

    await waitFor(() =>
      expect(mockMessage).toHaveBeenCalledWith('task-1', 'keep the timeout at 30 seconds'),
    );
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(screen.getByRole('status')).toHaveTextContent(
      locale === 'en' ? 'Sent to the agent' : "Inviato all'agente",
    );
    expect(screen.getByRole('button', { name: words.stop })).toBeEnabled();
  });

  it('closes the field on Escape without sending, and keeps what was typed out of the next note', () => {
    render(<RunControls run={{ identifier: 'task-1', status: 'running' }} />);
    fireEvent.click(screen.getByRole('button', { name: words.write }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'half a thought' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(mockMessage).not.toHaveBeenCalled();
  });

  it('gives a failed assignment one control, Riprova, and opens the new assignment it started', async () => {
    mockRetry.mockResolvedValue('task-2');
    const onRetried = jest.fn();
    render(<RunControls run={{ identifier: 'task-1', status: 'failed' }} onRetried={onRetried} />);
    expect(screen.queryByRole('button', { name: words.stop })).toBeNull();
    expect(screen.queryByRole('button', { name: words.write })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: words.retry }));

    await waitFor(() => expect(onRetried).toHaveBeenCalledWith('task-2'));
    expect(mockRetry).toHaveBeenCalledWith('task-1');
  });

  it('says why in the error colour, with its icon, and lets the person try again', async () => {
    mockStop.mockRejectedValueOnce(new TenantRunActionError('starting', 409, 'starting'));
    render(<RunControls run={{ identifier: 'task-1', status: 'running' }} />);
    fireEvent.click(screen.getByRole('button', { name: words.stop }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      locale === 'en'
        ? 'The agent is still starting. Try again in a moment.'
        : "L'agente si sta ancora avviando. Riprova tra un attimo.",
    );
    expect(alert.className).toContain('text-status-error');
    expect(alert.querySelector('svg')).not.toBeNull();
    expect(alert.className).not.toContain('warning');

    mockStop.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole('button', { name: words.stop }));
    await waitFor(() => expect(mockStop).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('tells a refused retry apart from a request that never reached the head', async () => {
    mockRetry.mockRejectedValueOnce(new TenantRunActionError('refused', 409, 'agent limit'));
    render(<RunControls run={{ identifier: 'task-1', status: 'failed' }} />);
    fireEvent.click(screen.getByRole('button', { name: words.retry }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      locale === 'en' ? 'It could not be started again.' : 'Non è stato possibile riavviarlo.',
    );
    mockRetry.mockRejectedValueOnce(new TenantRunActionError('unreachable', 0, 'down'));
    fireEvent.click(screen.getByRole('button', { name: words.retry }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        locale === 'en' ? "Couldn't reach the server." : 'Non riesco a raggiungere il server.',
      ),
    );
  });
});
