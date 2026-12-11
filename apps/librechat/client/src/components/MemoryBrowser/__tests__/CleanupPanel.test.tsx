import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import { CleanupPanel } from '../CleanupPanel';
import type { CleanupStatus } from '../types';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { get: jest.fn(), post: jest.fn() },
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, vars?: Record<string, unknown>) =>
      Object.entries(vars ?? {}).reduce(
        (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
        en[key] ?? key,
      ),
  };
});
jest.mock('@librechat/client', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));

const get = (request as unknown as { get: jest.Mock }).get;
const post = (request as unknown as { post: jest.Mock }).post;

const STATUS: CleanupStatus = {
  bank: 'lorenzo',
  running: false,
  schedule: { every: 'weekly', at: '04:30', timezone: 'Europe/Rome', next: null },
  last: {
    bank: 'lorenzo',
    trigger: 'manual',
    startedAt: new Date(Date.now() - 3_600_000).toISOString(),
    finishedAt: new Date(Date.now() - 3_500_000).toISOString(),
    outcome: 'partial',
    counts: {
      duplicates: 3,
      incomplete: 2,
      stale: 0,
      modelsRefreshed: 1,
      modelsRemoved: 2,
      operationsRemoved: 0,
      consolidationRecovered: 0,
    },
    remaining: 0,
    errors: ['models: timeout'],
  },
};

const renderPanel = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RecoilRoot>
        <CleanupPanel />
      </RecoilRoot>
    </QueryClientProvider>,
  );

describe('CleanupPanel', () => {
  beforeEach(() => jest.clearAllMocks());

  it('sums up the last run, its errors and the schedule', async () => {
    get.mockResolvedValue(STATUS);
    renderPanel();

    expect(await screen.findByTestId('memory-cleanup-last')).toHaveTextContent(
      'Archived duplicates: 3, incomplete: 2, stale: 0. Mental models removed: 2.',
    );
    expect(screen.getByTestId('memory-cleanup-last')).not.toHaveTextContent('Merged');
    expect(screen.getByTestId('memory-cleanup-problem')).toHaveTextContent('models: timeout');
    expect(screen.getByTestId('memory-cleanup-next')).toHaveTextContent('off');
    expect(screen.getByTestId('memory-cleanup-run')).toBeEnabled();
  });

  it('says how many memories the run merged and how many accounts of past sessions it archived', async () => {
    const last = STATUS.last as NonNullable<CleanupStatus['last']>;
    get.mockResolvedValue({
      ...STATUS,
      last: { ...last, counts: { ...last.counts, merged: 7, mergedInto: 3, narration: 4 } },
    });
    renderPanel();

    expect(await screen.findByTestId('memory-cleanup-last')).toHaveTextContent(
      'Merged 7 memories into 3. Archived 4 accounts of past sessions.',
    );
  });

  it('disables the button while a run is going', async () => {
    get.mockResolvedValue({ ...STATUS, running: true });
    renderPanel();

    const button = await screen.findByTestId('memory-cleanup-run');
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('Cleaning up');
  });

  it('is not drawn when the installation has no cleanup', async () => {
    get.mockRejectedValue({
      response: { status: 404, data: { code: 'MEMORY_CLEANUP_NOT_CONFIGURED' } },
    });
    const { container } = renderPanel();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container).toBeEmptyDOMElement();
  });

  it('says so after a 409 while idle, and keeps the status in a live region', async () => {
    get.mockResolvedValue(STATUS);
    post.mockRejectedValue({
      response: {
        status: 409,
        data: { ...STATUS, error: 'this archive was cleaned a few minutes ago' },
      },
    });
    renderPanel();

    fireEvent.click(await screen.findByTestId('memory-cleanup-run'));

    expect(await screen.findByTestId('memory-cleanup-too-soon')).toHaveTextContent(
      'Cleaned a few minutes ago: try again later.',
    );
    expect(screen.getByTestId('memory-cleanup-last').closest('[role="status"]')).not.toBeNull();
  });

  it('shows feedback when the start fails', async () => {
    get.mockResolvedValue(STATUS);
    post.mockRejectedValue({ response: { status: 502, data: { code: 'MEMORY_UNAVAILABLE' } } });
    renderPanel();

    fireEvent.click(await screen.findByTestId('memory-cleanup-run'));

    expect(await screen.findByTestId('memory-cleanup-start-error')).toBeInTheDocument();
    expect(screen.queryByTestId('memory-cleanup-too-soon')).toBeNull();
  });
});
