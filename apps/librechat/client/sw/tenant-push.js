// TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
//
// Imported into the generated service worker (`workbox.importScripts` in vite.config.ts) so a
// message from the dispatch layer reaches Lorenzo with the chat closed or in the background.
// This is the only system notification the chat raises: the page (useTenantInbox) reports
// whether the device is being looked at, and the sender skips a device that is, so a push that
// arrives here is one that should be shown. Every push that is not a close MUST end in
// showNotification: iOS counts a push that shows nothing as a silent push and revokes the
// subscription after a few, which is how a phone stops receiving notifications for good while the
// desktop keeps working.
//
// Closing (LOR-600). Every notification is shown under a `tag` the sender chose (`chat-<conversation>`,
// `run-<run>`, `gate-<gate>`, `browser-ask-<tool use>`), so a newer push replaces an older one on the
// device and a `{ type: 'close', tags, conversationId, at }` push can take it down: handled on one
// device (clicked, its conversation opened, its question answered), gone from all of them. A close
// shows nothing on Chromium: see `closeFromPush` for what that costs and why it is the least bad.

const DEFAULT_TITLE = 'Assistente';
/** A gate's question is only ever closed by its answer, never by a click
 * elsewhere or by opening its conversation. */
const GATE_PREFIX = 'gate-';
/** The head's route for "this notification was handled here". No token in a worker, so the
 * subscription's own endpoint (a secret only the browser and the push service know, and the one
 * the server already stores) is the credential. */
const HANDLED_URL = '/api/tenant/notifications/handled';
const PLACEHOLDER_TAG = 'tenant-close';

/** WebKit (Safari, and every iOS browser, which is Safari underneath) revokes a subscription whose
 * pushes show nothing; Chromium and Firefox have no such rule, only the softer one `closeFromPush`
 * describes. */
function isWebKit() {
  const ua = (self.navigator && self.navigator.userAgent) || '';
  return /AppleWebKit/.test(ua) && !/Chrome\/|Chromium\/|Edg\/|Firefox\//.test(ua);
}

/**
 * Closes what a close push names: every notification under one of its `tags`, plus, for its
 * `conversationId`, whatever else that conversation's notifications hold (a run's note, a browser
 * question) except a gate's decision link. A notification newer than the push's `at` is left alone,
 * so a close that arrives late never takes down the message that came after it.
 *
 * Shows nothing. On Chromium a push that leaves no visible notification and no visible tab of the
 * site is answered with the browser's own "this site has been updated in the background"
 * notification, unless the site has silent-push budget left (it earns some from engagement: about
 * six silent pushes a day for a fully engaged one). A close that takes down the last notification
 * therefore can leave that generic notice on a phone whose chat is not open: it replaces nothing of
 * ours, goes away with the next real notification, and is the price of a close that is otherwise
 * invisible. The alternative, a placeholder that is shown and closed again, is not counted by
 * Chromium either (it checks what is visible when the push has been handled), so it would only add
 * a flash. The sender spares the device that reported a click, which has nothing left to close.
 */
async function closeFromPush(payload) {
  const tags = Array.isArray(payload.tags)
    ? payload.tags.filter((tag) => typeof tag === 'string')
    : [];
  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : null;
  const at = Number.isFinite(payload.at) ? payload.at : null;
  const closable = (n) => at === null || !Number.isFinite(n.timestamp) || n.timestamp <= at;

  const found = [];
  for (const tag of tags) {
    found.push(...(await self.registration.getNotifications({ tag })));
  }
  if (conversationId) {
    const all = await self.registration.getNotifications();
    found.push(
      ...all.filter(
        (n) =>
          n.data &&
          n.data.conversationId === conversationId &&
          !String(n.tag || '').startsWith(GATE_PREFIX),
      ),
    );
  }
  let closed = 0;
  for (const notification of found) {
    if (closable(notification)) {
      notification.close();
      closed += 1;
    }
  }

  if (isWebKit()) {
    /** Satisfies WebKit's "every push shows something" with a notification that is gone again at
     * once. Not verified on a device (no iOS device in the loop on 2026-10-15). */
    await self.registration.showNotification(DEFAULT_TITLE, {
      tag: PLACEHOLDER_TAG,
      silent: true,
      renotify: false,
    });
    for (const placeholder of await self.registration.getNotifications({ tag: PLACEHOLDER_TAG })) {
      placeholder.close();
    }
  }
  return closed;
}

