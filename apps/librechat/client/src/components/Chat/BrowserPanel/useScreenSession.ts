/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * One take-control screen session, as `ScreenView` lives it: get a single-use ticket from the head (starting the handoff first
 * when none is open: the head answers the start with the ticket, so it is one request), open the noVNC `RFB` on the head's
 * same-origin WebSocket, follow it through live / ended / error, and reconnect after an unclean drop with a FRESH ticket each
 * time (never an old one). Closing the panel (unmount) closes the socket and the timers and never ends the handoff: only
 * `done()` does, through the head.
 *
 * What the person waits for is the time from here to the first picture of the screen, and it is kept short and measured: the
 * noVNC chunk is fetched while the handoff runs (and before it, `preloadScreenClient`), the start asks for the ticket in the
 * same request, and the first frame is what ends the wait (`framed`), after which the time each step took is reported to the
 * head (`/timing`), which logs it, so a slow handoff says where it was slow.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type RFB from '@novnc/novnc';

export type ScreenPhase = 'starting' | 'connecting' | 'live' | 'ended' | 'error';

/** Why a session is in `error`: the host's own words when it gave any (`reason`), else which kind of failure. */
export type ScreenFailure = 'refused' | 'unreachable';

export interface ScreenSessionState {
  phase: ScreenPhase;
  /** The screen has drawn its first picture (or has been connected for `FRAME_WAIT_MS` without one): until then the view still shows what it showed while it waited. */
  framed: boolean;
  failure: ScreenFailure | null;
  /** The host's or the head's stated reason for a refusal; data, shown as it came. */
  reason: string | null;
  /** 0 on the first connection; 1..MAX_RETRIES while reconnecting after a drop. */
  attempt: number;
}

export const MAX_RETRIES = 3;
export const BACKOFF_MS = [1000, 2000, 4000] as const;
/** The host closes the socket with these when the handoff ended (4001) or it refused after the upgrade (4002). */
export const CLOSE_ENDED = 4001;
export const CLOSE_REFUSED = 4002;
/** A WebSocket's own normal closes: anything else (1006 above all) is a drop. */
const CLOSE_NORMAL = 1000;
const CLOSE_NO_STATUS = 1005;
/** A connected screen that sends nothing for this long is shown as it is: the host answers the first update request at once, so this is a floor, not a wait. */
export const FRAME_WAIT_MS = 1500;

export interface ScreenSessionInputs {
  profile: string;
  token: string | undefined;
  conversationId: string | undefined;
  /** The web page the window opens on when this view starts the handoff (the profile wizard's site); none leaves the browser as it is. */
  page?: string;
  /** The stream already says a handoff is held on this profile: ask for the ticket first. Otherwise the handoff is started straight away, and a held one is attached to. */
  held?: boolean;
  /** Read at connect time and again by the view when the person toggles zoom. */
  zoom: boolean;
  coarse: boolean;
}

/** Why somebody asked the person for this screen, and what they are to do in it. A screen they took themselves has none. */
export interface ScreenAsk {
  reason: string;
  steps: string[];
}

const askOf = (value: unknown): ScreenAsk | null => {
  const { reason, steps } = (value ?? {}) as { reason?: unknown; steps?: unknown };
  return typeof reason === 'string' && Array.isArray(steps)
    ? { reason, steps: steps.filter((step): step is string => typeof step === 'string') }
    : null;
};

type Outcome =
  | { kind: 'ticket'; ticket: string; started: boolean; asked?: ScreenAsk | null }
  | { kind: 'none' }
  | { kind: 'refused'; reason: string | null }
  | { kind: 'failed' };

interface Ctx {
  profile: string;
  headers: Record<string, string>;
  conversationId: string | undefined;
  page?: string;
}

