/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * One take-control screen session, as `ScreenView` lives it: get a single-use ticket from the head (starting the handoff first
 * when none is open), open the noVNC `RFB` on the head's same-origin WebSocket, follow it through live / ended / error, and
 * reconnect after an unclean drop with a FRESH ticket each time (never an old one). Closing the panel (unmount) closes the
 * socket and the timers and never ends the handoff: only `done()` does, through the head.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type RFB from '@novnc/novnc';

export type ScreenPhase = 'starting' | 'connecting' | 'live' | 'ended' | 'error';

/** Why a session is in `error`: the host's own words when it gave any (`reason`), else which kind of failure. */
export type ScreenFailure = 'refused' | 'unreachable';

export interface ScreenSessionState {
  phase: ScreenPhase;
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

export interface ScreenSessionInputs {
  profile: string;
  token: string | undefined;
  conversationId: string | undefined;
  /** The web page the window opens on when this view starts the handoff (the profile wizard's site); none leaves the browser as it is. */
  page?: string;
  /** Read at connect time and again by the view when the person toggles zoom. */
  zoom: boolean;
  coarse: boolean;
}

type Outcome =
  | { kind: 'ticket'; ticket: string }
  | { kind: 'none' }
  | { kind: 'refused'; reason: string | null }
  | { kind: 'failed' };

interface Ctx {
  profile: string;
  headers: Record<string, string>;
  conversationId: string | undefined;
  page?: string;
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
      return { kind: 'ticket', ticket: body.ticket };
    }
    if (response.status === 404 && body.code === 'no-handoff') {
      return { kind: 'none' };
    }
    return { kind: 'refused', reason: reasonOf(body) };
  } catch {
    return { kind: 'failed' };
  }
}

/** Starts the person's handoff on this profile. `null` when granted, else what to show. */
async function startHandoff(ctx: Ctx): Promise<Outcome | null> {
  try {
    const response = await post('/api/tenant/browser/handoff', ctx, {
      profile: ctx.profile,
      ...(ctx.conversationId != null && CONVERSATION_ID.test(ctx.conversationId)
        ? { conversationId: ctx.conversationId }
        : {}),
      ...(ctx.page != null ? { page: ctx.page } : {}),
    });
    const body = await readJson(response);
    if (response.ok && body.granted === true) {
      return null;
    }
    return { kind: 'refused', reason: reasonOf(body) };
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * Ticket, and when no handoff is open yet (and the caller may) the handoff, then a ticket again, once. Two callers for one
 * profile at the same time (React StrictMode mounts twice) share one run, so one start and one ticket, never two.
 */
const inflight = new Map<string, Promise<Outcome>>();

function acquire(ctx: Ctx, allowStart: boolean): Promise<Outcome> {
  const existing = inflight.get(ctx.profile);
  if (existing != null) {
    return existing;
  }
  const run = (async (): Promise<Outcome> => {
    const first = await requestTicket(ctx);
    if (first.kind !== 'none' || !allowStart) {
      return first;
    }
    const started = await startHandoff(ctx);
    if (started != null) {
      return started;
    }
    const second = await requestTicket(ctx);
    return second.kind === 'none' ? { kind: 'refused', reason: 'no-handoff' } : second;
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

export function useScreenSession(inputs: ScreenSessionInputs) {
  const [state, setState] = useState<ScreenSessionState>({
    phase: 'starting',
    failure: null,
    reason: null,
    attempt: 0,
  });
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
        setState({ phase: 'error', failure, reason, attempt: retry });
      /** A drop or a failed attempt during recovery: the next try after its backoff, or the error once they are spent. */
      const again = () => {
        if (retry >= MAX_RETRIES) {
          fail('unreachable', null);
          return;
        }
        const next = retry + 1;
        setState({ phase: 'connecting', failure: null, reason: null, attempt: next });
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

      setState({
        phase: retry > 0 ? 'connecting' : 'starting',
        failure: null,
        reason: null,
        attempt: retry,
      });
      const outcome = await acquire(ctx, allowStart);
      if (stale()) {
        return;
      }
      if (outcome.kind === 'none') {
        // The handoff is gone: during a recovery that is the end, not something to retry.
        setState({ phase: 'ended', failure: null, reason: null, attempt: retry });
        return;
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

      setState({ phase: 'connecting', failure: null, reason: null, attempt: retry });
      let RfbClass: typeof RFB;
      try {
        RfbClass = await loadRfb();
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
      /** Set once this socket's outcome is decided, so the disconnect that follows a failure is not read as a drop. */
      let settled = false;
      rfb.addEventListener('connect', () => {
        if (stale()) {
          return;
        }
        live = true;
        retry = 0;
        setState({ phase: 'live', failure: null, reason: null, attempt: 0 });
        rfb.focus({ preventScroll: true });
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
          setState({ phase: 'ended', failure: null, reason: null, attempt: 0 });
        } else if (closeCode === CLOSE_REFUSED) {
          fail('refused', closeReason !== '' ? closeReason : null);
        } else if (live && normalClose) {
          setState({ phase: 'ended', failure: null, reason: null, attempt: 0 });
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
    void connect(genRef.current, true, 0);
  }, [connect, teardown]);

  const profile = inputs.profile;
  useEffect(() => {
    releasedRef.current = false;
    genRef.current += 1;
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
          genRef.current += 1;
          teardown();
          setState({ phase: 'ended', failure: null, reason: null, attempt: 0 });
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

  return { state, targetRef, rfbRef, restart, done, doneBusy, doneError };
}
