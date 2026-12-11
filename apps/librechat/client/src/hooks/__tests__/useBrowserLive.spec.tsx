import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryKeys, request } from 'librechat-data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import {
  useBrowserActivityStream,
  useBrowserLiveStream,
  useBrowserPanelEnabled,
  useBrowserPictures,
} from '../useBrowserLive';
import type { LiveTab } from '~/components/Chat/BrowserPanel/liveModel';

type Listener = (event: unknown) => void;

interface MockStream {
  url: string;
  options: { headers: Record<string, string>; method: string };
  closed: boolean;
  streamed: boolean;
  emit: (name: string, event: unknown) => void;
}

const mockStreams: MockStream[] = [];

jest.mock('sse.js', () => ({
  SSE: class {
    static CLOSED = 2;
    listeners = new Map<string, Listener[]>();
    closed = false;
    streamed = false;
    url: string;
    options: { headers: Record<string, string>; method: string };
    constructor(url: string, options: { headers: Record<string, string>; method: string }) {
      this.url = url;
      this.options = options;
      mockStreams.push(this as unknown as MockStream);
    }

    addEventListener(name: string, listener: Listener) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    }

    stream() {
      this.streamed = true;
    }

    close() {
      this.closed = true;
    }

    emit(name: string, event: unknown) {
      (this.listeners.get(name) ?? []).forEach((listener) => listener(event));
    }
  },
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: { getResponse: jest.fn() },
}));
const getResponse = request.getResponse as unknown as jest.Mock;

const TAB = 'A'.repeat(32);
const OTHER = 'B'.repeat(32);
const STATE = {
  at: 5,
  profiles: [{ name: 'browser', label: { en: 'Main' }, running: true, tabs: [] }],
};

const withToken =
  (token: string | undefined) =>
  ({ children }: { children: React.ReactNode }) => (
    <AuthContext.Provider value={{ token } as never}>{children}</AuthContext.Provider>
  );

describe('useBrowserPanelEnabled', () => {
  const client = () => {
    const queryClient = new QueryClient();
    return {
      queryClient,
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    };
  };

  it('reads the flag from the startup config without fetching it, and follows a change', () => {
    const { queryClient, wrapper } = client();
    const { result } = renderHook(() => useBrowserPanelEnabled(), { wrapper });
    expect(result.current).toBe(false);
    act(() => {
      queryClient.setQueryData([QueryKeys.startupConfig, true, 'default'], {
        browserPanelEnabled: true,
      });
    });
    expect(result.current).toBe(true);
    act(() => {
      queryClient.setQueryData([QueryKeys.startupConfig, true, 'default'], {});
    });
    expect(result.current).toBe(false);
  });

  it('reads as off, and does not throw, where there is no query client', () => {
    const { result } = renderHook(() => useBrowserPanelEnabled());
    expect(result.current).toBe(false);
  });
});

