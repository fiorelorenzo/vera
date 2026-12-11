import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import Backup from '../areas/Backup';
import type { AreaProps } from '../areas/types';
import type { BackupsAnswer } from '../useBackups';

const mockRequest = { get: jest.fn(), put: jest.fn(), post: jest.fn() };
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockRequest.get(...args),
    put: (...args: unknown[]) => mockRequest.put(...args),
    post: (...args: unknown[]) => mockRequest.post(...args),
  },
}));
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

const NEW_KEY = 'ab'.repeat(32);

const answer = (over: Partial<BackupsAnswer> = {}): BackupsAnswer => ({
  ok: true,
  supported: true,
  reason: null,
  dir: '/srv/backups',
  defaultDir: '/srv/backups',
  key: { present: true, fingerprint: 'abababab' },
  schedule: { every: 'off', at: '03:00', weekday: 0, keep: 7 },
  running: null,
  last: null,
  copies: [],
  ...over,
});

const props = { lang: 'en' } as AreaProps;

/** A page open on the Backup area: a fresh cache each time, as after a reload. */
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Backup {...props} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  for (const fn of Object.values(mockRequest)) {
    fn.mockReset();
  }
  mockRequest.get.mockResolvedValue(answer());
});

describe('the key of a first backup', () => {
  it('is shown once, with its warning, and not again when the page is opened afresh', async () => {
    mockRequest.post.mockResolvedValue({ ok: true, id: 'run-1', newKey: NEW_KEY });
    const first = open();
    fireEvent.click(await screen.findByRole('button', { name: 'Back up now' }));
    expect((await screen.findByTestId('backup-key')).textContent).toBe(NEW_KEY);
    expect(screen.getByText(/somewhere that is not this machine/)).toBeTruthy();
    first.unmount();

    open();
    await screen.findByRole('button', { name: 'Back up now' });
    expect(screen.queryByTestId('backup-key')).toBeNull();
  });

  it('is not shown for a backup made with a key that already existed', async () => {
    mockRequest.post.mockResolvedValue({ ok: true, id: 'run-2', newKey: null });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Back up now' }));
    await waitFor(() => expect(mockRequest.post).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('backup-key')).toBeNull();
  });
});

describe('a backup that is running', () => {
  it('shows its phase and cannot be started a second time', async () => {
    mockRequest.get.mockResolvedValue(
      answer({ running: { id: 'run-3', startedAt: '2026-11-01T10:00:00Z', phase: 'database' } }),
    );
    open();
    expect(await screen.findByText('Backing up: the database')).toBeTruthy();
    // The running backup's own line holds the one mark; the button is only unavailable.
    expect(screen.getByRole('button', { name: 'Back up now' })).toBeDisabled();
    expect(document.querySelectorAll('[data-button-mark]')).toHaveLength(0);
  });
});

describe('the phase of a running backup', () => {
  it('is worded from its id, and an id the page does not know is plain working', async () => {
    mockRequest.get.mockResolvedValue(
      answer({ running: { id: 'run-4', startedAt: '2026-11-01T10:00:00Z', phase: 'tree:state' } }),
    );
    open();
    expect(await screen.findByText('Backing up: working')).toBeTruthy();
  });
});

describe('saving where copies go', () => {
  it('shows the service’s own message when it refuses the folder', async () => {
    mockRequest.put.mockRejectedValue({
      response: {
        status: 400,
        data: { ok: false, code: 'invalid', message: 'That folder is not on this machine.' },
      },
    });
    open();
    const field = await screen.findByLabelText('Folder');
    fireEvent.change(field, { target: { value: 'nowhere' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    expect(await screen.findByText('That folder is not on this machine.')).toBeTruthy();
    expect(mockRequest.put).toHaveBeenCalledWith('/api/tenant/settings/backups/settings', {
      dir: 'nowhere',
    });
  });
});

describe('an installation that cannot make copies', () => {
  it('says why in one sentence and offers nothing to press', async () => {
    mockRequest.get.mockResolvedValue(
      answer({
        supported: false,
        reason: 'Backups need an installation made with Docker Compose.',
      }),
    );
    open();
    expect(
      await screen.findByText('Backups need an installation made with Docker Compose.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back up now' })).toBeNull();
  });
});
