import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  TICKET_RENEW_BEFORE_MS,
  ticketRefreshDelay,
  useArtifactAnswers,
  useOpenArtifactsCount,
  usePublishedArtifactTicket,
  usePublishedArtifacts,
} from '../usePublishedArtifacts';

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
const mockDelete = jest.fn();
jest.mock('librechat-data-provider', () => ({
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    put: (...args: unknown[]) => mockPut(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

describe('the artifacts requests', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reads the list with one GET and the count from it', async () => {
    mockGet.mockResolvedValue({ items: [{}, {}], count: 2, retentionDays: 14, noticeDays: 10 });
    const { result } = renderHook(() => useOpenArtifactsCount(true), { wrapper });
    await waitFor(() => expect(result.current).toBe(2));
    expect(mockGet).toHaveBeenCalledWith('/api/artifacts/items');
  });

  it('does not ask while disabled', () => {
    const { result } = renderHook(() => usePublishedArtifacts(false), { wrapper });
    expect(result.current.fetchStatus).toBe('idle');
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('asks for a ticket by the slug alone, encoded, and only once a slug is there', async () => {
    mockGet.mockResolvedValue({
      slug: 'a-b',
      path: '/api/artifacts/view/t/index.html',
      ticketExpiresAt: 1,
    });
    const none = renderHook(() => usePublishedArtifactTicket(undefined), { wrapper });
    expect(none.result.current.fetchStatus).toBe('idle');
    const { result } = renderHook(() => usePublishedArtifactTicket('a-b'), { wrapper });
    await waitFor(() => expect(result.current.data?.path).toBe('/api/artifacts/view/t/index.html'));
    expect(mockGet).toHaveBeenCalledWith('/api/artifacts/items/a-b/ticket');
  });

  it('reads the list again once a ticket arrives, because opening an artifact marks it seen', async () => {
    mockGet.mockImplementation(async (url: string) =>
      url === '/api/artifacts/items'
        ? { items: [], count: 0, retentionDays: 14, noticeDays: 10 }
        : {
            slug: 'a-b',
            path: '/api/artifacts/view/t/index.html',
            ticketExpiresAt: Date.now() + 3_600_000,
          },
    );
    const shared = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const sharedWrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={shared}>{children}</QueryClientProvider>
    );
    renderHook(() => usePublishedArtifacts(), { wrapper: sharedWrapper });
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
    renderHook(() => usePublishedArtifactTicket('a-b'), { wrapper: sharedWrapper });
    await waitFor(() =>
      expect(mockGet.mock.calls.filter(([url]) => url === '/api/artifacts/items')).toHaveLength(2),
    );
  });

  it('renews a ticket ten minutes before it expires, never sooner than a minute, and does nothing without one', () => {
    const now = 1_000_000_000_000;
    const hour = 60 * 60 * 1000;
    expect(ticketRefreshDelay(now + hour, now)).toBe(hour - TICKET_RENEW_BEFORE_MS);
    expect(ticketRefreshDelay(now + 5 * 60 * 1000, now)).toBe(60_000);
    expect(ticketRefreshDelay(now - 1000, now)).toBe(60_000);
    expect(ticketRefreshDelay(undefined, now)).toBe(false);
  });

  it('never writes: only the client’s get is called', async () => {
    mockGet.mockResolvedValue({ items: [], count: 0, retentionDays: 14, noticeDays: 10 });
    renderHook(() => usePublishedArtifacts(), { wrapper });
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('records an answer with one POST, the page’s language beside it, and keeps the held ticket, updated', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const held = {
      slug: 'asks-two',
      path: '/api/artifacts/view/t/index.html',
      answered: 0,
      total: 2,
      questions: [],
    };
    client.setQueryData(['published-artifact-ticket', 'asks-two'], held);
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    mockPost.mockResolvedValue({
      slug: 'asks-two',
      answered: 1,
      total: 2,
      questions: [{ id: 'a' }],
      delivery: 'pending',
    });
    const clientWrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useArtifactAnswers('asks-two', 'it-IT'), {
      wrapper: clientWrapper,
    });
    await act(async () => {
      await result.current.answer.mutateAsync({ layout: 'page first' });
    });
    expect(mockPost).toHaveBeenCalledWith('/api/artifacts/items/asks-two/answers', {
      answers: { layout: 'page first' },
      locale: 'it-IT',
    });
    const after = client.getQueryData<Record<string, unknown>>([
      'published-artifact-ticket',
      'asks-two',
    ]);
    expect(after).toMatchObject({ path: held.path, answered: 1, questions: [{ id: 'a' }] });
    expect(after).not.toHaveProperty('delivery');
    expect(invalidate).toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.resend.mutateAsync();
    });
    expect(mockPost).toHaveBeenLastCalledWith('/api/artifacts/items/asks-two/postback', {
      locale: 'it-IT',
    });
  });
});