describe('useBrowserActivityStream (LOR-983)', () => {
  beforeEach(() => {
    mockStreams.length = 0;
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  const FEED = {
    at: 9,
    profiles: [
      {
        name: 'browser',
        label: { en: 'Main' },
        running: true,
        handoff: false,
        handoffBy: null,
        changedAt: 7,
      },
      { name: 'browser-work', running: true, handoff: true, handoffBy: 'other', changedAt: null },
      { name: 'Not A Name', running: true },
    ],
  };

  it('opens the light feed while enabled, parses its activity events and closes with the page', () => {
    const { result, rerender } = renderHook(({ on }) => useBrowserActivityStream(on), {
      wrapper: withToken('tok'),
      initialProps: { on: true },
    });
    expect(mockStreams).toHaveLength(1);
    expect(mockStreams[0].url).toBe('/api/tenant/browser/activity');
    expect(mockStreams[0].options.headers.Authorization).toBe('Bearer tok');

    // The panel's `state` events are not its business, and a feed event is read field by field.
    act(() => mockStreams[0].emit('state', { data: JSON.stringify(STATE) }));
    expect(result.current.state).toBeNull();
    act(() => mockStreams[0].emit('activity', { data: JSON.stringify(FEED) }));
    expect(result.current.status).toBe('live');
    expect(
      result.current.state?.profiles.map((p) => [p.name, p.running, p.handoffBy, p.changedAt]),
    ).toEqual([
      ['browser', true, null, 7],
      ['browser-work', true, 'other', null],
    ]);

    rerender({ on: false });
    expect(mockStreams[0].closed).toBe(true);
    expect(result.current.state).toBeNull();
  });

  it('a hidden page pauses the feed and keeps what it held (LOR-1157)', () => {
    const { result, rerender } = renderHook(
      ({ paused }) => useBrowserActivityStream(true, paused),
      { wrapper: withToken('tok'), initialProps: { paused: false } },
    );
    act(() => mockStreams[0].emit('activity', { data: JSON.stringify(FEED) }));
    const held = result.current;
    rerender({ paused: true });
    expect(mockStreams[0].closed).toBe(true);
    expect(result.current).toBe(held);
    rerender({ paused: false });
    expect(mockStreams).toHaveLength(2);
    expect(result.current.state).toBe(held.state);
    expect(result.current.status).toBe('live');
  });
});

describe('useBrowserLiveStream', () => {
  beforeEach(() => {
    mockStreams.length = 0;
    jest.useFakeTimers();
  });
  afterEach(() => jest.useRealTimers());

  it('opens one authenticated stream, parses its state events, and closes on unmount', () => {
    const { result, unmount } = renderHook(() => useBrowserLiveStream(true, false), {
      wrapper: withToken('tok'),
    });
    expect(mockStreams).toHaveLength(1);
    expect(mockStreams[0].url).toBe('/api/tenant/browser/stream?pictures=0');
    expect(mockStreams[0].options.headers.Authorization).toBe('Bearer tok');
    expect(mockStreams[0].streamed).toBe(true);
    expect(result.current.status).toBe('connecting');

    act(() => mockStreams[0].emit('state', { data: JSON.stringify(STATE) }));
    expect(result.current.status).toBe('live');
    expect(result.current.state?.profiles[0].name).toBe('browser');
    expect(result.current.receivedAt).toBeGreaterThan(0);

    unmount();
    expect(mockStreams[0].closed).toBe(true);
  });

  it('ignores an event that is not a state', () => {
    const { result } = renderHook(() => useBrowserLiveStream(true, false), {
      wrapper: withToken('tok'),
    });
    act(() => mockStreams[0].emit('state', { data: 'not json' }));
    act(() => mockStreams[0].emit('state', { data: JSON.stringify({ nope: 1 }) }));
    expect(result.current.state).toBeNull();
    expect(result.current.status).toBe('connecting');
  });

  it('opens nothing while disabled or signed out', () => {
    renderHook(() => useBrowserLiveStream(false, false), { wrapper: withToken('tok') });
    renderHook(() => useBrowserLiveStream(true, false), { wrapper: withToken(undefined) });
    expect(mockStreams).toHaveLength(0);
  });

  it('closes the stream and forgets the state when it is disabled again (the panel closed), and reopens it after', () => {
    const { result, rerender } = renderHook(({ on }) => useBrowserLiveStream(on, true), {
      wrapper: withToken('tok'),
      initialProps: { on: true },
    });
    act(() => mockStreams[0].emit('state', { data: JSON.stringify(STATE) }));
    expect(result.current.state).not.toBeNull();
    rerender({ on: false });
    expect(mockStreams[0].closed).toBe(true);
    expect(result.current.status).toBe('idle');
    expect(result.current.state).toBeNull();
    expect(mockStreams).toHaveLength(1);
    rerender({ on: true });
    expect(mockStreams).toHaveLength(2);
  });

  it('a hidden page (paused) closes the connection but keeps the last state and its status, and the return reopens it behind them (LOR-1157)', () => {
    const { result, rerender } = renderHook(
      ({ on, paused }) => useBrowserLiveStream(on, true, paused),
      { wrapper: withToken('tok'), initialProps: { on: true, paused: false } },
    );
    act(() => mockStreams[0].emit('state', { data: JSON.stringify(STATE) }));
    const held = result.current;

    rerender({ on: true, paused: true });
    expect(mockStreams[0].closed).toBe(true);
    expect(result.current).toBe(held);

    rerender({ on: true, paused: false });
    expect(mockStreams).toHaveLength(2);
    expect(mockStreams[1].streamed).toBe(true);
    // The last state stands, and the status does not drop to `connecting`, until the first event replaces it.
    expect(result.current.state).toBe(held.state);
    expect(result.current.status).toBe('live');
    act(() => mockStreams[1].emit('state', { data: JSON.stringify({ ...STATE, at: 6 }) }));
    expect(result.current.state?.at).toBe(6);

    // Disabling is another matter: that forgets, hidden or not.
    rerender({ on: false, paused: true });
    expect(result.current.state).toBeNull();
    expect(result.current.status).toBe('idle');
  });

  it('asks for pictures only while told to, reopening the stream when that flips and keeping the last state', () => {
    const { result, rerender } = renderHook(
      ({ pictures }) => useBrowserLiveStream(true, pictures),
      { wrapper: withToken('tok'), initialProps: { pictures: false } },
    );
    act(() => mockStreams[0].emit('state', { data: JSON.stringify(STATE) }));
    rerender({ pictures: true });
    expect(mockStreams[0].closed).toBe(true);
    expect(mockStreams[1].url).toBe('/api/tenant/browser/stream?pictures=1');
    expect(result.current.state).not.toBeNull();
    rerender({ pictures: false });
    expect(mockStreams[2].url).toBe('/api/tenant/browser/stream?pictures=0');
  });

  it('reconnects with a doubling pause, resets it after a state, and keeps the last state meanwhile', () => {
    const { result } = renderHook(() => useBrowserLiveStream(true, false), {
      wrapper: withToken('tok'),
    });
    act(() => mockStreams[0].emit('state', { data: JSON.stringify(STATE) }));
    act(() => mockStreams[0].emit('error', { responseCode: 500 }));
    expect(result.current.status).toBe('reconnecting');
    expect(result.current.state).not.toBeNull();
    expect(mockStreams).toHaveLength(1);
    act(() => jest.advanceTimersByTime(999));
    expect(mockStreams).toHaveLength(1);
    act(() => jest.advanceTimersByTime(1));
    expect(mockStreams).toHaveLength(2);

    act(() => mockStreams[1].emit('abort', {}));
    act(() => jest.advanceTimersByTime(1_999));
    expect(mockStreams).toHaveLength(2);
    act(() => jest.advanceTimersByTime(1));
    expect(mockStreams).toHaveLength(3);

    act(() => mockStreams[2].emit('state', { data: JSON.stringify(STATE) }));
    act(() => mockStreams[2].emit('error', {}));
    act(() => jest.advanceTimersByTime(1_000));
    expect(mockStreams).toHaveLength(4);
  });

  it('reconnects when the head ends the stream normally (an update), once, though an error is followed by the same close', () => {
    const { result } = renderHook(() => useBrowserLiveStream(true, false), {
      wrapper: withToken('tok'),
    });
    act(() => mockStreams[0].emit('state', { data: JSON.stringify(STATE) }));
    act(() => mockStreams[0].emit('readystatechange', { readyState: 2 }));
    expect(result.current.status).toBe('reconnecting');
    expect(result.current.state).not.toBeNull();
    act(() => jest.advanceTimersByTime(1_000));
    expect(mockStreams).toHaveLength(2);

    act(() => mockStreams[1].emit('error', { responseCode: 502 }));
    act(() => mockStreams[1].emit('readystatechange', { readyState: 2 }));
    act(() => jest.advanceTimersByTime(60_000));
    expect(mockStreams).toHaveLength(3);
  });

  it('does not retry a route that says it will never answer', () => {
    const { result } = renderHook(() => useBrowserLiveStream(true, false), {
      wrapper: withToken('tok'),
    });
    act(() => mockStreams[0].emit('error', { responseCode: 404 }));
    act(() => jest.advanceTimersByTime(60_000));
    expect(mockStreams).toHaveLength(1);
    expect(result.current.status).toBe('unavailable');
  });
});

describe('useBrowserPictures', () => {
  const tab = (id: string, at: number | null, over: Partial<LiveTab> = {}): LiveTab => ({
    id,
    title: '',
    url: 'https://example.com/',
    front: false,
    picture: at == null ? null : { at, rev: at },
    withheld: null,
    history: null,
    ...over,
  });
  const jpeg = () => ({
    status: 200,
    data: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
    headers: { 'content-type': 'image/jpeg' },
  });
  let counter = 0;
  const created: string[] = [];
  const revoked: string[] = [];

  beforeEach(() => {
    counter = 0;
    created.length = 0;
    revoked.length = 0;
    getResponse.mockReset();
    getResponse.mockImplementation(async () => jpeg());
    URL.createObjectURL = jest.fn(() => {
      counter += 1;
      created.push(`blob:${counter}`);
      return `blob:${counter}`;
    });
    URL.revokeObjectURL = jest.fn((url: string) => {
      revoked.push(url);
    });
  });

  it('fetches a tab with a picture once per capture, with the session, and swaps and revokes on a newer one', async () => {
    const { result, rerender } = renderHook(
      ({ tabs }) => useBrowserPictures('browser', tabs, true),
      { initialProps: { tabs: [tab(TAB, 100), tab(OTHER, null)] } },
    );
    await waitFor(() => expect(result.current.get(TAB)).toBe('blob:1'));
    expect(getResponse).toHaveBeenCalledTimes(1);
    expect(getResponse.mock.calls[0][0]).toBe(`/api/tenant/browser/picture/browser/${TAB}`);
    expect(result.current.has(OTHER)).toBe(false);

    // A state that repeats the same capture fetches nothing.
    rerender({ tabs: [tab(TAB, 100), tab(OTHER, null)] });
    expect(getResponse).toHaveBeenCalledTimes(1);

    rerender({ tabs: [tab(TAB, 200), tab(OTHER, null)] });
    await waitFor(() => expect(result.current.get(TAB)).toBe('blob:2'));
    await waitFor(() => expect(revoked).toEqual(['blob:1']));
  });

  it('shows nothing for a withheld tab, and frees a tab that lost its picture', async () => {
    const { result, rerender } = renderHook(
      ({ tabs }) => useBrowserPictures('browser', tabs, true),
      { initialProps: { tabs: [tab(TAB, 100)] } },
    );
    await waitFor(() => expect(result.current.get(TAB)).toBe('blob:1'));
    rerender({ tabs: [tab(TAB, 100, { withheld: 'password' })] });
    await waitFor(() => expect(result.current.has(TAB)).toBe(false));
    expect(revoked).toContain('blob:1');
  });

  it('keeps what is on screen when a fetch fails, and takes nothing that is not a JPEG', async () => {
    const { result, rerender } = renderHook(
      ({ tabs }) => useBrowserPictures('browser', tabs, true),
      { initialProps: { tabs: [tab(TAB, 100)] } },
    );
    await waitFor(() => expect(result.current.get(TAB)).toBe('blob:1'));
    getResponse.mockImplementation(async () => {
      throw new Error('404');
    });
    rerender({ tabs: [tab(TAB, 200)] });
    await waitFor(() => expect(getResponse).toHaveBeenCalledTimes(2));
    expect(result.current.get(TAB)).toBe('blob:1');

    getResponse.mockImplementation(async () => ({
      status: 200,
      data: new ArrayBuffer(2),
      headers: { 'content-type': 'text/html' },
    }));
    rerender({ tabs: [tab(TAB, 300)] });
    await waitFor(() => expect(getResponse).toHaveBeenCalledTimes(3));
    expect(result.current.get(TAB)).toBe('blob:1');
  });

  it('asks again when the first request fails, though the page (and so its rev) did not change', async () => {
    getResponse.mockImplementationOnce(async () => {
      throw new Error('401');
    });
    const { result } = renderHook(() => useBrowserPictures('browser', [tab(TAB, 100)], true));
    await waitFor(() => expect(getResponse).toHaveBeenCalledTimes(1));
    expect(result.current.has(TAB)).toBe(false);
    await waitFor(() => expect(result.current.get(TAB)).toBe('blob:1'), { timeout: 3000 });
    expect(getResponse).toHaveBeenCalledTimes(2);
  });

  it('fetches nothing while inactive, and revokes every picture when it stops being active or unmounts', async () => {
    const { result, rerender, unmount } = renderHook(
      ({ active }) => useBrowserPictures('browser', [tab(TAB, 100)], active),
      { initialProps: { active: false } },
    );
    expect(getResponse).not.toHaveBeenCalled();
    rerender({ active: true });
    await waitFor(() => expect(result.current.get(TAB)).toBe('blob:1'));
    rerender({ active: false });
    expect(revoked).toContain('blob:1');
    await waitFor(() => expect(result.current.size).toBe(0));
    rerender({ active: true });
    await waitFor(() => expect(result.current.get(TAB)).toBe('blob:2'));
    unmount();
    expect(revoked).toContain('blob:2');
  });
});