/** Tells the head this notification was handled on this device, so every other device closes it
 * (and, when it names a conversation, whatever else that conversation holds: the click opens it).
 * Never rejects: a click must open its window whether or not the report got through. A gate is
 * skipped: its decision link stays on the other devices until the question is answered. */
async function reportHandled(tag, conversationId) {
  if (!tag || tag === 'tenant-inbox' || tag.startsWith(GATE_PREFIX)) {
    return;
  }
  try {
    const subscription = await self.registration.pushManager.getSubscription();
    if (!subscription) {
      return;
    }
    await fetch(HANDLED_URL, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: subscription.endpoint,
        tag,
        conversationId: conversationId || undefined,
      }),
    });
  } catch {
    /** Offline, or the head is restarting: the other devices keep the notification, which is
     * where they were before this existed. */
  }
}

/** A path of this app: one leading slash, no second one (a protocol-relative address), no backslash, no whitespace
 * or control character. The same rule as `packages/core/push-path.mjs`. */
function isAppPath(value) {
  return (
    typeof value === 'string' &&
    value.length <= 512 &&
    // eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
    /^\/(?!\/)[^\s\\\u0000-\u001f\u007f]*$/.test(value)
  );
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }

  if (payload.type === 'close') {
    event.waitUntil(closeFromPush(payload));
    return;
  }

  const title = payload.from || DEFAULT_TITLE;
  const body = payload.text || 'New message';
  const conversationId = payload.conversationId || null;
  /** A place in this app the tap opens (`/c/<id>?task=<run>`, `/c/new?browser=<profile>&ask=<gate>`,
   * `/artifacts/<slug>`): a path on this origin, never a scheme, a second slash or an address of another
   * origin, so a push cannot send the tap anywhere else (`packages/core/push-path.mjs` is the sender's side). */
  const path = typeof payload.path === 'string' && isAppPath(payload.path) ? payload.path : null;
  const tag = payload.tag || (conversationId ? `chat-${conversationId}` : 'tenant-inbox');

  event.waitUntil(
    self.registration.showNotification(title, {
      /** `text` is the plain-text preview made by the sender, never markdown. */
      body: body.length > 220 ? `${body.slice(0, 217)}...` : body,
      /** The sender always names it; the fallback is the name the host would have given a chat. */
      tag,
      renotify: true,
      /** The sender's clock, so a close that is decided after this and delivered before it can tell. */
      ...(Number.isFinite(payload.at) ? { timestamp: payload.at } : {}),
      /** A question is not a chat line: it stays on screen until it is tapped or dismissed. */
      requireInteraction: tag.startsWith(GATE_PREFIX),
      data: { conversationId, ...(path ? { path } : {}) },
      icon: '/assets/icon-192x192.png',
      /** Android replaces every opaque pixel here with white and ignores colour
       * entirely, so this has to be a transparent silhouette (`avatar.mjs`'s
       * `renderBadgeSvg`), never the full-colour tile `icon` above uses - that one
       * rendered as a solid grey blob in the status bar (reported 2026-09-22). */
      badge: '/assets/badge-96x96.png',
    }),
  );
});

/**
 * Opening a tap's target in a window of the app that is already open (LOR-749). One step is never trusted to be the only
 * one: Chromium rejects `WindowClient.navigate()` for a window this worker does not control, rejects `focus()` when the
 * window is not allowed one, and an Android installed app that is brought to the front by the tap and then left on the
 * page it was on is exactly "the app came up on an empty new chat". So, in this order, each with its own failure handled:
 *   1. the page is asked to open the path itself (`LC_OPEN_PATH`; `useNotificationOpen` in the app) and says so back
 *      (`LC_OPEN_PATH_ACK`): on the chat it is already on, the router hands the query to the panel slot with no reload;
 *   2. a page that did not answer (an older build, a page that is gone or frozen) is navigated by this worker;
 *   3. a navigation that was refused or never finished is replaced by opening the address in a window, which on an
 *      installed Android app is the launch that loaded the same address when the app was closed.
 * Bringing the window to the front is started first and never gates the rest.
 * These names are the worker's own: `heal.js` shares this global scope when both are imported by the generated worker.
 */
