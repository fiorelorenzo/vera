/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * Renders a message the dispatch layer wrote straight into a conversation (`POST
 * /api/tenant/inbox`) without waiting for a reload. Upstream has no channel for this: the
 * client learns about work it did not start only from `/api/agents/chat/active`, whose poll
 * turns itself off while nothing is listed, so an open tab never notices an out-of-band write
 * until it remounts. Measured 2026-09-14: a message inserted in the open conversation stayed
 * invisible for 20s, and through a simulated window focus, until a route change remounted it.
 */
import { useEffect, useRef } from 'react';
import { SSE } from 'sse.js';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';
import { useToastContext } from '@librechat/client';
import { QueryKeys, Constants } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import useLocalize from '~/hooks/useLocalize';
import useTenantAsksStream from '~/hooks/useTenantAsksStream';
import { toastLine } from '~/utils/inboxToast';
import { onSseClosed } from '~/utils/sseClosed';
import { logger } from '~/utils';
import { extendActiveJobsGrace } from '~/data-provider/SSE/queries';

type InboxEvent = {
  id: string;
  at: number;
  from: string;
  conversationId: string;
  title: string | null;
  messageId: string;
  text: string;
  /** Plain-text excerpt of `text` made by the sender; absent on a message from an older sender. */
  preview?: string;
};

/** Long enough that a dropped connection recovers, short enough to beat his attention span. */
const RETRY_MS = 3_000;

/** Survives a reload, so the reconnect after one can still ask for what it missed. */
const LAST_EVENT_KEY = 'tenant-inbox:last-event-id';

function openConversationId(): string | null {
  const match = /^\/c\/([^/?#]+)/.exec(window.location.pathname);
  const id = match?.[1];
  return id && id !== Constants.NEW_CONVO ? id : null;
}

/**
 * A system notification needs a user gesture to ask for permission, and asking on load is both
 * refused by Chrome and rude. So the ask is armed by the first message that would have used
 * it: the prompt then appears on his next click, when it has a reason.
 */
function armPermissionRequest(token: string) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'default') {
    return;
  }
  const ask = () => {
    void Notification.requestPermission().then((permission) => {
      if (permission === 'granted') {
        void subscribeToPush(token);
      }
    });
  };
  window.addEventListener('pointerdown', ask, { once: true });
  window.addEventListener('keydown', ask, { once: true });
}

/**
 * Web Push, which is the only half that survives the chat being closed. The in-page
 * notification below needs a live tab; this one is delivered by the browser's push service to
 * the service worker (`client/public/sw-tenant-push.js`), and the sender is the host's dispatch
 * layer, which holds the VAPID private key outside the container.
 *
 * Re-posted on every load on purpose: the browser decides when to rotate an endpoint, and the
 * server keys its list by endpoint, so posting the current one is both the create and the
 * repair path.
 */
export async function subscribeToPush(token: string) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return;
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    return;
  }
  try {
    const authorized = { Authorization: `Bearer ${token}` };
    const keyResponse = await fetch('/api/tenant/push/key', { headers: authorized });
    if (!keyResponse.ok) {
      /** 503 means this deployment has no VAPID key, which is a valid configuration. */
      return;
    }
    const { publicKey } = (await keyResponse.json()) as { publicKey: string };
    const registration = await navigator.serviceWorker.ready;
    const subscription =
      (await registration.pushManager.getSubscription()) ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicKey,
      }));
    const { endpoint, keys } = subscription.toJSON() as {
      endpoint: string;
      keys: { p256dh: string; auth: string };
    };
    await fetch('/api/tenant/push/subscribe', {
      method: 'POST',
      headers: { ...authorized, 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint, keys, deviceId: deviceId(), kind: deviceKind() }),
    });
  } catch (error) {
    logger.error('TenantInbox', 'push subscription failed', error);
  }
}

/**
 * Presence, the input to who gets a system notification (`push-routing.mjs` in the assistant
 * repo). A device is "active" while its tab is visible and focused and was touched in the last
 * minute. The sender notifies only devices that are not active, and holds the phone back
 * behind an active desktop, the way Slack does. This page therefore raises no system
 * notification itself any more: the push (service worker) is the one notification, so a
 * message is never announced twice, and an installed iPad/iPhone app, which has no page-level
 * `Notification` constructor, is covered by the same path as the desktop.
 */
