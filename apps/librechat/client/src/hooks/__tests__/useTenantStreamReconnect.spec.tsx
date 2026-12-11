/**
 * TENANT-ONLY. LOR-963: the head ends every subscription stream it holds for an update's drain, with a normal end of response. `sse.js`
 * reports that as a single `readystatechange` to CLOSED (no `error`, no `abort`), so the inbox and a run's log must reconnect on it, once,
 * and a run that ended on its own (`end`) must not.
 */
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { AuthContext } from '~/hooks/AuthContext';
import useTenantInbox from '../useTenantInbox';
import { useTenantRunStream } from '../useTenantRunPanel';

type Listener = (event: unknown) => void;

class MockStream {
  static CLOSED = 2;
  static instances: MockStream[] = [];
  listeners = new Map<string, Listener[]>();
  closed = false;
  constructor(
    public url: string,
    public options: { headers: Record<string, string>; method: string },
  ) {
    MockStream.instances.push(this);
  }

  addEventListener(name: string, listener: Listener) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }

  stream() {}

  close() {
    this.closed = true;
  }

  fire(name: string, event: unknown = {}) {
    (this.listeners.get(name) ?? []).forEach((listener) => listener(event));
  }

  /** What sse.js does when the server ends the response normally: the close, and nothing else. */
  endNormally() {
    this.fire('readystatechange', { readyState: MockStream.CLOSED });
  }

  /** What sse.js does on a failed request: `error`, then the close. */
  fail(responseCode?: number) {
    this.fire('error', { responseCode });
    this.fire('readystatechange', { readyState: MockStream.CLOSED });
  }
}

jest.mock('sse.js', () => ({
  get SSE() {
    return MockStream;
  },
}));
jest.mock('@librechat/client', () => ({ useToastContext: () => ({ showToast: jest.fn() }) }));
jest.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: '/c/new' }) }));
jest.mock('~/hooks/useTenantRuns', () => ({ useTenantRunsSync: jest.fn() }));
/** Both ways in: the inbox reads the helper, the run log reads the context itself. Not the real module: it imports half the app. */
jest.mock('~/hooks/AuthContext', () => {
  const { createContext } = jest.requireActual('react');
  return {
    AuthContext: createContext({ token: 'tok' }),
    useAuthContext: () => ({ token: 'tok' }),
  };
});

const RETRY_MS = 3_000;

beforeEach(() => {
  MockStream.instances.length = 0;
  jest.useFakeTimers();
  sessionStorage.clear();
  Object.defineProperty(global, 'fetch', {
    configurable: true,
    writable: true,
    value: jest.fn(async () => ({ ok: true, json: async () => ({}) })),
  });
});
afterEach(() => jest.useRealTimers());

describe('the inbox stream', () => {
  const mount = () => {
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    return renderHook(() => useTenantInbox(true), { wrapper });
  };
  const inbox = () => MockStream.instances.filter((s) => s.url === '/api/tenant/inbox/stream');

  it('opens the stream again, once, when the head ends it normally', () => {
    const { unmount } = mount();
    expect(inbox()).toHaveLength(1);

    act(() => inbox()[0].endNormally());
    act(() => jest.advanceTimersByTime(RETRY_MS - 1));
    expect(inbox()).toHaveLength(1);
    act(() => jest.advanceTimersByTime(1));
    expect(inbox()).toHaveLength(2);
    expect(inbox()[1].options.headers.Authorization).toBe('Bearer tok');

    unmount();
    expect(inbox()[1].closed).toBe(true);
  });

  it('opens it once, not twice, after an error, which sse.js follows with the close', () => {
    const { unmount } = mount();
    act(() => inbox()[0].fail(500));
    act(() => jest.advanceTimersByTime(RETRY_MS * 3));
    expect(inbox()).toHaveLength(2);
    unmount();
  });

  it('asks for what it missed by the last event it saw, and stops for good on unmount', () => {
    const { unmount } = mount();
    act(() =>
      inbox()[0].fire('message', {
        data: JSON.stringify({
          id: 'evt-9',
          messageId: 'm1',
          conversationId: 'c1',
          from: 'task',
          text: 'hi',
          at: 1,
        }),
      }),
    );
    act(() => inbox()[0].endNormally());
    act(() => jest.advanceTimersByTime(RETRY_MS));
    expect(inbox()[1].options.headers['Last-Event-ID']).toBe('evt-9');

    unmount();
    act(() => inbox()[1].endNormally());
    act(() => jest.advanceTimersByTime(RETRY_MS * 3));
    expect(inbox()).toHaveLength(2);
  });
});

describe('a run stream', () => {
  const mount = () =>
    renderHook(() => useTenantRunStream('LOR-7'), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <AuthContext.Provider value={{ token: 'tok' } as never}>{children}</AuthContext.Provider>
      ),
    });
  const runs = () => MockStream.instances.filter((s) => s.url === '/api/tenant/runs/LOR-7/stream');

  it('reconnects when the head ends it with the run still going, and replaces the log with the fresh connection', () => {
    const { result, unmount } = mount();
    act(() => runs()[0].fire('lines', { data: JSON.stringify({ lines: ['a', 'b'] }) }));
    act(() => runs()[0].fire('state', { data: JSON.stringify({ state: 'running' }) }));
    expect(result.current.lines).toEqual(['a', 'b']);

    act(() => runs()[0].endNormally());
    expect(result.current.status).toBe('reconnecting');
    act(() => jest.advanceTimersByTime(RETRY_MS));
    expect(runs()).toHaveLength(2);

    act(() => runs()[1].fire('lines', { data: JSON.stringify({ lines: ['a', 'b', 'c'] }) }));
    expect(result.current.lines).toEqual(['a', 'b', 'c']);
    unmount();
  });

  it('does not reconnect once the run has ended and said so, nor twice after an error', () => {
    const { unmount } = mount();
    act(() => runs()[0].fire('end', { data: JSON.stringify({ state: 'done' }) }));
    act(() => runs()[0].endNormally());
    act(() => jest.advanceTimersByTime(RETRY_MS * 3));
    expect(runs()).toHaveLength(1);
    unmount();

    const again = mount();
    const before = runs().length;
    act(() => runs()[before - 1].fail(500));
    act(() => jest.advanceTimersByTime(RETRY_MS * 3));
    expect(runs()).toHaveLength(before + 1);
    again.unmount();
  });

  it('does not retry a run the route no longer knows', () => {
    const { result, unmount } = mount();
    act(() => runs()[0].fail(404));
    act(() => jest.advanceTimersByTime(RETRY_MS * 3));
    expect(runs()).toHaveLength(1);
    expect(result.current.status).toBe('unknown');
    unmount();
  });
});
