/**
 * TENANT-ONLY (see client/sw/tenant-push.js). LOR-600: the worker's handling of a close push and of
 * a click, run against a fake registration. The worker is a plain script (it is emitted next to
 * the generated service worker, not bundled), so it is read from disk and evaluated with a fake
 * `self`, the way the browser would run it.
 */
import fs from 'node:fs';
import path from 'node:path';

type FakeNotification = {
  title: string;
  tag?: string;
  data?: Record<string, unknown>;
  timestamp?: number;
  requireInteraction?: boolean;
  closed: boolean;
  close: () => void;
};
type Listener = (event: unknown) => void;

const SOURCE = fs.readFileSync(path.resolve(__dirname, '../../sw/tenant-push.js'), 'utf8');
const HEAL_SOURCE = fs.readFileSync(path.resolve(__dirname, '../../sw/heal.js'), 'utf8');
const CHROME_UA =
  'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const IOS_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const ENDPOINT = 'https://push.example/phone-endpoint';
const SCOPE = 'https://vera.example/';

function boot({
  userAgent = CHROME_UA,
  subscription = { endpoint: ENDPOINT } as { endpoint: string } | null,
  fetchImpl,
}: { userAgent?: string; subscription?: { endpoint: string } | null; fetchImpl?: jest.Mock } = {}) {
  const listeners: Record<string, Listener> = {};
  const shown: FakeNotification[] = [];
  const opened: string[] = [];
  const navigated: string[] = [];
  const fetchMock = fetchImpl ?? jest.fn(async () => ({ ok: true }));
  const make = (
    title: string,
    options: {
      tag?: string;
      data?: Record<string, unknown>;
      timestamp?: number;
      requireInteraction?: boolean;
    } = {},
  ): FakeNotification => {
    const notification: FakeNotification = {
      title,
      tag: options.tag,
      data: options.data,
      requireInteraction: options.requireInteraction,
      timestamp: options.timestamp ?? Date.now(),
      closed: false,
      close() {
        notification.closed = true;
      },
    };
    return notification;
  };
  const visible = () => shown.filter((n) => !n.closed);
  const registration = {
    scope: SCOPE,
    showNotification: jest.fn(async (title: string, options: Record<string, unknown>) => {
      const replaced = visible().find((n) => options.tag && n.tag === options.tag);
      replaced?.close();
      shown.push(make(title, options));
    }),
    getNotifications: jest.fn(async (filter?: { tag?: string }) =>
      visible().filter((n) => !filter?.tag || n.tag === filter.tag),
    ),
    pushManager: { getSubscription: jest.fn(async () => subscription) },
  };
  const clients = {
    matchAll: jest.fn(
      async () =>
        [] as Array<{
          id?: string;
          url?: string;
          focus: () => Promise<unknown>;
          navigate: (u: string) => Promise<unknown>;
          postMessage?: (message: unknown) => void;
        }>,
    ),
    openWindow: jest.fn(async (url: string) => {
      opened.push(url);
    }),
  };
  const self = {
    registration,
    clients,
    navigator: { userAgent },
    addEventListener: (name: string, fn: Listener) => {
      listeners[name] = fn;
    },
  };
  new Function('self', 'fetch', SOURCE)(self, fetchMock);

  const waited: Promise<unknown>[] = [];
  const settle = () => Promise.all(waited.splice(0));
  const push = async (payload: unknown) => {
    listeners.push({
      data: { json: () => payload },
      waitUntil: (p: Promise<unknown>) => waited.push(p),
    });
    await settle();
  };
  const click = async (notification: FakeNotification) => {
    listeners.notificationclick({
      notification,
      waitUntil: (p: Promise<unknown>) => waited.push(p),
    });
    await settle();
  };
  /** A message to the worker, the way a page's `postMessage` reaches it. */
  const message = (data: unknown, sourceId: string) =>
    listeners.message({ data, source: { id: sourceId } });
  return {
    push,
    click,
    message,
    shown,
    visible,
    opened,
    navigated,
    registration,
    clients,
    fetchMock,
    make,
  };
}