const DEVICE_KEY = 'tenant-inbox:device-id';
const ACTIVE_WINDOW_MS = 60_000;
const HEARTBEAT_MS = 30_000;

function deviceId(): string {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    /** `randomUUID` exists only in a secure context; the tailnet address may not be one. */
    id =
      typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

/** An iPad in desktop mode presents itself as a Mac, so touch points decide it, not the UA. */
function deviceKind(): 'mobile' | 'desktop' {
  const ua = navigator.userAgent;
  const iPadAsMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || iPadAsMac ? 'mobile' : 'desktop';
}

const TOUCH_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

/** When the page was last touched: presence and the seen report both read it. Starting either counts as a touch. */
let lastTouch = Date.now();

function startPresence(token: string): () => void {
  lastTouch = Date.now();
  let lastReported: boolean | null = null;
  let lastSentAt = 0;
  const report = (event?: Event) => {
    /** A closing page is inactive whatever its last touch said. */
    const active =
      event?.type !== 'pagehide' &&
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      Date.now() - lastTouch < ACTIVE_WINDOW_MS;
    const now = Date.now();
    /** Sends on a change, and while active once per heartbeat. An inactive page is not
     * repeated: the sender ages a record out by itself. */
    if (active === lastReported && (!active || now - lastSentAt < HEARTBEAT_MS)) {
      return;
    }
    lastReported = active;
    lastSentAt = now;
    void fetch('/api/tenant/presence', {
      method: 'POST',
      keepalive: true,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: deviceId(), kind: deviceKind(), active }),
    }).catch(() => undefined);
  };
  const touch = () => {
    lastTouch = Date.now();
    report();
  };

  const stateEvents = ['focus', 'blur', 'visibilitychange', 'pagehide'] as const;
  TOUCH_EVENTS.forEach((name) => window.addEventListener(name, touch, { passive: true }));
  stateEvents.forEach((name) => window.addEventListener(name, report));
  const timer = window.setInterval(report, 15_000);
  report();

  return () => {
    TOUCH_EVENTS.forEach((name) => window.removeEventListener(name, touch));
    stateEvents.forEach((name) => window.removeEventListener(name, report));
    window.clearInterval(timer);
  };
}

/**
 * Seen: the half of "handled on one device, gone from all" that no notification click
 * reports. When the conversation in the address bar is on screen (tab visible, window focused), the
 * host is told, and whatever was pushed for that conversation is closed on every device, the phone
 * included. Reported when the page comes back into view, when the route changes to a conversation
 * and, forced, when a message lands in the open one; a repeat for the same conversation inside
 * `SEEN_REPEAT_MS` is not sent again. A short debounce folds the focus, visibility and route events
 * that arrive together into one request. The host sends nothing when nothing is pending, so a report
 * is cheap. A page nobody touched within `ACTIVE_WINDOW_MS` may have nobody in front of it (a request
 * sent, then left on screen): its report waits for the next touch.
 */
const SEEN_DEBOUNCE_MS = 1_500;
const SEEN_REPEAT_MS = 15_000;

export function startSeen(token: string): { report: (force?: boolean) => void; stop: () => void } {
  let timer: number | undefined;
  let forced = false;
  let held = false;
  let lastId: string | null = null;
  let lastAt = 0;
  lastTouch = Date.now();
  const report = (force = false) => {
    forced = forced || force;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      const id = openConversationId();
      const onScreen = !!id && document.visibilityState === 'visible' && document.hasFocus();
      const now = Date.now();
      held = onScreen && now - lastTouch >= ACTIVE_WINDOW_MS;
      if (held) {
        return;
      }
      const wasForced = forced;
      forced = false;
      if (!onScreen) {
        return;
      }
      if (!wasForced && id === lastId && now - lastAt < SEEN_REPEAT_MS) {
        return;
      }
      lastId = id;
      lastAt = now;
      void fetch('/api/tenant/notifications/seen', {
        method: 'POST',
        keepalive: true,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: id }),
      }).catch(() => undefined);
    }, SEEN_DEBOUNCE_MS);
  };
  const onState = () => report();
  const onTouch = () => {
    lastTouch = Date.now();
    if (held) {
      held = false;
      report();
    }
  };
  const stateEvents = ['focus', 'visibilitychange'] as const;
  stateEvents.forEach((name) => window.addEventListener(name, onState));
  TOUCH_EVENTS.forEach((name) => window.addEventListener(name, onTouch, { passive: true }));
  report();

  return {
    report,
    stop: () => {
      window.clearTimeout(timer);
      stateEvents.forEach((name) => window.removeEventListener(name, onState));
      TOUCH_EVENTS.forEach((name) => window.removeEventListener(name, onTouch));
    },
  };
}

