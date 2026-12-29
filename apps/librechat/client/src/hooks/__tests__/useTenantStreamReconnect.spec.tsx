/**
 * TENANT-ONLY. The head ends every subscription stream it holds for an update's drain, with a normal end of response. `sse.js`
 * reports that as a single `readystatechange` to CLOSED (no `error`, no `abort`), so the inbox must reconnect on it, once.
 */
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import useTenantInbox from '../useTenantInbox';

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
const mockShowToast = jest.fn();
jest.mock('@librechat/client', () => ({
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: '/c/new' }) }));
/** Both ways in: the inbox reads the helper, other readers the context itself. Not the real module: it imports half the app. */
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

  it('toasts a notice about a chat that is not on screen, and reads that chat again', () => {
    const queryClient = new QueryClient();
    const read = jest.spyOn(queryClient, 'invalidateQueries');
    const { unmount } = renderHook(() => useTenantInbox(true), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
    act(() =>
      inbox()[0].fire('notice', {
        data: JSON.stringify({ conversationId: 'c1', title: null, preview: 'Brief: Two replies' }),
      }),
    );
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('Brief: Two replies') }),
    );
    expect(read).toHaveBeenCalledWith({ queryKey: ['messages', 'c1'] });
    unmount();
  });

  it('opens it once, not twice, after an error, which sse.js follows with the close', () => {
    const { unmount } = mount();
    act(() => inbox()[0].fail(500));
    act(() => jest.advanceTimersByTime(RETRY_MS * 3));
    expect(inbox()).toHaveLength(2);
    unmount();
  });

  it('reports the chat on screen as seen when a reply ends in it, and no other', () => {
    window.history.pushState({}, '', '/c/open-chat');
    const focused = jest.spyOn(document, 'hasFocus').mockReturnValue(true);
    const seen = () =>
      (global.fetch as jest.Mock).mock.calls.filter(
        ([url]) => url === '/api/tenant/notifications/seen',
      );
    const reply = (conversationId: string) =>
      act(() => {
        inbox()[0].fire('reply', { data: JSON.stringify({ id: 'r1', conversationId }) });
        jest.advanceTimersByTime(2_000);
      });
    const { unmount } = mount();
    act(() => jest.advanceTimersByTime(2_000));
    const before = seen().length;

    reply('another-chat');
    expect(seen()).toHaveLength(before);
    reply('open-chat');
    expect(seen()).toHaveLength(before + 1);
    expect(JSON.parse(seen()[before][1].body)).toEqual({ conversationId: 'open-chat' });

    unmount();
    focused.mockRestore();
    window.history.pushState({}, '', '/');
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