const OPEN_PATH_TYPE = 'LC_OPEN_PATH';
const OPEN_ACK_TYPE = 'LC_OPEN_PATH_ACK';
const OPEN_ACK_TIMEOUT_MS = 2000;
const OPEN_NAVIGATE_TIMEOUT_MS = 3000;

/** Per window client id: the function that settles the question put to that page. */
const pendingOpenAcks = new Map();

self.addEventListener('message', (event) => {
  if (!event.data || event.data.type !== OPEN_ACK_TYPE || !event.source) {
    return;
  }
  const settle = pendingOpenAcks.get(event.source.id);
  if (settle) {
    settle(true);
  }
});

/** Whether the page took the path on itself: it answered before `OPEN_ACK_TIMEOUT_MS`. Never rejects. */
function askPageToOpen(client, path) {
  return new Promise((resolve) => {
    let timer = null;
    const settle = (taken) => {
      clearTimeout(timer);
      /** Only this question's own entry: a second tap on the same window may have replaced it. */
      if (pendingOpenAcks.get(client.id) === settle) {
        pendingOpenAcks.delete(client.id);
      }
      resolve(taken);
    };
    timer = setTimeout(() => settle(false), OPEN_ACK_TIMEOUT_MS);
    /** Registered before the message is sent: a page answers in the same turn. */
    pendingOpenAcks.set(client.id, settle);
    try {
      client.postMessage({ type: OPEN_PATH_TYPE, path, at: Date.now() });
    } catch {
      settle(false);
    }
  });
}

/** Whether this worker loaded `url` into the window. Never rejects, and never waits longer than `OPEN_NAVIGATE_TIMEOUT_MS`. */
function navigateClient(client, url) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), OPEN_NAVIGATE_TIMEOUT_MS);
    Promise.resolve()
      .then(() => client.navigate(url))
      .then(
        /** `null` is what a navigation to another origin resolves to. */
        (result) => {
          clearTimeout(timer);
          resolve(result !== null);
        },
        (error) => {
          clearTimeout(timer);
          console.warn('tenant-push: the window could not be navigated', error);
          resolve(false);
        },
      );
  });
}

/** Never rejects: a window that cannot be raised is not a reason to skip loading the target into it. */
function focusClient(client) {
  return Promise.resolve()
    .then(() => ('focus' in client ? client.focus() : null))
    .catch((error) => {
      console.warn('tenant-push: the window could not be focused', error);
    });
}

async function openWindowAt(url) {
  try {
    await self.clients.openWindow(url);
  } catch (error) {
    console.warn('tenant-push: no window could be opened', error);
  }
}

/** Brings the app to the front on `target` (a path of this app), or on the app as it is when the push named none. */
async function openTarget(target) {
  const scope = self.registration.scope;
  const url = new URL(target || '/', scope).href;
  const clientList = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });
  /** Reuse a window of this app (the installed PWA's, or a tab) rather than opening another copy:
   * only one whose address is inside this worker's scope, never some other page. */
  const mine = clientList.filter((client) => String(client.url).startsWith(scope));
  const client =
    mine.find((c) => c.focused) || mine.find((c) => c.visibilityState === 'visible') || mine[0];
  if (!client) {
    await openWindowAt(url);
    return;
  }
  const focused = focusClient(client);
  if (target) {
    const arrived = (await askPageToOpen(client, target)) || (await navigateClient(client, url));
    if (!arrived) {
      await openWindowAt(url);
    }
  }
  await focused;
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const conversationId = event.notification.data?.conversationId;
  const path = event.notification.data?.path;
  /** Where the tap lands: the path the sender named (a place in this app, never an address), else the
   * conversation's own route. Anything that does not resolve to this origin is dropped here again, so a
   * notification stored by an older worker cannot send the tap elsewhere. */
  const named = path || (conversationId ? `/c/${conversationId}` : null);
  const target = named && isAppPath(named) ? named : null;
  /** Started before the window is opened, and awaited after: opening a window has to happen
   * inside the click, and the report must not delay it. */
  const reported = reportHandled(event.notification.tag, conversationId);

  event.waitUntil(Promise.all([openTarget(target), reported]));
});