export default function useTenantInbox(isAuthenticated: boolean) {
  const { token } = useAuthContext();
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();
  const localize = useLocalize();
  const lastEventIdRef = useRef<string | null>(sessionStorage.getItem(LAST_EVENT_KEY));
  const reportSeenRef = useRef<((force?: boolean) => void) | null>(null);
  const { pathname } = useLocation();
  useTenantAsksStream(isAuthenticated);

  useEffect(() => {
    if (!isAuthenticated || !token) {
      return;
    }

    /** Registers (or repairs) the push subscription that covers a closed chat. Silent when
     * the permission has never been granted: `armPermissionRequest` asks on his next click,
     * and subscribes from there. */
    void subscribeToPush(token);
    const stopPresence = startPresence(token);
    const seen = startSeen(token);
    reportSeenRef.current = seen.report;

    let sse: SSE | null = null;
    let retry: number | undefined;
    let closed = false;

    const handle = (event: InboxEvent) => {
      lastEventIdRef.current = event.id;
      sessionStorage.setItem(LAST_EVENT_KEY, event.id);
      const open = openConversationId();
      const isOpenConversation = open === event.conversationId;

      /** First, before any cache work: a throw in a cache update must not be able to eat the
       * permission prompt. The system notification itself is the push's job (see above). */
      if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
        armPermissionRequest(token);
      }

      if (isOpenConversation) {
        /** On screen and a message just landed in it: the push that went out for it, to a device he
         * is looking at but had not touched for a minute, is off every device. */
        seen.report(true);
        /** Append to the branch the thread is already rendering. The server wrote it as a
         * child of the current leaf, so the parent is whatever the cache last held. */
        const key = [QueryKeys.messages, event.conversationId];
        const current = queryClient.getQueryData<TMessage[]>(key);
        if (current && !current.some((m) => m.messageId === event.messageId)) {
          const leaf = current[current.length - 1];
          const message = {
            messageId: event.messageId,
            conversationId: event.conversationId,
            parentMessageId: leaf?.messageId ?? null,
            isCreatedByUser: false,
            sender: event.from,
            content: [{ type: 'text', text: event.text }],
            text: '',
            error: false,
            unfinished: false,
            createdAt: new Date(event.at).toISOString(),
            updatedAt: new Date(event.at).toISOString(),
          } as unknown as TMessage;
          queryClient.setQueryData<TMessage[]>(key, [...current, message]);
        } else if (!current) {
          void queryClient.invalidateQueries({ queryKey: key });
        }
      } else {
        /** Not on screen: drop the stale copy so opening the thread reads the write. */
        void queryClient.invalidateQueries({
          queryKey: [QueryKeys.messages, event.conversationId],
        });
        showToast({ message: toastLine(event, localize), duration: 8000 });
      }

      /** The sidebar orders by recency and shows the last message, so it is stale either way. */
      void queryClient.invalidateQueries({ queryKey: [QueryKeys.allConversations] });
    };

    /** A chat that already holds what happened in it (a scheduled chat's answer): nothing to draw, so it is toasted, or read again
     * where it is on screen. */
    const noticed = (notice: Pick<InboxEvent, 'conversationId' | 'title' | 'preview'>) => {
      if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
        armPermissionRequest(token);
      }
      if (openConversationId() === notice.conversationId) {
        seen.report(true);
      } else {
        showToast({
          message: toastLine({ ...notice, text: '' }, localize),
          duration: 8000,
        });
      }
      void queryClient.invalidateQueries({
        queryKey: [QueryKeys.messages, notice.conversationId],
      });
      void queryClient.invalidateQueries({ queryKey: [QueryKeys.allConversations] });
    };

    const connect = () => {
      if (closed) {
        return;
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (lastEventIdRef.current) {
        headers['Last-Event-ID'] = lastEventIdRef.current;
      }
      sse = new SSE('/api/tenant/inbox/stream', { headers, method: 'GET' });

      sse.addEventListener('message', (e: MessageEvent) => {
        let data: InboxEvent | null = null;
        try {
          data = JSON.parse(e.data) as InboxEvent;
        } catch (error) {
          logger.error('TenantInbox', 'unparseable event', error);
          return;
        }
        /** Deliberately outside the try: a defect in rendering is a defect, and swallowing it
         * here is how a silent failure survived a whole afternoon of probes. */
        if (data?.messageId) {
          handle(data);
        }
      });

      sse.addEventListener('notice', (e: MessageEvent) => {
        let data: InboxEvent | null = null;
        try {
          data = JSON.parse(e.data) as InboxEvent;
        } catch (error) {
          logger.error('TenantInbox', 'unparseable notice', error);
          return;
        }
        if (data?.conversationId) {
          noticed(data);
        }
      });

      /** A conversation answers by itself because a browser came back: the active-job list is polled again, so
       * the open conversation attaches to the run the server is admitting, and the thread is read fresh. */
      sse.addEventListener('resume', (e: MessageEvent) => {
        let payload: unknown = null;
        try {
          payload = JSON.parse(e.data);
        } catch (error) {
          logger.error('TenantInbox', 'unparseable resume event', error);
          return;
        }
        const conversationId =
          payload != null && typeof payload === 'object' && 'conversationId' in payload
            ? payload.conversationId
            : null;
        extendActiveJobsGrace();
        void queryClient.invalidateQueries({ queryKey: [QueryKeys.activeJobs] });
        if (typeof conversationId === 'string' && conversationId !== '') {
          void queryClient.invalidateQueries({ queryKey: [QueryKeys.messages, conversationId] });
        }
      });

      /** A reply ended somewhere: in the chat on screen it is seen, so its notification goes down or is never sent. */
      sse.addEventListener('reply', (e: MessageEvent) => {
        let payload: unknown = null;
        try {
          payload = JSON.parse(e.data);
        } catch (error) {
          logger.error('TenantInbox', 'unparseable reply event', error);
          return;
        }
        if (
          payload != null &&
          typeof payload === 'object' &&
          'conversationId' in payload &&
          payload.conversationId === openConversationId()
        ) {
          seen.report(true);
        }
      });

      /** A message published while this client was reconnecting is in the database and not in
       * this tab. The replay by Last-Event-ID covers the ids we still remember; this covers
       * the rest, including the first connection after a reload. */
      sse.addEventListener('open', () => {
        const conversationId = openConversationId();
        if (conversationId) {
          void queryClient.invalidateQueries({ queryKey: [QueryKeys.messages, conversationId] });
        }
        void queryClient.invalidateQueries({ queryKey: [QueryKeys.allConversations] });
      });

      /** Once per stream: an `error` or an `abort` is followed by the close that `onSseClosed` reports too. A stream the head
       * ended on purpose (an update's drain) reports only that close; the replay by Last-Event-ID covers what was missed. */
      const current = sse;
      const reconnect = () => {
        if (closed || sse !== current) {
          return;
        }
        sse = null;
        current.close();
        retry = window.setTimeout(connect, RETRY_MS);
      };
      sse.addEventListener('error', reconnect);
      sse.addEventListener('abort', reconnect);
      onSseClosed(sse, reconnect);
      sse.stream();
    };

    connect();

    return () => {
      closed = true;
      window.clearTimeout(retry);
      sse?.close();
      stopPresence();
      seen.stop();
      reportSeenRef.current = null;
    };
  }, [isAuthenticated, token, queryClient, showToast, localize]);

  /** Opening another conversation, or coming back to this one, is a look at it. */
  useEffect(() => {
    reportSeenRef.current?.();
  }, [pathname]);
}