describe('a push that is a notification', () => {
  it('is shown under the sender’s tag, at the sender’s time, carrying the conversation and the path', async () => {
    const w = boot();
    await w.push({
      from: 'Vera',
      text: 'done',
      conversationId: 'c1',
      tag: 'run-LOR-9',
      at: 1234,
      path: '/c/c1?task=LOR-9',
    });
    const [n] = w.visible();
    expect(n.tag).toBe('run-LOR-9');
    expect(n.timestamp).toBe(1234);
    expect(n.data).toEqual({ conversationId: 'c1', path: '/c/c1?task=LOR-9' });
  });

  it('a push from a sender that sent no tag falls back to the conversation’s chat tag', async () => {
    const w = boot();
    await w.push({ from: 'Vera', text: 'hi', conversationId: 'c7' });
    expect(w.visible()[0].tag).toBe('chat-c7');
  });

  it('a newer push under the same tag replaces the older one on the device', async () => {
    const w = boot();
    await w.push({ from: 'Vera', text: 'one', conversationId: 'c1', tag: 'chat-c1' });
    await w.push({ from: 'Vera', text: 'two', conversationId: 'c1', tag: 'chat-c1' });
    expect(w.visible()).toHaveLength(1);
  });
});

describe('a close push', () => {
  it('closes every notification under its tags and shows nothing', async () => {
    const w = boot();
    await w.push({ from: 'Vera', text: 'a', conversationId: 'c1', tag: 'chat-c1' });
    await w.push({ from: 'Vera', text: 'b', conversationId: 'c2', tag: 'chat-c2' });
    const shownBefore = w.registration.showNotification.mock.calls.length;
    await w.push({ type: 'close', tags: ['chat-c1'], at: Date.now() + 1000 });
    expect(w.visible().map((n) => n.tag)).toEqual(['chat-c2']);
    expect(w.registration.showNotification.mock.calls.length).toBe(shownBefore);
  });

  it('leaves a notification that is newer than the close', async () => {
    const w = boot();
    await w.push({ from: 'Vera', text: 'late', conversationId: 'c1', tag: 'chat-c1', at: 2000 });
    await w.push({ type: 'close', tags: ['chat-c1'], at: 1000 });
    expect(w.visible()).toHaveLength(1);
    await w.push({ type: 'close', tags: ['chat-c1'], at: 2000 });
    expect(w.visible()).toHaveLength(0);
  });

  it('closes a conversation’s run note and browser question but never a gate’s decision link', async () => {
    const w = boot();
    await w.push({ from: 'Vera', text: 'n', conversationId: 'c1', tag: 'run-LOR-1', at: 10 });
    await w.push({ from: 'Vera', text: 'q', conversationId: 'c1', tag: 'browser-ask-t1', at: 10 });
    await w.push({
      from: 'Vera',
      text: 'g',
      conversationId: 'c1',
      tag: 'gate-g1',
      url: 'http://host/d/x/y',
      at: 10,
    });
    await w.push({ from: 'Vera', text: 'o', conversationId: 'c2', tag: 'chat-c2', at: 10 });
    await w.push({ type: 'close', tags: ['chat-c1'], conversationId: 'c1', at: 100 });
    expect(
      w
        .visible()
        .map((n) => n.tag)
        .sort(),
    ).toEqual(['chat-c2', 'gate-g1']);
    await w.push({ type: 'close', tags: ['gate-g1'], at: 100 });
    expect(w.visible().map((n) => n.tag)).toEqual(['chat-c2']);
  });

  it('ignores malformed tags and a close with nothing to find', async () => {
    const w = boot();
    await w.push({ from: 'Vera', text: 'a', conversationId: 'c1', tag: 'chat-c1' });
    await w.push({ type: 'close', tags: [1, null, { a: 1 }] });
    await w.push({ type: 'close' });
    expect(w.visible()).toHaveLength(1);
  });

  it('on WebKit, which revokes a subscription whose pushes show nothing, shows a placeholder and closes it at once', async () => {
    const w = boot({ userAgent: IOS_UA });
    await w.push({ from: 'Vera', text: 'a', conversationId: 'c1', tag: 'chat-c1' });
    await w.push({ type: 'close', tags: ['chat-c1'], at: Date.now() + 1000 });
    expect(w.registration.showNotification).toHaveBeenLastCalledWith(
      'Assistente',
      expect.objectContaining({ tag: 'tenant-close', silent: true }),
    );
    expect(w.visible()).toHaveLength(0);
  });
});

