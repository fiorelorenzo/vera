import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ScreenView from '../ScreenView';
import { FRAME_WAIT_MS } from '../useScreenSession';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      en[key]?.replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) =>
        String(values?.[name] ?? ''),
      ) ?? key,
  };
});

jest.mock('@librechat/client', () => ({}));

/** What the page of noVNC's `RFB` the view touches, as an event emitter: the test plays the server. */
class MockRFB extends EventTarget {
  static instances: MockRFB[] = [];
  scaleViewport = false;
  clipViewport = true;
  dragViewport = false;
  resizeSession = true;
  showDotCursor = false;
  qualityLevel = 0;
  compressionLevel = 0;
  background = '';
  disconnected = 0;
  /** Whether the server's first update is drawn on the canvas: until then the canvas is transparent, as noVNC's is. */
  painted = false;
  sent: Array<[number, string | null]> = [];
  pasted: string[] = [];
  constructor(
    public target: HTMLElement,
    public channel: MockSocket,
    public options: { wsProtocols?: string[] },
  ) {
    super();
    MockRFB.instances.push(this);
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    Object.defineProperty(canvas, 'getContext', {
      value: () => ({ getImageData: () => ({ data: [0, 0, 0, this.painted ? 255 : 0] }) }),
    });
    target.appendChild(canvas);
  }

  disconnect() {
    this.disconnected += 1;
  }

  focused = 0;
  focus() {
    this.focused += 1;
  }

  sendKey(keysym: number, code: string | null) {
    this.sent.push([keysym, code]);
  }

  clipboardPasteFrom(text: string) {
    this.pasted.push(text);
  }

  connect() {
    this.dispatchEvent(new Event('connect'));
  }

  drop(clean: boolean) {
    this.dispatchEvent(new CustomEvent('disconnect', { detail: { clean } }));
  }
}

class MockSocket extends EventTarget {
  static instances: MockSocket[] = [];
  closed = 0;
  constructor(
    public url: string,
    public protocols: string[],
  ) {
    super();
    MockSocket.instances.push(this);
  }

  close() {
    this.closed += 1;
  }

  /** The host (or the network) ends the socket: the close event noVNC and the view both see. */
  end(code: number, reason = '') {
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
  }
}

jest.mock('@novnc/novnc', () => ({ __esModule: true, default: MockRFB }));

type Reply = { status?: number; body: Record<string, unknown> };
let routes: Record<string, Reply[]>;
let calls: Array<{ path: string; body: unknown }>;

const fetchMock = jest.fn(async (path: string, init?: { body?: string }) => {
  calls.push({ path, body: init?.body != null ? JSON.parse(init.body) : undefined });
  const reply = routes[path]?.shift();
  if (reply == null) {
    throw new Error(`no reply for ${path}`);
  }
  const status = reply.status ?? 200;
  return { ok: status < 400, status, json: async () => reply.body } as Response;
});

const TICKET = '/api/tenant/screen/personal/ticket';
const HANDOFF = '/api/tenant/browser/handoff';
const DONE = '/api/tenant/screen/personal/done';
const FIT = '/api/tenant/screen/personal/fit';
const UNFIT = '/api/tenant/screen/personal/unfit';
const ticket = (value: string): Reply => ({
  body: { ticket: value, wsPath: '/api/tenant/screen/personal/ws', expiresInMs: 20000 },
});
const TIMING = '/api/tenant/screen/personal/timing';
const noHandoff: Reply = { status: 404, body: { code: 'no-handoff' } };
const countOf = (path: string) => calls.filter((call) => call.path === path).length;
/** What the session asked for, in order, apart from its report of how long that took. */
const asked = () => calls.map((call) => call.path).filter((path) => path !== TIMING);
/** The body the view sent the timing route: the view builds it from numbers and a flag, which each test then checks. */
const timingSent = (): Record<string, unknown> => {
  const body: unknown = calls.find((call) => call.path === TIMING)?.body;
  return body != null && typeof body === 'object' ? { ...body } : {};
};

