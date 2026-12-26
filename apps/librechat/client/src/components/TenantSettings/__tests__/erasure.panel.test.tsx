/** Erasing a person in People and roles: nothing is asked until the address is typed, and a failed record can be asked again. */
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EraseDialog } from '../people/EraseDialog';
import { ErasuresBlock } from '../people/ErasuresBlock';
import type { ErasureList, ErasureRecord } from '~/components/Erasure/erasure';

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

const mockPost = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { post: (...args: unknown[]) => mockPost(...args) },
}));

const record: ErasureRecord = {
  ref: 'r1',
  person: 'erased-0123456789ab',
  by: 'member',
  state: 'waiting',
  startedAt: '2026-12-21T09:00:00Z',
  stores: [
    { id: 'memory', state: 'done' },
    { id: 'watches', state: 'failed', detail: 'off' },
  ],
};

const wrap = (node: React.ReactElement) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {node}
    </QueryClientProvider>,
  );

beforeEach(() => mockPost.mockReset());

it('erases only once the person’s address is typed, and shows how each store went', async () => {
  mockPost.mockResolvedValue({ erasure: record });
  wrap(<EraseDialog open onClose={() => undefined} email="ada@example.com" />);
  const confirm = screen.getByRole('button', { name: 'Erase everything' });
  expect(confirm).toBeDisabled();

  fireEvent.change(screen.getByLabelText('Type ada@example.com to confirm'), {
    target: { value: 'nada@example.com' },
  });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Type ada@example.com to confirm'), {
    target: { value: 'Ada@example.com' },
  });
  fireEvent.click(confirm);

  await waitFor(() => expect(screen.getByText('Failed')).toBeInTheDocument());
  expect(mockPost).toHaveBeenCalledWith('/api/tenant/people/erase', {
    email: 'ada@example.com',
    confirm: 'Ada@example.com',
  });
});

it('lists whoever can still be erased and the records, and asks a failed one again', async () => {
  mockPost.mockResolvedValue({ erasure: record });
  const onErase = jest.fn();
  const list: ErasureList = {
    available: true,
    ended: [{ email: 'grace@example.com', endedAt: '2026-12-20T10:00:00Z' }],
    erasures: [record],
  };
  wrap(<ErasuresBlock list={list} language="en" onErase={onErase} />);

  fireEvent.click(screen.getByRole('button', { name: 'Erase grace@example.com' }));
  expect(onErase).toHaveBeenCalledWith('grace@example.com');
  fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
  expect(screen.getByText(/switched off and still holds data/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
  await waitFor(() =>
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/people/erasures/r1/retry', {}),
  );
});

it('offers to free the address where the server says it may, and asks for it', async () => {
  const list: ErasureList = {
    available: true,
    ended: [],
    erasures: [
      {
        ref: 'r9',
        person: 'erased-000000000000',
        by: 'member',
        state: 'waiting',
        startedAt: '2026-12-01T10:00:00.000Z',
        releasable: true,
        stores: [{ id: 'projects', state: 'failed', detail: 'off' }],
      },
    ],
  };
  wrap(<ErasuresBlock list={list} language="en" onErase={jest.fn()} />);

  expect(screen.queryByRole('button', { name: 'Cancel erasure' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Free the address' }));
  await waitFor(() =>
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/people/erasures/r9/release', {}),
  );
});

it('offers cancel only while nothing is erased, and words a detail code', async () => {
  mockPost.mockResolvedValue({ erasure: { ...record, state: 'cancelled' } });
  const list: ErasureList = {
    available: true,
    ended: [],
    erasures: [
      { ...record, cancellable: true },
      {
        ...record,
        ref: 'r2',
        state: 'done',
        stores: [{ id: 'config-history', state: 'kept', detail: 'history' }],
      },
    ],
  };
  wrap(<ErasuresBlock list={list} language="en" onErase={jest.fn()} />);

  expect(screen.getAllByRole('button', { name: 'Cancel erasure' })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'Retry now' })).toHaveLength(1);
  fireEvent.click(screen.getAllByRole('button', { name: 'Show details' })[1]);
  expect(screen.getByText(/an undo cannot give their access back/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel erasure' }));
  await waitFor(() =>
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/people/erasures/r1/cancel', {}),
  );
});
