/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The page's half of a tap on a push notification when the app is already open (LOR-749). The service worker
 * (`sw/tenant-push.js`) cannot be sure that navigating the window from outside works on every device (it is refused for a
 * window it does not control, and an installed Android app can come to the front and stay on the page it was on), so it
 * first asks the page to open the target itself and waits for the answer; only a page that does not answer is navigated
 * from the worker. The target is a path of this app (`packages/core/push-path.mjs`): the conversation, and the panel a
 * deep link asks for (`?browser=<profile>&control=1`, `?task=<run>`, `?ask=<gate>`).
 *
 * On the route the page is already on, the router carries the query to the right panel slot that is mounted there
 * (`RightPanelHost`, which reads a deep link on every change of the address): no reload, nothing the person has open is
 * lost. On any other route (another conversation, a page) the address is loaded, which is the path a link opened by hand
 * takes and starts the chat from that conversation.
 */
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

/** The worker's names for the request and the answer (`sw/tenant-push.js`). */
export const OPEN_PATH_TYPE = 'LC_OPEN_PATH';
export const OPEN_ACK_TYPE = 'LC_OPEN_PATH_ACK';

/** Longer than this a request is not the tap that just happened: a page that was frozen and wakes much later has been
 * navigated by the worker already. */
export const OPEN_MAX_AGE_MS = 10_000;

/** A path of this app: one leading slash, no second one (a protocol-relative address), no backslash, no whitespace or
 * control character, at most 512 characters. The same rule as the worker's and `packages/core/push-path.mjs`. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
const APP_PATH = /^\/(?!\/)[^\s\\\u0000-\u001f\u007f]*$/;
const MAX_PATH_CHARS = 512;

/** The path a message from the worker asks this page to open, or `null` when it is not one, is not fresh, or names
 * anything that is not a path of this app. */
export function readOpenRequest(data: unknown, now: number): string | null {
  if (data == null || typeof data !== 'object') {
    return null;
  }
  const { type, path, at } = data as { type?: unknown; path?: unknown; at?: unknown };
  if (type !== OPEN_PATH_TYPE || typeof path !== 'string') {
    return null;
  }
  if (path.length > MAX_PATH_CHARS || !APP_PATH.test(path)) {
    return null;
  }
  if (typeof at === 'number' && now - at > OPEN_MAX_AGE_MS) {
    return null;
  }
  return path;
}

/** `route`: the page is on the target's own route, so only its query changes and the router is enough. `load`: it is on
 * another one, and the target is loaded as an address. */
export function planOpen(pathname: string, path: string): 'route' | 'load' {
  const target = new URL(path, 'http://app.invalid').pathname;
  return target === pathname ? 'route' : 'load';
}

export interface OpenDeps {
  pathname: string;
  navigate: (path: string) => void;
  load: (path: string) => void;
  now: () => number;
}

/** Says to the worker that the request was taken. The source of a message from a worker is the worker. */
function answer(source: unknown) {
  if (
    source != null &&
    typeof source === 'object' &&
    'postMessage' in source &&
    typeof source.postMessage === 'function'
  ) {
    source.postMessage({ type: OPEN_ACK_TYPE });
  }
}

/** Handles one message of the worker: opens what it asks and answers it. Returns whether the message was a request. */
export function openFromMessage(
  event: { data: unknown; source?: unknown },
  { pathname, navigate, load, now }: OpenDeps,
): boolean {
  const path = readOpenRequest(event.data, now());
  if (path == null) {
    return false;
  }
  if (planOpen(pathname, path) === 'route') {
    navigate(path);
  } else {
    load(path);
  }
  /** Said after the address is taken, so a worker that hears it knows it has nothing left to do. */
  answer(event.source);
  return true;
}

/** The address of this app is loaded into the window: what a link opened by hand does. */
const loadAddress = (path: string) => window.location.assign(path);

/** `load` is the one way the page leaves for another address, a seam for the test that cannot navigate. */
export default function useNotificationOpen(load: (path: string) => void = loadAddress) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  /** The route the page is on when the message comes, not when the listener was added. */
  const here = useRef(pathname);
  here.current = pathname;

  useEffect(() => {
    const container = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker;
    if (container == null) {
      return;
    }
    const onMessage = (event: MessageEvent) => {
      openFromMessage(event, { pathname: here.current, navigate, load, now: Date.now });
    };
    container.addEventListener('message', onMessage);
    return () => container.removeEventListener('message', onMessage);
  }, [navigate, load]);
}