describe('a click', () => {
  it('closes the notification here, reports its tag and conversation with the subscription endpoint, and opens the conversation', async () => {
    const w = boot();
    await w.push({ from: 'Vera', text: 'a', conversationId: 'c1', tag: 'chat-c1' });
    await w.click(w.shown[0]);
    expect(w.shown[0].closed).toBe(true);
    expect(w.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = w.fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('/api/tenant/notifications/handled');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      endpoint: ENDPOINT,
      tag: 'chat-c1',
      conversationId: 'c1',
    });
    expect(w.opened).toEqual([`${SCOPE}c/c1`]);
  });

  it('opens the conversation on its task when the push names the path', async () => {
    const w = boot();
    await w.push({
      from: 'Vera',
      text: 'q',
      conversationId: 'c1',
      tag: 'run-LOR-9',
      path: '/c/c1?task=LOR-9',
    });
    await w.click(w.shown[0]);
    expect(w.opened).toEqual([`${SCOPE}c/c1?task=LOR-9`]);
  });

  it('lets the path win over the conversation when a push carries both', async () => {
    const w = boot();
    await w.push({
      from: 'Vera',
      text: 'screen',
      conversationId: 'c1',
      tag: 'gate-g2',
      path: '/c/c1?browser=personal&control=1',
    });
    await w.click(w.shown[0]);
    expect(w.opened).toEqual([`${SCOPE}c/c1?browser=personal&control=1`]);
  });

  it('opens an artifact on its own path and reports its tag, so the other devices close it', async () => {
    const w = boot();
    await w.push({
      from: 'Vera · nuovo artefatto da guardare',
      text: 'Pannello (assistant)',
      tag: 'artifact-vera-browser-panel',
      path: '/artifacts/vera-browser-panel',
    });
    expect(w.visible()[0].data).toEqual({
      conversationId: null,
      path: '/artifacts/vera-browser-panel',
    });
    await w.click(w.shown[0]);
    expect(w.opened).toEqual([`${SCOPE}artifacts/vera-browser-panel`]);
    const [, init] = w.fetchMock.mock.calls[0] as [string, { body: string }];
    expect(JSON.parse(init.body)).toEqual({
      endpoint: ENDPOINT,
      tag: 'artifact-vera-browser-panel',
    });
  });

  it('never follows a path that leaves this origin, and never shows an address as a target', async () => {
    const w = boot();
    for (const target of [
      '//evil.example/x',
      'https://evil.example/x',
      '/a b',
      '/a\\b',
      'artifacts/x',
    ]) {
      await w.push({ from: 'Vera', text: 'x', tag: `artifact-${w.shown.length}`, path: target });
    }
    expect(w.visible().every((n) => n.data?.path === undefined)).toBe(true);
    // A push of an older sender that still carries a link is not followed either: only the path counts.
    await w.push({ from: 'Vera', text: 'old', tag: 'gate-old', url: 'http://host:6190/d/x/y' });
    expect(w.shown[w.shown.length - 1].data).toEqual({ conversationId: null });
    await w.click(w.shown[w.shown.length - 1]);
    expect(w.opened).toEqual([SCOPE]);
  });

  it('opens the app on a question and does not report it: a gate stays on the other devices until it is answered', async () => {
    const w = boot();
    await w.push({
      from: 'Vera',
      text: 'g',
      tag: 'gate-g1',
      path: '/c/new?browser=personal&ask=gate-g1',
    });
    expect(w.shown[0].requireInteraction).toBe(true);
    await w.click(w.shown[0]);
    expect(w.fetchMock).not.toHaveBeenCalled();
    expect(w.opened).toEqual([`${SCOPE}c/new?browser=personal&ask=gate-g1`]);
  });

  it('still opens the window when the report fails or there is no subscription', async () => {
    const down = boot({
      fetchImpl: jest.fn(async () => {
        throw new Error('offline');
      }),
    });
    await down.push({ from: 'Vera', text: 'a', conversationId: 'c1', tag: 'chat-c1' });
    await down.click(down.shown[0]);
    expect(down.opened).toEqual([`${SCOPE}c/c1`]);

    const none = boot({ subscription: null });
    await none.push({ from: 'Vera', text: 'a', conversationId: 'c1', tag: 'chat-c1' });
    await none.click(none.shown[0]);
    expect(none.fetchMock).not.toHaveBeenCalled();
    expect(none.opened).toEqual([`${SCOPE}c/c1`]);
  });

  it('focuses and navigates an open window of the app rather than opening another', async () => {
    const w = boot();
    const focus = jest.fn(async () => undefined);
    const navigate = jest.fn(async () => undefined);
    w.clients.matchAll.mockResolvedValueOnce([{ url: `${SCOPE}c/old`, focus, navigate }]);
    await w.push({ from: 'Vera', text: 'a', tag: 'gate-g3', path: '/c/new?ask=gate-g3' });
    await w.click(w.shown[0]);
    expect(focus).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(`${SCOPE}c/new?ask=gate-g3`);
    expect(w.opened).toEqual([]);
  });

  it('ignores a window that is not a page of the app and opens one on this origin instead', async () => {
    const w = boot();
    const focus = jest.fn(async () => undefined);
    const navigate = jest.fn(async () => undefined);
    w.clients.matchAll.mockResolvedValueOnce([
      { url: 'https://other.example/c/old', focus, navigate },
    ]);
    await w.push({ from: 'Vera', text: 'a', conversationId: 'c1', tag: 'chat-c1' });
    await w.click(w.shown[0]);
    expect(focus).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(w.opened).toEqual([`${SCOPE}c/c1`]);
  });
});