/** Whether the test runs on jest's clock: a wait then has to move it. */
let onFakeClock = false;
const fakeTimers = () => {
  onFakeClock = true;
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
};
/** Lets `ms` pass in the test's own clock, inside `act`. */
const pass = (ms: number) =>
  act(async () => {
    if (onFakeClock) {
      await jest.advanceTimersByTimeAsync(ms);
      return;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    await promise;
  });
/** The server's first update is drawn on the canvas of the screen opened last: what ends the wait. The view looks on every animation frame. */
const firstFrame = async () => {
  MockRFB.instances[MockRFB.instances.length - 1].painted = true;
  await pass(40);
};

/** Connected: the handshake is done, the first frame is not drawn yet. */
const connected = async () => {
  await waitFor(() => expect(MockRFB.instances.length).toBeGreaterThan(0));
  const rfb = MockRFB.instances[MockRFB.instances.length - 1];
  act(() => rfb.connect());
  return rfb;
};

const live = async () => {
  const rfb = await connected();
  await firstFrame();
  await screen.findByText('You have control of Personale. The assistant waits until you are done.');
  return rfb;
};

beforeEach(() => {
  MockRFB.instances = [];
  MockSocket.instances = [];
  calls = [];
  routes = {};
  onFakeClock = false;
  fetchMock.mockClear();
  (globalThis as { fetch: unknown }).fetch = fetchMock;
  (globalThis as { WebSocket: unknown }).WebSocket = MockSocket;
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

describe('ScreenView', () => {
  it('asks for a ticket, opens the socket with it and goes live fitted to the panel', async () => {
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    const rfb = await live();

    expect(countOf(TICKET)).toBe(1);
    expect(countOf(HANDOFF)).toBe(0);
    expect(MockSocket.instances).toHaveLength(1);
    expect(MockSocket.instances[0].url).toBe(
      `ws://${window.location.host}/api/tenant/screen/personal/ws?ticket=t1`,
    );
    expect(MockSocket.instances[0].protocols).toEqual(['binary']);
    expect(rfb.options.wsProtocols).toEqual(['binary']);
    expect(rfb.scaleViewport).toBe(true);
    expect(rfb.clipViewport).toBe(false);
    expect(rfb.resizeSession).toBe(false);
    expect(screen.getByRole('application', { name: 'Screen of Personale' })).toBeInTheDocument();
  });

  it('shows why the screen was asked for and its steps beside it, and nothing for one the person took', async () => {
    const why = {
      reason: 'AWS sign-in: password and MFA code',
      steps: ['Type the password', 'Press Done'],
    };
    routes[TICKET] = [{ body: { ...(ticket('t1').body as object), asked: why } }];
    const view = render(
      <ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />,
    );
    await live();

    expect(screen.getByText(why.reason)).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(why.steps);
    view.unmount();

    routes[HANDOFF] = [{ body: { granted: true, ticket: 't2' } }];
    render(<ScreenView label="Personale" profile="personal" onRelease={jest.fn()} />);
    await live();
    expect(screen.queryByTestId('screen-asked')).not.toBeInTheDocument();
  });

  it('starts the handoff when the ticket says none is open, then asks for the ticket again', async () => {
    routes[TICKET] = [noHandoff, ticket('t2')];
    routes[HANDOFF] = [{ body: { granted: true, deadline: '2026-10-20T10:00:00Z' } }];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    await live();

    expect(asked()).toEqual([TICKET, HANDOFF, TICKET]);
    expect(calls[1].body).toEqual({ profile: 'personal', withTicket: true });
    expect(MockSocket.instances[0].url).toContain('ticket=t2');
  });

  it('starts the handoff straight away when none is held and takes the ticket from its answer: one request', async () => {
    routes[HANDOFF] = [{ body: { granted: true, deadline: '2026-10-20T10:00:00Z', ticket: 't9' } }];
    render(<ScreenView label="Personale" profile="personal" onRelease={jest.fn()} />);
    await live();

    expect(asked()).toEqual([HANDOFF]);
    expect(calls[0].body).toEqual({ profile: 'personal', withTicket: true });
    expect(MockSocket.instances).toHaveLength(1);
    expect(MockSocket.instances[0].url).toContain('ticket=t9');
  });

  it('still asks for the ticket after a start whose answer carries none', async () => {
    routes[HANDOFF] = [{ body: { granted: true } }];
    routes[TICKET] = [ticket('t5')];
    render(<ScreenView label="Personale" profile="personal" onRelease={jest.fn()} />);
    await live();

    expect(asked()).toEqual([HANDOFF, TICKET]);
    expect(MockSocket.instances[0].url).toContain('ticket=t5');
  });

  it('shows the last picture under the starting state and gives way to the screen at its first frame', async () => {
    routes[HANDOFF] = [{ body: { granted: true, ticket: 't1' } }];
    render(
      <ScreenView
        profile="personal"
        label="Personale"
        poster="blob:last-picture"
        onRelease={jest.fn()}
      />,
    );
    const poster = screen.getByTestId('screen-poster');
    expect(poster).toHaveAttribute('src', 'blob:last-picture');
    expect(poster).toHaveAttribute('data-visible', 'true');
    expect(screen.getByTestId('screen-loading')).toHaveTextContent(
      'Asking for control of Personale…',
    );

    // Handshake done, nothing drawn yet: still the picture, now under the connecting sentence, and no control message yet.
    await connected();
    expect(screen.getByTestId('screen-view')).toHaveAttribute('data-phase', 'live');
    expect(screen.getByTestId('screen-poster')).toHaveAttribute('data-visible', 'true');
    expect(screen.getByTestId('screen-loading')).toHaveTextContent('Connecting to the screen…');
    expect(screen.queryByText(/You have control of Personale/)).toBeNull();
    expect(screen.getAllByRole('status')).toHaveLength(1);

    await firstFrame();
    expect(screen.queryByTestId('screen-loading')).toBeNull();
    expect(screen.getByTestId('screen-poster')).toHaveAttribute('data-visible', 'false');
    expect(screen.getByText(/You have control of Personale/)).toBeInTheDocument();
    // It fades out, then it is gone.
    await waitFor(() => expect(screen.queryByTestId('screen-poster')).toBeNull());
  });

  it('shows no picture where there is none: the mark on the plain box, as before', async () => {
    routes[HANDOFF] = [{ body: { granted: true, ticket: 't1' } }];
    render(<ScreenView label="Personale" profile="personal" onRelease={jest.fn()} />);
    expect(screen.queryByTestId('screen-poster')).toBeNull();
    expect(screen.getByTestId('screen-loading').className).toContain('bg-surface-secondary');
    await live();
  });

  it('shows the screen after a moment even when no update ever arrives', async () => {
    fakeTimers();
    routes[HANDOFF] = [{ body: { granted: true, ticket: 't1' } }];
    render(
      <ScreenView profile="personal" label="Personale" poster="blob:p" onRelease={jest.fn()} />,
    );
    await connected();
    expect(screen.getByTestId('screen-poster')).toHaveAttribute('data-visible', 'true');
    await pass(FRAME_WAIT_MS);
    expect(screen.getByTestId('screen-poster')).toHaveAttribute('data-visible', 'false');
    expect(screen.getByText(/You have control of Personale/)).toBeInTheDocument();
  });

  it('does not bring the picture back while it reconnects after a drop', async () => {
    fakeTimers();
    routes[HANDOFF] = [{ body: { granted: true, ticket: 't1' } }];
    routes[TICKET] = [ticket('t2')];
    render(
      <ScreenView profile="personal" label="Personale" poster="blob:p" onRelease={jest.fn()} />,
    );
    const rfb = await live();
    await pass(300);
    act(() => {
      MockSocket.instances[0].end(1006);
      rfb.drop(false);
    });
    expect(
      await screen.findByText('The connection dropped. Reconnecting, attempt 1 of 3…'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('screen-poster')).toBeNull();

    // The reconnect is not a take-control: it is not timed again.
    await pass(1000);
    await waitFor(() => expect(MockRFB.instances).toHaveLength(2));
    act(() => MockRFB.instances[1].connect());
    // Connected again, first frame not drawn: the loader of the plain box, never the picture of the first take-control.
    expect(screen.getByTestId('screen-view')).toHaveAttribute('data-phase', 'live');
    expect(screen.queryByTestId('screen-poster')).toBeNull();
    expect(screen.getByTestId('screen-loading').className).toContain('bg-surface-secondary');
    await firstFrame();
    expect(screen.queryByTestId('screen-poster')).toBeNull();
    expect(countOf(TIMING)).toBe(1);
  });

  it('reports how long each step took once the first frame is drawn, and only for the first connection', async () => {
    routes[HANDOFF] = [{ body: { granted: true, ticket: 't1' } }];
    routes[TIMING] = [
      { status: 204, body: {} },
      { status: 204, body: {} },
    ];
    render(<ScreenView label="Personale" profile="personal" onRelease={jest.fn()} />);
    await connected();
    expect(countOf(TIMING)).toBe(0);
    await firstFrame();
    await waitFor(() => expect(countOf(TIMING)).toBe(1));
    const timing = timingSent();
    expect(timing.started).toBe(true);
    const { grantedMs, socketMs, connectedMs, frameMs } = timing;
    for (const value of [grantedMs, socketMs, connectedMs, frameMs]) {
      expect(Number.isInteger(value)).toBe(true);
    }
    expect(frameMs).toBeGreaterThanOrEqual(Number(connectedMs));
    expect(connectedMs).toBeGreaterThanOrEqual(Number(grantedMs));
  });

  it('does not say it started a handoff that was already open', async () => {
    routes[TICKET] = [ticket('t1')];
    routes[TIMING] = [{ status: 204, body: {} }];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    await live();
    await waitFor(() => expect(countOf(TIMING)).toBe(1));
    expect(timingSent().started).toBe(false);
  });

  it('shows the reason when the handoff is refused and opens no socket', async () => {
    routes[TICKET] = [noHandoff];
    routes[HANDOFF] = [{ body: { granted: false, reason: 'the assistant is using it' } }];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);

    expect(
      await screen.findByText('Control was not given: the assistant is using it'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(MockSocket.instances).toHaveLength(0);
    expect(countOf(TICKET)).toBe(1);
  });

  it('ends on close code 4001 and never retries', async () => {
    fakeTimers();
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    const rfb = await live();

    act(() => {
      MockSocket.instances[0].end(4001, 'ended');
      rfb.drop(true);
    });
    expect(
      await screen.findByText('The handoff ended. The screen is back with the assistant.'),
    ).toBeInTheDocument();
    // One sentence, one live region: the overlay's, not the footer's too.
    expect(screen.getAllByRole('status')).toHaveLength(1);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10000);
    });
    expect(countOf(TICKET)).toBe(1);
    expect(MockRFB.instances).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('treats a normal close as the end, and noVNC calling a server-side drop clean is not one', async () => {
    fakeTimers();
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    const rfb = await live();
    act(() => {
      MockSocket.instances[0].end(1000);
      rfb.drop(true);
    });
    expect(screen.getByTestId('screen-view')).toHaveAttribute('data-phase', 'ended');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10000);
    });
    expect(countOf(TICKET)).toBe(1);
  });

  it('retries a 1006 drop even though noVNC reports it clean', async () => {
    fakeTimers();
    routes[TICKET] = [ticket('t1'), ticket('t2')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    const rfb = await live();
    act(() => {
      MockSocket.instances[0].end(1006);
      rfb.drop(true);
    });
    expect(screen.getByTestId('screen-view')).toHaveAttribute('data-phase', 'connecting');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    await waitFor(() => expect(countOf(TICKET)).toBe(2));
  });

  it('shows the refusal and does not retry on close code 4002', async () => {
    fakeTimers();
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    await waitFor(() => expect(MockRFB.instances).toHaveLength(1));
    act(() => {
      MockSocket.instances[0].end(4002, 'refused');
      MockRFB.instances[0].drop(false);
    });
    expect(screen.getByTestId('screen-view')).toHaveAttribute('data-phase', 'error');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10000);
    });
    expect(countOf(TICKET)).toBe(1);
  });

  it('reconnects after an unclean drop with a fresh ticket, never the old one', async () => {
    fakeTimers();
    routes[TICKET] = [ticket('t1'), ticket('t2')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    const first = await live();

    act(() => {
      MockSocket.instances[0].end(1006);
      first.drop(false);
    });
    expect(
      await screen.findByText('The connection dropped. Reconnecting, attempt 1 of 3…'),
    ).toBeInTheDocument();
    expect(countOf(TICKET)).toBe(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    await waitFor(() => expect(MockRFB.instances).toHaveLength(2));
    expect(countOf(TICKET)).toBe(2);
    expect(MockSocket.instances[1].url).toContain('ticket=t2');
    expect(MockSocket.instances[1].url).not.toContain('ticket=t1');
    expect(MockSocket.instances[0].url).toContain('ticket=t1');
    act(() => MockRFB.instances[1].connect());
    expect(screen.getByTestId('screen-view')).toHaveAttribute('data-phase', 'live');
  });

  it('gives up after three attempts, 1s, 2s and 4s apart, with a fresh ticket each', async () => {
    fakeTimers();
    routes[TICKET] = [ticket('t1'), ticket('t2'), ticket('t3'), ticket('t4')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    let rfb = await live();
    for (const [index, wait] of [1000, 2000, 4000].entries()) {
      act(() => {
        MockSocket.instances[index].end(1006);
        rfb.drop(false);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(wait - 1);
      });
      expect(MockRFB.instances).toHaveLength(index + 1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1);
      });
      await waitFor(() => expect(MockRFB.instances).toHaveLength(index + 2));
      rfb = MockRFB.instances[index + 1];
    }
    act(() => {
      MockSocket.instances[3].end(1006);
      rfb.drop(false);
    });
    expect(
      await screen.findByText(
        'The screen could not be reached. Check your connection and try again.',
      ),
    ).toBeInTheDocument();
    expect(countOf(TICKET)).toBe(4);
    expect(new Set(MockSocket.instances.map((socket) => socket.url)).size).toBe(4);
  });

  it('ends (not an error) when the handoff is gone by the time it reconnects', async () => {
    fakeTimers();
    routes[TICKET] = [ticket('t1'), noHandoff];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    const rfb = await live();
    act(() => {
      MockSocket.instances[0].end(1006);
      rfb.drop(false);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(
      await screen.findByText('The handoff ended. The screen is back with the assistant.'),
    ).toBeInTheDocument();
    expect(countOf(HANDOFF)).toBe(0);
  });

  it('Done asks the head to end the handoff, then releases once', async () => {
    routes[TICKET] = [ticket('t1')];
    routes[DONE] = [{ body: { closed: true } }];
    const onRelease = jest.fn();
    render(<ScreenView profile="personal" label="Personale" held onRelease={onRelease} />);
    const rfb = await live();

    fireEvent.click(screen.getByRole('button', { name: "I'm done" }));
    await waitFor(() => expect(onRelease).toHaveBeenCalledTimes(1));
    expect(countOf(DONE)).toBe(1);
    expect(calls[calls.length - 1].path).toBe(DONE);
    expect(rfb.disconnected).toBeGreaterThan(0);
    // The socket the host closes after "done" is not an end to show or a drop to retry.
    act(() => {
      MockSocket.instances[0].end(4001, 'ended');
      rfb.drop(true);
    });
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(countOf(TICKET)).toBe(1);
  });

  it('keeps the screen and says so when the host did not close the handoff', async () => {
    routes[TICKET] = [ticket('t1')];
    routes[DONE] = [{ status: 503, body: { ok: false, reason: 'busy' } }];
    const onRelease = jest.fn();
    render(<ScreenView profile="personal" label="Personale" held onRelease={onRelease} />);
    await live();
    fireEvent.click(screen.getByRole('button', { name: "I'm done" }));
    expect(await screen.findByRole('alert')).toHaveTextContent('busy');
    expect(onRelease).not.toHaveBeenCalled();
  });

  it('closes the RFB on unmount without ending the handoff', async () => {
    routes[TICKET] = [ticket('t1')];
    const { unmount } = render(
      <ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />,
    );
    const rfb = await live();
    unmount();

    expect(rfb.disconnected).toBeGreaterThan(0);
    expect(MockSocket.instances[0].closed).toBeGreaterThan(0);
    expect(countOf(DONE)).toBe(0);
  });

  it('does not start twice under StrictMode', async () => {
    routes[TICKET] = [noHandoff, ticket('t1')];
    routes[HANDOFF] = [{ body: { granted: true } }];
    render(
      <React.StrictMode>
        <ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />
      </React.StrictMode>,
    );
    await live();

    expect(countOf(HANDOFF)).toBe(1);
    expect(countOf(TICKET)).toBe(2);
    expect(MockRFB.instances).toHaveLength(1);
    expect(MockSocket.instances).toHaveLength(1);
  });

  it('types text, Backspace and Enter into the remote through the hidden input', async () => {
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    const rfb = await live();
    fireEvent.click(screen.getByRole('button', { name: 'On-screen keyboard' }));
    const input = screen.getByLabelText('Type on the screen');

    fireEvent(
      input,
      new InputEvent('input', { data: 'aé€', inputType: 'insertText', bubbles: true }),
    );
    fireEvent.keyDown(input, { key: 'Backspace' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(rfb.sent).toEqual([
      [0x61, null],
      [0xe9, null],
      [0x01000000 + 0x20ac, null],
      [0xff08, null],
      [0xff0d, null],
    ]);
  });

  it('sends the clipboard to the remote through the fallback field when reading it is not allowed', async () => {
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    const rfb = await live();
    fireEvent.click(screen.getByRole('button', { name: 'Paste into the screen' }));
    const field = await screen.findByLabelText('Paste the text to send to the screen');
    fireEvent.change(field, { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(rfb.pasted).toEqual(['hello']);
  });

  it('zoom switches the fit off and lets one finger pan', async () => {
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    const rfb = await live();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom and pan' }));
    expect([rfb.scaleViewport, rfb.clipViewport, rfb.dragViewport]).toEqual([false, true, true]);
    fireEvent.click(screen.getByRole('button', { name: 'Zoom and pan' }));
    expect([rfb.scaleViewport, rfb.clipViewport, rfb.dragViewport]).toEqual([true, false, false]);
  });

  it('keeps Escape typed in the screen from reaching the panel around it', async () => {
    routes[TICKET] = [ticket('t1')];
    const outer = jest.fn();
    render(
      <div onKeyDown={outer}>
        <ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />
      </div>,
    );
    await live();
    fireEvent.keyDown(screen.getByRole('application'), { key: 'Escape' });
    expect(outer).not.toHaveBeenCalled();
  });

  it('names the profile by its label in the one control message and the accessible name, never by the host name', async () => {
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    await live();
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('application', { name: 'Screen of Personale' })).toBeInTheDocument();
    expect(screen.queryByText(/personal\b/)).toBeNull();
  });

  it('says it is returning control with the label while "I\'m done" is in flight', async () => {
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    await live();
    fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}));
    fireEvent.click(screen.getByRole('button', { name: "I'm done" }));
    expect(await screen.findByText('Returning control of Personale…')).toBeInTheDocument();
  });

  it('takes the keys when it goes live, but never from a message being written', async () => {
    routes[TICKET] = [ticket('t1'), ticket('t2')];
    const { rerender } = render(
      <>
        <textarea aria-label="Message" />
        <ScreenView key="a" profile="personal" label="Personale" held onRelease={jest.fn()} />
      </>,
    );
    expect((await live()).focused).toBe(1);

    screen.getByLabelText('Message').focus();
    rerender(
      <>
        <textarea aria-label="Message" />
        <ScreenView key="b" profile="personal" label="Personale" held onRelease={jest.fn()} />
      </>,
    );
    await waitFor(() => expect(MockRFB.instances).toHaveLength(2));
    act(() => MockRFB.instances[1].connect());
    expect(MockRFB.instances[1].focused).toBe(0);
    expect(screen.getByLabelText('Message')).toHaveFocus();
  });

  it('offers full screen only while the screen is live', async () => {
    routes[TICKET] = [ticket('t1')];
    render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeDisabled();
    await live();
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeEnabled();
  });

  it('fills the viewport in full screen, keeps "I\'m done" in reach, and leaving it keeps control', async () => {
    routes[TICKET] = [ticket('t1')];
    const onRelease = jest.fn();
    render(<ScreenView profile="personal" label="Personale" held onRelease={onRelease} />);
    const rfb = await live();
    const view = screen.getByTestId('screen-view');
    expect(view).toHaveAttribute('data-fullscreen', 'false');
    const focusedBefore = rfb.focused;

    fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
    expect(view).toHaveAttribute('data-fullscreen', 'true');
    expect(view.className).toContain('fixed');
    expect(screen.getByRole('button', { name: "I'm done" })).toBeEnabled();
    // The keys go back to the remote page.
    expect(rfb.focused).toBeGreaterThan(focusedBefore);

    fireEvent.click(screen.getByRole('button', { name: 'Leave full screen' }));
    expect(view).toHaveAttribute('data-fullscreen', 'false');
    expect(view).toHaveAttribute('data-phase', 'live');
    // The same session: no new socket, no new ticket, nothing disconnected, nothing released.
    expect(MockRFB.instances).toHaveLength(1);
    expect(rfb.disconnected).toBe(0);
    expect(countOf(TICKET)).toBe(1);
    expect(onRelease).not.toHaveBeenCalled();
    expect(screen.getByText(/You have control of Personale/)).toBeInTheDocument();
  });

  it('never takes Escape from the remote page: only a key on the toolbar leaves full screen', async () => {
    routes[TICKET] = [ticket('t1')];
    const outer = jest.fn();
    render(
      <div onKeyDown={outer}>
        <ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />
      </div>,
    );
    await live();
    fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
    const view = screen.getByTestId('screen-view');
    fireEvent.keyDown(screen.getByRole('application'), { key: 'Escape' });
    expect(view).toHaveAttribute('data-fullscreen', 'true');
    expect(outer).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Leave full screen' }), { key: 'Escape' });
    expect(view).toHaveAttribute('data-fullscreen', 'false');
    expect(outer).not.toHaveBeenCalled();
  });

  describe('the remote window follows full screen', () => {
    let restore: () => void;
    beforeEach(() => {
      const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
      const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        value: 1440,
      });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        value: 800,
      });
      (globalThis as { ResizeObserver: unknown }).ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      restore = () => {
        if (width) Object.defineProperty(HTMLElement.prototype, 'clientWidth', width);
        if (height) Object.defineProperty(HTMLElement.prototype, 'clientHeight', height);
      };
    });
    afterEach(() => restore());

    it("asks the host for the box's size on entering full screen and for the window back on leaving, keeping control", async () => {
      routes[TICKET] = [ticket('t1')];
      routes[FIT] = [{ body: { fitted: true, width: 1440, height: 800 } }];
      routes[UNFIT] = [{ body: { restored: true } }];
      const onRelease = jest.fn();
      render(<ScreenView profile="personal" label="Personale" held onRelease={onRelease} />);
      await live();
      expect(countOf(FIT)).toBe(0);

      fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
      await waitFor(() => expect(countOf(FIT)).toBe(1));
      expect(calls.find((call) => call.path === FIT)?.body).toEqual({ width: 1440, height: 800 });
      await waitFor(() =>
        expect(screen.getByTestId('screen-view')).toHaveAttribute('data-remote-fit', 'fitted'),
      );

      fireEvent.click(screen.getByRole('button', { name: 'Leave full screen' }));
      await waitFor(() => expect(countOf(UNFIT)).toBe(1));
      expect(calls[calls.length - 1].path).toBe(UNFIT);
      expect(screen.getByTestId('screen-view')).toHaveAttribute('data-phase', 'live');
      expect(onRelease).not.toHaveBeenCalled();
      expect(MockRFB.instances).toHaveLength(1);
    });

    it('keeps the screen fitted into its box when the host cannot resize, and still sends the way back', async () => {
      routes[TICKET] = [ticket('t1')];
      routes[FIT] = [{ body: { fitted: false, reason: 'no' } }];
      routes[UNFIT] = [{ body: { restored: true } }];
      render(<ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />);
      await live();
      fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
      await waitFor(() =>
        expect(screen.getByTestId('screen-view')).toHaveAttribute('data-remote-fit', 'scaled'),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Leave full screen' }));
      await waitFor(() => expect(countOf(UNFIT)).toBe(1));
    });

    it('puts the window back when the panel is closed in full screen', async () => {
      routes[TICKET] = [ticket('t1')];
      routes[FIT] = [{ body: { fitted: true, width: 1440, height: 800 } }];
      routes[UNFIT] = [{ body: { restored: true } }];
      const { unmount } = render(
        <ScreenView profile="personal" label="Personale" held onRelease={jest.fn()} />,
      );
      await live();
      fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
      await waitFor(() => expect(countOf(FIT)).toBe(1));
      unmount();
      await waitFor(() => expect(countOf(UNFIT)).toBe(1));
    });
  });
});
