/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import type { TAuthContext } from '~/common';
import { useTenantAsks } from '../useTenantAsks';
import useTenantAsksStream from '../useTenantAsksStream';

type Listener = (event: unknown) => void;
interface MockStream {
  url: string;
  closed: boolean;
  emit: (name: string, event?: unknown) => void;
}
const mockStreams: MockStream[] = [];
jest.mock('sse.js', () => ({
  SSE: class {
    static CLOSED = 2;
    listeners = new Map<string, Listener[]>();
    closed = false;
    url: string;
    constructor(url: string) {
      this.url = url;
      mockStreams.push(this as unknown as MockStream);
    }

    addEventListener(name: string, listener: Listener) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    }

    stream() {}

    close() {
      this.closed = true;
    }

    emit(name: string, event: unknown = {}) {
      (this.listeners.get(name) ?? []).forEach((listener) => listener(event));
    }
  },
}));

const ASK = { id: 'gate-1', kind: 'gate', status: 'pending', question: 'Which host?', options: [] };
let asks: unknown[] = [];
let fetchMock: jest.Mock;

function setup({ escalationEnabled = true } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([QueryKeys.startupConfig, true, 'default'], { escalationEnabled });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={{ token: 'jwt' } as unknown as TAuthContext}>
        {children}
      </AuthContext.Provider>
    </QueryClientProvider>
  );
  return renderHook(
    () => {
      useTenantAsksStream(true);
      return useTenantAsks();
    },
    { wrapper },
  );
}

beforeEach(() => {
  mockStreams.length = 0;
  asks = [];
  fetchMock = jest.fn(() =>
    Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, asks }) } as Response),
  );
  (globalThis as { fetch: unknown }).fetch = fetchMock;
});

const listCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/api/tenant/asks').length;

describe('the head holds a stream of its questions (LOR-988)', () => {
  it('opens it with the session, and a question made later shows as soon as the stream says so, not at the poll', async () => {
    const { result } = setup();
    expect(mockStreams).toHaveLength(1);
    expect(mockStreams[0].url).toBe('/api/tenant/asks/stream');
    await waitFor(() => expect(listCalls()).toBe(1));
    expect(result.current.asks).toHaveLength(0);

    act(() => mockStreams[0].emit('open'));
    await waitFor(() => expect(listCalls()).toBe(2));

    asks = [ASK];
    const before = listCalls();
    act(() => mockStreams[0].emit('asks'));
    await waitFor(() => expect(result.current.asks).toHaveLength(1));
    expect(listCalls()).toBe(before + 1);
  });

  it('opens nothing where the deployment has no escalation service', () => {
    setup({ escalationEnabled: false });
    expect(mockStreams).toHaveLength(0);
  });

  it('does not poll while the stream is up, polls again when it drops, and reads once more when it comes back', async () => {
    jest.useFakeTimers();
    try {
      setup();
      await act(async () => {
        mockStreams[0].emit('open');
        await Promise.resolve();
      });
      const settled = listCalls();
      await act(async () => {
        jest.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(listCalls()).toBe(settled);

      await act(async () => {
        mockStreams[0].emit('error', { responseCode: 500 });
        await Promise.resolve();
      });
      expect(mockStreams[0].closed).toBe(true);
      await act(async () => {
        jest.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      expect(listCalls()).toBeGreaterThan(settled);

      const down = listCalls();
      await act(async () => {
        jest.advanceTimersByTime(3_000);
        await Promise.resolve();
      });
      expect(mockStreams).toHaveLength(2);
      await act(async () => {
        mockStreams[1].emit('open');
        await Promise.resolve();
      });
      expect(listCalls()).toBeGreaterThan(down);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not reconnect for a route that says it will never answer', async () => {
    jest.useFakeTimers();
    try {
      setup();
      await act(async () => {
        mockStreams[0].emit('error', { responseCode: 403 });
        jest.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(mockStreams).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
