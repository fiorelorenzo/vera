import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Updates from '../areas/Updates';
import type { AreaProps } from '../areas/types';
import type { UpdatesAnswer } from '../useUpdates';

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

const running = (over: Partial<NonNullable<UpdatesAnswer['update']>> = {}) => ({
  id: 'u-1',
  kind: 'update' as const,
  to: '1.5.0',
  startedAt: '2026-11-01T10:00:00Z',
  finishedAt: null,
  phase: 'pulling',
  outcome: 'running' as const,
  message: null,
  agentsRunning: 0,
  ...over,
});

const answer = (over: Partial<UpdatesAnswer> = {}): UpdatesAnswer => ({
  ok: true,
  supported: true,
  reason: null,
  running: { version: '1.4.0', installedAt: null },
  newest: { version: '1.5.0' },
  newer: true,
  checkedAt: null,
  checkError: null,
  previous: null,
  update: null,
  ...over,
});

const props = { lang: 'en' } as AreaProps;
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Updates {...props} />
    </QueryClientProvider>,
  );
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

beforeEach(() => {
  jest.useRealTimers();
  for (const fn of Object.values(mockRequest)) {
    fn.mockReset();
  }
  mockRequest.get.mockResolvedValue(answer());
});

describe('the state of the installation', () => {
  it('offers the newer version, and posts the update without a version so the service takes the newest', async () => {
    mockRequest.post.mockResolvedValue({ ok: true, id: 'u-1' });
    open();
    expect(await screen.findByText('Version 1.5.0 is available')).toBeTruthy();
    fireEvent.click(button('Update to 1.5.0'));
    await waitFor(() =>
      expect(mockRequest.post).toHaveBeenCalledWith('/api/tenant/settings/updates/run', {}),
    );
  });

  it('cannot update when nothing newer exists', async () => {
    mockRequest.get.mockResolvedValue(answer({ newer: false, newest: { version: '1.4.0' } }));
    open();
    expect(await screen.findByText('Up to date')).toBeTruthy();
    expect(button('Update to 1.4.0').disabled).toBe(true);
  });

  it('says a failed look in words, and Check again takes the fresh answer', async () => {
    mockRequest.get.mockResolvedValue(
      answer({ newest: null, newer: false, checkError: 'The registry refused the login.' }),
    );
    mockRequest.post.mockResolvedValue(answer({ newest: null, newer: false }));
    open();
    expect(await screen.findByText(/^Could not look for a newer version\./)).toBeTruthy();
    // The service's own English text is kept, folded under the technical details.
    const details = screen.getByText('Technical details').closest('details') as HTMLDetailsElement;
    expect(details.textContent).toContain('The registry refused the login.');
    expect(details.open).toBe(false);
    fireEvent.click(button('Check again'));
    expect(await screen.findByText('No newer version found yet')).toBeTruthy();
    expect(mockRequest.post).toHaveBeenCalledWith('/api/tenant/settings/updates/check', {});
  });

  it('carries a pending check in the button alone: one mark, no status line, the other button untouched', async () => {
    mockRequest.post.mockReturnValue(new Promise(() => undefined));
    open();
    expect(await screen.findByText('Version 1.5.0 is available')).toBeTruthy();
    fireEvent.click(button('Check again'));
    await waitFor(() => expect(button('Check again').getAttribute('aria-busy')).toBe('true'));
    expect(document.querySelectorAll('[data-button-mark]')).toHaveLength(1);
    expect(button('Update to 1.5.0').getAttribute('aria-busy')).toBeNull();
    expect(button('Update to 1.5.0').disabled).toBe(true);
    expect(screen.queryAllByRole('status')).toHaveLength(0);
  });

  it('says why and offers nothing when the installation cannot be updated from here', async () => {
    mockRequest.get.mockResolvedValue(
      answer({ supported: false, reason: 'This installation was not made by the installer.' }),
    );
    open();
    expect(
      await screen.findByText('This installation was not made by the installer.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Update to/ })).toBeNull();
  });
});

describe('an update that runs', () => {
  it('shows its step in words, and the update, the check and the rollback cannot be pressed', async () => {
    mockRequest.get.mockResolvedValue(
      answer({ previous: { version: '1.3.0' }, update: running({ phase: 'checking' }) }),
    );
    open();
    expect(await screen.findByText('Updating to 1.5.0: checking that it works')).toBeTruthy();
    // The running update's own line holds the one mark; the buttons are only unavailable.
    expect(button('Update to 1.5.0').disabled).toBe(true);
    expect(button('Check again').disabled).toBe(true);
    expect(document.querySelectorAll('[data-button-mark]')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Go back to 1.3.0' })).toBeNull();
  });

  it('says how many agent runs it waits for', async () => {
    mockRequest.get.mockResolvedValue(
      answer({ update: running({ phase: 'agents', outcome: 'waiting', agentsRunning: 2 }) }),
    );
    open();
    expect(
      await screen.findByText(/Agent runs of the previous release still working: 2/),
    ).toBeTruthy();
  });

  it('says an unknown step as plain working, never the raw id', async () => {
    mockRequest.get.mockResolvedValue(answer({ update: running({ phase: 'tree:state' }) }));
    open();
    expect(await screen.findByText('Updating to 1.5.0: working')).toBeTruthy();
    expect(screen.queryByText(/tree:state/)).toBeNull();
  });

  it('keeps polling through a failed poll without showing an error, and says Reconnecting only after 15 s', async () => {
    jest.useFakeTimers();
    mockRequest.get
      .mockResolvedValueOnce(answer({ update: running({ phase: 'services' }) }))
      .mockRejectedValueOnce({ response: { status: 502, data: { ok: false } } })
      .mockResolvedValue(answer({ update: running({ phase: 'switching' }) }));
    open();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('Updating to 1.5.0: replacing the services')).toBeTruthy();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(3_000);
    });
    expect(mockRequest.get).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Updating to 1.5.0: replacing the services')).toBeTruthy();
    expect(screen.queryByText(/^Reconnecting/)).toBeNull();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(3_000);
    });
    expect(mockRequest.get).toHaveBeenCalledTimes(3);
    expect(screen.getByText('Updating to 1.5.0: switching over')).toBeTruthy();
  });

  it('says Reconnecting when polls keep failing for more than 15 s, still showing the last step', async () => {
    jest.useFakeTimers();
    mockRequest.get
      .mockResolvedValueOnce(answer({ update: running({ phase: 'services' }) }))
      .mockRejectedValue({ response: { status: 502, data: { ok: false } } });
    open();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(4_000);
    });
    expect(screen.queryByText(/^Reconnecting/)).toBeNull();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(16_000);
    });
    expect(screen.getByText(/^Reconnecting/)).toBeTruthy();
    expect(screen.getByText('Updating to 1.5.0: replacing the services')).toBeTruthy();
  });
});