/** Where a take-control took its time, in milliseconds from its start: what the head logs, and what the card's target is read from. */
export interface ScreenTiming {
  /** This view started the handoff (a swap), against one that was already open. */
  started: boolean;
  /** The ticket was in hand: the handoff (and its swap) answered. */
  grantedMs: number;
  /** The WebSocket to the head was open. */
  socketMs: number;
  /** noVNC finished its handshake. */
  connectedMs: number;
  /** The first picture of the screen was drawn: what the person waited for. */
  frameMs: number;
}

const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;

const readJson = async (response: Response): Promise<Record<string, unknown>> => {
  try {
    const body: unknown = await response.json();
    return body != null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const reasonOf = (body: Record<string, unknown>): string | null => {
  const raw = body.reason ?? body.code;
  return typeof raw === 'string' && raw !== '' ? raw : null;
};

const post = (path: string, ctx: Ctx, body: Record<string, unknown>) =>
  fetch(path, { method: 'POST', headers: ctx.headers, body: JSON.stringify(body) });

async function requestTicket(ctx: Ctx): Promise<Outcome> {
  try {
    const response = await post(
      `/api/tenant/screen/${encodeURIComponent(ctx.profile)}/ticket`,
      ctx,
      {},
    );
    const body = await readJson(response);
    if (response.ok && typeof body.ticket === 'string' && body.ticket !== '') {
      return { kind: 'ticket', ticket: body.ticket, started: false, asked: askOf(body.asked) };
    }
    if (response.status === 404 && body.code === 'no-handoff') {
      return { kind: 'none' };
    }
    return { kind: 'refused', reason: reasonOf(body) };
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * Starts the person's handoff on this profile, and asks for the screen's ticket in the same request: the head mints it as it
 * answers, so the start does not cost a second round trip. A head that answers a grant without one leaves the ticket to be asked for.
 */
async function startHandoff(
  ctx: Ctx,
): Promise<Outcome | { kind: 'granted'; ticket: string | null; asked: ScreenAsk | null }> {
  try {
    const response = await post('/api/tenant/browser/handoff', ctx, {
      profile: ctx.profile,
      withTicket: true,
      ...(ctx.conversationId != null && CONVERSATION_ID.test(ctx.conversationId)
        ? { conversationId: ctx.conversationId }
        : {}),
      ...(ctx.page != null ? { page: ctx.page } : {}),
    });
    const body = await readJson(response);
    if (response.ok && body.granted === true) {
      return {
        kind: 'granted',
        ticket: typeof body.ticket === 'string' && body.ticket !== '' ? body.ticket : null,
        asked: askOf(body.asked),
      };
    }
    return { kind: 'refused', reason: reasonOf(body) };
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * The ticket. A handoff the stream says is held is asked for its ticket first (the common reload); any other starts the handoff
 * straight away, which answers with the ticket, and attaches to one the person already has open, so a ticket asked for first would
 * only be a round trip that says "no handoff". A ticket that comes back "no handoff" (the stream was behind) starts one, once.
 * Two callers for one profile at the same time (React StrictMode mounts twice) share one run, so one start and one ticket, never two.
 */
const inflight = new Map<string, Promise<Outcome>>();

function acquire(ctx: Ctx, allowStart: boolean, held: boolean): Promise<Outcome> {
  const existing = inflight.get(ctx.profile);
  if (existing != null) {
    return existing;
  }
  const run = (async (): Promise<Outcome> => {
    if (!allowStart || held) {
      const first = await requestTicket(ctx);
      if (first.kind !== 'none' || !allowStart) {
        return first;
      }
    }
    const started = await startHandoff(ctx);
    if (started.kind === 'granted') {
      if (started.ticket != null) {
        return { kind: 'ticket', ticket: started.ticket, started: true, asked: started.asked };
      }
      const second = await requestTicket(ctx);
      if (second.kind === 'none') {
        return { kind: 'refused', reason: 'no-handoff' };
      }
      return second.kind === 'ticket' ? { ...second, started: true } : second;
    }
    return started;
  })().finally(() => inflight.delete(ctx.profile));
  inflight.set(ctx.profile, run);
  return run;
}

let rfbModule: Promise<typeof RFB> | null = null;

/** noVNC is loaded when a screen is first opened, not with the app: it is its own chunk. */
function loadRfb(): Promise<typeof RFB> {
  rfbModule ??= import('@novnc/novnc').then((module) => module.default);
  rfbModule.catch(() => {
    rfbModule = null;
  });
  return rfbModule;
}

/**
 * Fetches the noVNC chunk ahead of the first take-control: the panel calls it when the button is offered, so the chunk is
 * not part of the wait. A failure is dropped; the session loads it again when it needs it and says so if it cannot.
 */
export function preloadScreenClient(): void {
  loadRfb().catch(() => undefined);
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * Whether noVNC has drawn the screen yet. Its canvas starts transparent and every update is drawn opaque, so the alpha of the
 * middle pixel says it, whatever the page looks like (a black page is opaque black). The first message after the handshake is not
 * that moment: noVNC decodes it asynchronously and draws some 80 ms later (measured on a local screen), and a picture that gave way
 * then would show an empty canvas for the length of the fade.
 */
function hasPicture(target: HTMLElement): boolean {
  const canvas = target.querySelector('canvas');
  const context = canvas?.getContext('2d');
  if (canvas == null || context == null || canvas.width === 0 || canvas.height === 0) {
    return false;
  }
  return context.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[3] > 0;
}

/** Tells the head how long the screen took, once, after the fact: it only logs it. Never part of the session, never shown. */
function reportTiming(profile: string, token: string | undefined, timing: ScreenTiming): void {
  fetch(`/api/tenant/screen/${encodeURIComponent(profile)}/timing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token ?? ''}` },
    body: JSON.stringify(timing),
    keepalive: true,
  }).catch(() => undefined);
}

export function screenSocketUrl(profile: string, ticket: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}/api/tenant/screen/${encodeURIComponent(profile)}/ws?ticket=${encodeURIComponent(ticket)}`;
}

/** Zoom: the screen at its own size, one finger pans it. Fit: scaled into the panel, nothing to pan. */
export function applyZoom(rfb: RFB, zoom: boolean): void {
  rfb.scaleViewport = !zoom;
  rfb.clipViewport = zoom;
  rfb.dragViewport = zoom;
}

/** Whether the focus is in a text field that is not the screen's own. */
function isWritingOutside(target: HTMLElement): boolean {
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    !target.contains(active) &&
    (active.isContentEditable || active.matches('input, textarea, select'))
  );
}

export function useScreenSession(inputs: ScreenSessionInputs) {
  const [state, setState] = useState<ScreenSessionState>({
    phase: 'starting',
    framed: false,
    failure: null,
    reason: null,
    attempt: 0,
  });
  /** The session dropped and is (or was) recovering: what it showed while it first waited is not what it would show again. */
  const [recovered, setRecovered] = useState(false);
  const [asked, setAsked] = useState<ScreenAsk | null>(null);
  const [doneBusy, setDoneBusy] = useState(false);
  const [doneError, setDoneError] = useState<string | null>(null);
  const targetRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const timerRef = useRef<number | null>(null);
  const genRef = useRef(0);
  const releasedRef = useRef(false);
  const latest = useRef(inputs);
  latest.current = inputs;

  const teardown = useCallback(() => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const rfb = rfbRef.current;
    const socket = socketRef.current;
    rfbRef.current = null;
    socketRef.current = null;
    try {
      rfb?.disconnect();
    } catch {
      /* already gone */
    }
    try {
      socket?.close();
    } catch {
      /* already gone */
    }
  }, []);

  const connect = useCallback(
    async (gen: number, allowStart: boolean, retry: number) => {
      const current = latest.current;
      const ctx: Ctx = {
        profile: current.profile,
        conversationId: current.conversationId,
        page: current.page,
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${current.token ?? ''}`,
        },
      };
      const stale = () => gen !== genRef.current;
      const fail = (failure: ScreenFailure, reason: string | null) =>
        setState({ phase: 'error', framed: false, failure, reason, attempt: retry });
      /** A drop or a failed attempt during recovery: the next try after its backoff, or the error once they are spent. */
      const again = () => {
        if (retry >= MAX_RETRIES) {
          fail('unreachable', null);
          return;
        }
        const next = retry + 1;
        setRecovered(true);
        setState({
          phase: 'connecting',
          framed: false,
          failure: null,
          reason: null,
          attempt: next,
        });
        timerRef.current = window.setTimeout(
          () => {
            timerRef.current = null;
            if (!stale()) {
              void connect(gen, false, next);
            }
          },
          BACKOFF_MS[next - 1],
        );
      };

      const startedAt = now();
      /** The first connection of this view: a reconnect after a drop is not a take-control and is not timed. */
      const initial = retry === 0;
      setState({
        phase: retry > 0 ? 'connecting' : 'starting',
        framed: false,
        failure: null,
        reason: null,
        attempt: retry,
      });
      // The chunk is fetched while the handoff runs, so it is there when the ticket is.
      const rfbLoad = loadRfb();
      const outcome = await acquire(ctx, allowStart, current.held === true);
      if (stale()) {
        return;
      }
      if (outcome.kind === 'none') {
        // The handoff is gone: during a recovery that is the end, not something to retry.
        setState({ phase: 'ended', framed: false, failure: null, reason: null, attempt: retry });
        return;
      }
      /* A failed attempt says nothing about what was asked: a reconnect keeps it, so it does not flicker. */
      if (outcome.kind !== 'failed') {
        setAsked(outcome.kind === 'ticket' ? (outcome.asked ?? null) : null);
      }
      if (outcome.kind === 'refused') {
        fail('refused', outcome.reason);
        return;
      }
      if (outcome.kind === 'failed') {
        if (retry > 0) {
          again();
        } else {
          fail('unreachable', null);
        }
        return;
      }

      const grantedMs = now() - startedAt;
      setState({ phase: 'connecting', framed: false, failure: null, reason: null, attempt: retry });
      let RfbClass: typeof RFB;
      try {
        RfbClass = await rfbLoad;
      } catch {
        if (!stale()) {
          fail('unreachable', null);
        }
        return;
      }
      const target = targetRef.current;
      if (stale() || target == null) {
        return;
      }

      target.replaceChildren();
      // The socket is made here, not by noVNC, so its close code (4001 ended, 4002 refused) is visible: noVNC's own
      // disconnect event carries only clean/unclean.
      const socket = new WebSocket(screenSocketUrl(ctx.profile, outcome.ticket), ['binary']);
      let closeCode = 0;
      let closeReason = '';
      let socketMs = 0;
      socket.addEventListener('open', () => {
        socketMs = now() - startedAt;
      });
      socket.addEventListener('close', (event) => {
        closeCode = event.code;
        closeReason = event.reason;
      });
      const rfb = new RfbClass(target, socket, { wsProtocols: ['binary'] });
      rfb.resizeSession = false;
      rfb.qualityLevel = current.coarse ? 5 : 6;
      rfb.compressionLevel = current.coarse ? 4 : 2;
      rfb.showDotCursor = current.coarse;
      rfb.background = 'transparent';
      applyZoom(rfb, current.zoom);
      rfbRef.current = rfb;
      socketRef.current = socket;

      let live = false;
      let framed = false;
      let connectedMs = 0;
      /** Set once this socket's outcome is decided, so the disconnect that follows a failure is not read as a drop. */
      let settled = false;
      /** The first picture of the screen is on the canvas: the view stops showing what it showed while it waited, and the time it took is reported. */
      const showFrame = () => {
        if (stale() || settled || framed) {
          return;
        }
        framed = true;
        setState((previous) => ({ ...previous, framed: true }));
        if (initial) {
          reportTiming(ctx.profile, current.token, {
            started: outcome.started,
            grantedMs: Math.round(grantedMs),
            socketMs: Math.round(socketMs),
            connectedMs: Math.round(connectedMs),
            frameMs: Math.round(now() - startedAt),
          });
        }
      };
      rfb.addEventListener('connect', () => {
        if (stale()) {
          return;
        }
        live = true;
        retry = 0;
        connectedMs = now() - startedAt;
        setState({ phase: 'live', framed: false, failure: null, reason: null, attempt: 0 });
        // Whoever is writing keeps the keys: a screen that goes live under a message being typed would send the rest of it to the page.
        if (!isWritingOutside(target)) {
          rfb.focus({ preventScroll: true });
        }
        // The first update of the screen follows the handshake within a round trip: watched for on every frame until it is drawn. A tab
        // that is not being painted never gets a frame, and a server that has nothing to send is not waited for either.
        const watchFrame = () => {
          if (stale() || settled || framed) {
            return;
          }
          if (hasPicture(target)) {
            showFrame();
          } else {
            window.requestAnimationFrame(watchFrame);
          }
        };
        watchFrame();
        window.setTimeout(showFrame, FRAME_WAIT_MS);
      });
      const refuse = () => {
        if (!stale() && !settled) {
          settled = true;
          teardown();
          fail('refused', null);
        }
      };
      rfb.addEventListener('credentialsrequired', refuse);
      rfb.addEventListener('securityfailure', refuse);
      rfb.addEventListener('disconnect', () => {
        if (stale() || settled || releasedRef.current) {
          return;
        }
        settled = true;
        teardown();
        // noVNC calls a server-side drop of a connected session "clean", so the socket's own close code decides: a normal
        // close ended the session, anything else (1006 and the like) is a drop.
        const normalClose = closeCode === CLOSE_NORMAL || closeCode === CLOSE_NO_STATUS;
        if (closeCode === CLOSE_ENDED) {
          setState({ phase: 'ended', framed: false, failure: null, reason: null, attempt: 0 });
        } else if (closeCode === CLOSE_REFUSED) {
          fail('refused', closeReason !== '' ? closeReason : null);
        } else if (live && normalClose) {
          setState({ phase: 'ended', framed: false, failure: null, reason: null, attempt: 0 });
        } else if (live || retry > 0) {
          again();
        } else {
          fail('unreachable', null);
        }
      });
    },
    [teardown],
  );

  const restart = useCallback(() => {
    genRef.current += 1;
    teardown();
    setDoneError(null);
    setRecovered(false);
    setAsked(null);
    void connect(genRef.current, true, 0);
  }, [connect, teardown]);

  const profile = inputs.profile;
  useEffect(() => {
    releasedRef.current = false;
    genRef.current += 1;
    setRecovered(false);
    setAsked(null);
    void connect(genRef.current, true, 0);
    return () => {
      // The panel closing (or another profile): the socket and timers go, the handoff is left to its deadline.
      genRef.current += 1;
      teardown();
    };
  }, [profile, connect, teardown]);

  /** "I'm done": the head asks the host to end the handoff; the screen is let go once it said closed. */
  const done = useCallback(
    async (onReleased: () => void) => {
      if (doneBusy) {
        return;
      }
      setDoneBusy(true);
      setDoneError(null);
      const current = latest.current;
      try {
        const response = await fetch(
          `/api/tenant/screen/${encodeURIComponent(current.profile)}/done`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              Authorization: `Bearer ${current.token ?? ''}`,
            },
            body: JSON.stringify({}),
          },
        );
        const body = await readJson(response);
        if (response.ok && body.closed === true) {
          releasedRef.current = true;
          setAsked(null);
          genRef.current += 1;
          teardown();
          setState({ phase: 'ended', framed: false, failure: null, reason: null, attempt: 0 });
          onReleased();
          return;
        }
        setDoneError(reasonOf(body) ?? '');
      } catch {
        setDoneError('');
      } finally {
        setDoneBusy(false);
      }
    },
    [doneBusy, teardown],
  );

  return { state, recovered, asked, targetRef, rfbRef, restart, done, doneBusy, doneError };
}
