/**
 * The notice of the move from the old builder: what came without something, what is gone, what waits, and the three presses.
 */
import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ImportedNotice as Notice } from '~/data-provider';
import ImportedNotice from '../ImportedNotice';

const mockPost = jest.fn();
const mockDelete = jest.fn();
const mockToast = jest.fn();

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: {
    post: (url: string, body: object) => mockPost(url, body),
    delete: (url: string) => mockDelete(url),
  },
}));
jest.mock('~/data-provider', () => jest.requireActual('~/data-provider/OwnAgents'));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    [key, ...Object.values(values ?? {})].join(' '),
}));

const notice = (extra: Partial<Notice> = {}): Notice => ({
  came: [{ name: 'Ledger', lost: ['files', 'connector:Team wiki'] }],
  shared: [{ name: 'Sales', by: 'Ada' }, { name: 'Ops' }],
  waiting: [{ id: 'agent_old', name: 'Archive' }],
  limit: 20,
  ...extra,
});

const show = (value: Notice) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ImportedNotice notice={value} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockPost.mockResolvedValue({});
  mockDelete.mockResolvedValue({ ok: true });
});

it('names each agent with what it lost, what is gone and what waits', () => {
  show(notice());

  expect(screen.getByTestId('imported-notice')).toHaveTextContent(
    'com_own_agents_moved_without Ledger com_own_agents_moved_lost_files, Team wiki',
  );
  expect(screen.getByText('com_own_agents_moved_shared_by Sales Ada')).toBeInTheDocument();
  expect(screen.getByText('com_own_agents_moved_shared Ops')).toBeInTheDocument();
  expect(screen.getByText('com_own_agents_moved_waiting 20')).toBeInTheDocument();
  expect(screen.getByText('Archive')).toBeInTheDocument();
});

it('puts what was read away, brings a waiting one over and leaves the rest', async () => {
  show(notice());

  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_moved_read' }));
  await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/api/tenant/agents/import/notice'));
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_moved_bring_name Archive' }));
  await waitFor(() =>
    expect(mockPost).toHaveBeenCalledWith('/api/tenant/agents/import/agent_old', {}),
  );
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_moved_leave' }));
  await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/api/tenant/agents/import/waiting'));
});

it('says there is no room where the head says so', async () => {
  mockPost.mockRejectedValue({ response: { data: { code: 'agent_limit' } } });
  show(notice({ came: [], shared: [] }));

  expect(
    screen.queryByRole('button', { name: 'com_own_agents_moved_read' }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_own_agents_moved_bring_name Archive' }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_own_agents_moved_full' }),
    ),
  );
});