describe('the result of the last update', () => {
  it('says an update that went back, with the service’s reason', async () => {
    mockRequest.get.mockResolvedValue(
      answer({
        running: { version: '1.4.0', installedAt: null },
        update: running({
          outcome: 'rolled-back',
          phase: 'checking',
          finishedAt: '2026-11-01T10:05:00Z',
          message: 'The head did not answer.',
        }),
      }),
    );
    open();
    expect(
      await screen.findByText(
        /The update to 1\.5\.0 did not pass its check and the installation went back to 1\.4\.0\. Your data is untouched\./,
      ),
    ).toBeTruthy();
    expect(screen.getByText('The head did not answer.').closest('details')).not.toBeNull();
  });

  it('says a failure with the service’s message', async () => {
    mockRequest.get.mockResolvedValue(
      answer({ update: running({ outcome: 'failed', message: 'No space left.' }) }),
    );
    open();
    expect(await screen.findByText(/did not finish\./)).toBeTruthy();
    expect(screen.getByText('No space left.').closest('details')).not.toBeNull();
  });
});

describe('going back', () => {
  it('is not offered without a previous release', async () => {
    open();
    await screen.findByText('Version 1.5.0 is available');
    expect(screen.queryByRole('button', { name: /^Go back to/ })).toBeNull();
  });

  it('asks first, and posts the rollback only when confirmed', async () => {
    mockRequest.get.mockResolvedValue(answer({ previous: { version: '1.3.0' } }));
    mockRequest.post.mockResolvedValue({ ok: true, id: 'r-1' });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Go back to 1.3.0' }));
    expect(screen.getByText('Go back to 1.3.0?')).toBeTruthy();
    expect(mockRequest.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    await waitFor(() =>
      expect(mockRequest.post).toHaveBeenCalledWith('/api/tenant/settings/updates/rollback', {}),
    );
  });

  it('cancelling the dialog posts nothing', async () => {
    mockRequest.get.mockResolvedValue(answer({ previous: { version: '1.3.0' } }));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Go back to 1.3.0' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockRequest.post).not.toHaveBeenCalled();
  });
});