/**
 * LOR-749: the tap on a screen handoff's push brought the app to the front on an empty new chat instead of opening the
 * conversation with the screen. The path is right in the push (`src/services/escalation/handoff.mjs`, `handoffPathFor`), so
 * what these pin is that the window that is already open ends up on it whichever step of opening it the device refuses.
 */
describe('a tap while the app is already open', () => {
  const CONVERSATION = '96ae1319-29da-55e5-b138-eccfa787711e';
  const HANDOFF = `/c/${CONVERSATION}?browser=personal&control=1`;
  const ACK = { type: 'LC_OPEN_PATH_ACK' };

  /** A window of the app that is on a new chat, with the parts of a `WindowClient` the worker uses. */
  function windowOf(
    w: { clients: { matchAll: jest.Mock } },
    overrides: Record<string, unknown> = {},
  ) {
    const client = {
      id: 'win-1',
      url: `${SCOPE}c/new`,
      focus: jest.fn(async (): Promise<unknown> => undefined),
      navigate: jest.fn(async (_url: string): Promise<unknown> => undefined),
      postMessage: jest.fn((_message: unknown): void => undefined),
      ...overrides,
    };
    w.clients.matchAll.mockResolvedValueOnce([client]);
    return client;
  }
  const handoff = (w: { push: (payload: unknown) => Promise<void> }, path = HANDOFF) =>
    w.push({ from: 'Vera', text: 'screen', tag: 'gate-g9', path });

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('asks the page to open the handoff path, and does nothing more once that page says it did', async () => {
    const w = boot();
    const client = windowOf(w);
    client.postMessage.mockImplementation(() => w.message(ACK, 'win-1'));
    await handoff(w);
    await w.click(w.shown[0]);
    expect(client.postMessage).toHaveBeenCalledTimes(1);
    expect(client.postMessage).toHaveBeenCalledWith({
      type: 'LC_OPEN_PATH',
      path: HANDOFF,
      at: expect.any(Number),
    });
    expect(client.focus).toHaveBeenCalled();
    expect(client.navigate).not.toHaveBeenCalled();
    expect(w.opened).toEqual([]);
  });

  it('navigates a page that does not answer, to the same address, after it has had its time', async () => {
    jest.useFakeTimers();
    const w = boot();
    // An answer from some other window is not this page's.
    const client = windowOf(w);
    client.postMessage.mockImplementation(() => w.message(ACK, 'win-2'));
    await handoff(w);
    const clicking = w.click(w.shown[0]);
    await jest.advanceTimersByTimeAsync(1999);
    expect(client.navigate).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2);
    await clicking;
    expect(client.navigate).toHaveBeenCalledTimes(1);
    expect(client.navigate).toHaveBeenCalledWith(
      `${SCOPE}c/${CONVERSATION}?browser=personal&control=1`,
    );
    expect(w.opened).toEqual([]);
  });

  it('navigates at once when the page cannot even be written to', async () => {
    const w = boot();
    const client = windowOf(w, { postMessage: undefined });
    await handoff(w);
    await w.click(w.shown[0]);
    expect(client.navigate).toHaveBeenCalledWith(
      `${SCOPE}c/${CONVERSATION}?browser=personal&control=1`,
    );
    expect(w.opened).toEqual([]);
  });

  it('opens the address in a window when the device refuses the navigation (a window the worker does not control)', async () => {
    const w = boot();
    const client = windowOf(w, {
      postMessage: undefined,
      navigate: jest.fn(async () => {
        throw new TypeError('the client is not controlled by this worker');
      }),
    });
    await handoff(w);
    await w.click(w.shown[0]);
    expect(client.focus).toHaveBeenCalled();
    expect(w.opened).toEqual([`${SCOPE}c/${CONVERSATION}?browser=personal&control=1`]);
    expect(console.warn).toHaveBeenCalled();
  });

  it('opens the address in a window when the navigation never finishes', async () => {
    jest.useFakeTimers();
    const w = boot();
    windowOf(w, {
      postMessage: undefined,
      navigate: jest.fn(() => new Promise<never>(() => undefined)),
    });
    await handoff(w);
    const clicking = w.click(w.shown[0]);
    await jest.advanceTimersByTimeAsync(2999);
    expect(w.opened).toEqual([]);
    await jest.advanceTimersByTimeAsync(2);
    await clicking;
    expect(w.opened).toEqual([`${SCOPE}c/${CONVERSATION}?browser=personal&control=1`]);
  });

  it('does not let a window that cannot be raised stop the target from being opened', async () => {
    const w = boot();
    const client = windowOf(w, {
      focus: jest.fn(async () => {
        throw new DOMException('Not allowed to focus a window.', 'InvalidAccessError');
      }),
    });
    client.postMessage.mockImplementation(() => w.message(ACK, 'win-1'));
    await handoff(w);
    await w.click(w.shown[0]);
    expect(client.postMessage).toHaveBeenCalledWith(expect.objectContaining({ path: HANDOFF }));
    expect(client.focus).toHaveBeenCalled();
    expect(client.navigate).not.toHaveBeenCalled();
  });

  it('only raises the window for a push that names no place', async () => {
    const w = boot();
    const client = windowOf(w);
    await w.push({ from: 'Vera', text: 'hi', tag: 'tenant-inbox' });
    await w.click(w.shown[0]);
    expect(client.focus).toHaveBeenCalled();
    expect(client.postMessage).not.toHaveBeenCalled();
    expect(client.navigate).not.toHaveBeenCalled();
    expect(w.opened).toEqual([]);
  });

  it('opens the conversation with the screen when the app is closed', async () => {
    const w = boot();
    await handoff(w);
    await w.click(w.shown[0]);
    expect(w.opened).toEqual([`${SCOPE}c/${CONVERSATION}?browser=personal&control=1`]);
  });

  it('opens the new-chat route with the screen for a handoff that came from no conversation', async () => {
    const w = boot();
    const client = windowOf(w);
    client.postMessage.mockImplementation(() => w.message(ACK, 'win-1'));
    await handoff(w, '/c/new?browser=personal&control=1');
    expect(w.visible()[0].data).toEqual({
      conversationId: null,
      path: '/c/new?browser=personal&control=1',
    });
    await w.click(w.shown[0]);
    expect(client.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/c/new?browser=personal&control=1' }),
    );
  });

  it('ignores an answer that nobody asked for', async () => {
    const w = boot();
    expect(() => w.message(ACK, 'win-9')).not.toThrow();
    expect(() => w.message({ type: 'LC_SW_PONG' }, 'win-9')).not.toThrow();
    expect(() => w.message(null, 'win-9')).not.toThrow();
  });

  it('shares the generated worker’s global scope with the heal script without declaring a name twice', () => {
    // `importScripts` runs both as classic scripts in one global lexical scope: a repeated `const` is a SyntaxError that
    // would stop the whole worker, push and update healing included.
    expect(() => new Function('self', 'fetch', `${HEAL_SOURCE}\n${SOURCE}`)).not.toThrow();
  });
});
