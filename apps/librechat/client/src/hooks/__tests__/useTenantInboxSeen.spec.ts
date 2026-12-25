/**
 * TENANT-ONLY (see hooks/useTenantInbox.ts). `startSeen`, the page's report that the
 * conversation in the address bar is on screen, so its notifications close on every device.
 */
import { startSeen } from '../useTenantInbox';

jest.mock('sse.js', () => ({ SSE: jest.fn() }));
jest.mock('@librechat/client', () => ({ useToastContext: jest.fn() }));
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: jest.fn() }));
jest.mock('~/utils', () => ({ logger: { error: jest.fn() } }));

const DEBOUNCE_MS = 1_500;
const REPEAT_MS = 15_000;
const IDLE_MS = 60_000;

let visibility: 'visible' | 'hidden' = 'visible';
let focused = true;
type FetchInit = { body: string; headers: Record<string, string> };
let fetchMock: jest.Mock<Promise<{ ok: boolean }>, [string, FetchInit]>;

function goTo(pathname: string) {
  window.history.pushState({}, '', pathname);
}

function bodies() {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
}

beforeEach(() => {
  jest.useFakeTimers();
  visibility = 'visible';
  focused = true;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  jest.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  fetchMock = jest.fn(async (_url: string, _init: FetchInit) => ({ ok: true }));
  Object.defineProperty(global, 'fetch', { configurable: true, writable: true, value: fetchMock });
  goTo('/c/conv-1');
});

afterEach(() => {
  jest.useRealTimers();
});

describe('startSeen', () => {
  it('reports the open conversation once, after the debounce, with the token', () => {
    const seen = startSeen('tok');
    expect(fetchMock).not.toHaveBeenCalled();
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/tenant/notifications/seen');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(bodies()).toEqual([{ conversationId: 'conv-1' }]);
    seen.stop();
  });

  it('folds focus, visibility and route events that arrive together into one request', () => {
    const seen = startSeen('tok');
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('visibilitychange'));
    seen.report();
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    seen.stop();
  });

  it('says nothing while the tab is hidden or the window is not focused, and reports when it comes back', () => {
    visibility = 'hidden';
    const seen = startSeen('tok');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(fetchMock).not.toHaveBeenCalled();

    visibility = 'visible';
    focused = false;
    seen.report();
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(fetchMock).not.toHaveBeenCalled();

    focused = true;
    window.dispatchEvent(new Event('focus'));
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    seen.stop();
  });

  it('says nothing when no conversation is open (a new chat, the home page)', () => {
    goTo('/c/new');
    const seen = startSeen('tok');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    goTo('/');
    seen.report();
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(fetchMock).not.toHaveBeenCalled();
    seen.stop();
  });

  it('does not repeat the same conversation inside the repeat window, unless forced, and does after it', () => {
    const seen = startSeen('tok');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    seen.report();
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    seen.report(true);
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(REPEAT_MS);
    seen.report();
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    seen.stop();
  });

  it('holds the report on a focused page nobody touches, and sends it at the next touch', () => {
    const seen = startSeen('tok');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    fetchMock.mockClear();

    /* A request sent and the desk left: the answer lands in the chat still on screen. */
    jest.advanceTimersByTime(IDLE_MS);
    seen.report(true);
    window.dispatchEvent(new Event('focus'));
    jest.advanceTimersByTime(IDLE_MS);
    expect(fetchMock).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('pointermove'));
    window.dispatchEvent(new Event('pointermove'));
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(bodies()).toEqual([{ conversationId: 'conv-1' }]);
    seen.stop();
  });

  it('reports another conversation at once, whatever the last one said', () => {
    const seen = startSeen('tok');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    goTo('/c/conv-2');
    seen.report();
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(bodies()).toEqual([{ conversationId: 'conv-1' }, { conversationId: 'conv-2' }]);
    seen.stop();
  });

  it('a failed report is swallowed, and stop() cancels a pending one and the listeners', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const seen = startSeen('tok');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    goTo('/c/conv-3');
    seen.report();
    seen.stop();
    window.dispatchEvent(new Event('focus'));
    jest.advanceTimersByTime(DEBOUNCE_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
