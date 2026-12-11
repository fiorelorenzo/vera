/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The live browser panel's data: whether this deployment has the panel at all (`browserPanelEnabled` in
 * `/api/config`), the one authenticated stream of what every Chrome profile has open, and the pictures of the tabs
 * the panel shows. The stream is the same kind of connection the run log opens (`sse.js`, the session's bearer: an
 * `EventSource` cannot send a header), shared by the header button and the panel through `BrowserLiveProvider`. A second, lighter
 * stream (the activity feed) stays open whenever the head does.
 */
import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useCallback,
} from 'react';
import { defaultContext } from '@tanstack/react-query';
import { SSE } from 'sse.js';
import type { SSEvent } from 'sse.js';
import { QueryKeys, apiBaseUrl, request } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
// Not `useAuthContext`: it throws outside an AuthProvider, and a unit test that mounts one message has none.
import { AuthContext } from '~/hooks/AuthContext';
import { parseActivityFeed, parseLiveState } from '~/components/Chat/BrowserPanel/liveModel';
import type { ActivityFeedState } from '~/components/Chat/BrowserPanel/liveModel';
import type { LiveState, LiveTab } from '~/components/Chat/BrowserPanel/liveModel';
import { onSseClosed } from '~/utils/sseClosed';
import { logger } from '~/utils';

/** `startupConfigKey(true)` spelled out, as `useDispatchEnabled` does, so this file does not import the barrel. */
const STARTUP_CONFIG_KEY = [QueryKeys.startupConfig, true, 'default'] as const;

/**
 * Whether this deployment has a live browser service behind it. Read from the startup config's cache without fetching it
 * (the chat only mounts once that is loaded) and without requiring a query client: a unit test that mounts the chat's
 * frame alone has none, and reads as "off".
 */
export function useBrowserPanelEnabled(): boolean {
  const queryClient = useContext(defaultContext);
  const subscribe = useCallback(
    (notify: () => void) =>
      queryClient?.getQueryCache().subscribe((event) => {
        if (event?.query?.queryKey?.[0] === QueryKeys.startupConfig) {
          notify();
        }
      }) ?? (() => undefined),
    [queryClient],
  );
  return useSyncExternalStore(
    subscribe,
    () =>
      queryClient?.getQueryData<TStartupConfig>([...STARTUP_CONFIG_KEY])?.browserPanelEnabled ===
      true,
  );
}

/** `idle`: no stream is open, because the panel is closed or the page is hidden. */
export type BrowserLiveStatus = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'unavailable';

/** What one of the head's browser streams holds: the latest event, when it arrived here and where the connection stands. */
export interface LiveStream<T> {
  state: T | null;
  /** When the latest state arrived here (the page's clock). */
  receivedAt: number;
  status: BrowserLiveStatus;
}

export type BrowserLiveStream = LiveStream<LiveState>;

const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 15_000;

/**
 * One authenticated server-sent stream of the head's browser routes (`/api/tenant/browser/<path>`), one `event` kind, each
 * payload read by `parse`. One connection while `enabled`; a change of `path` opens a new one (the service decides at
 * connect time). A connection that drops is reopened with a doubling pause, and the last state stays on screen meanwhile.
 * A 400, 401 or 404 is the route saying it will never answer (the switch went off): no retry.
 *
 * `paused` (a hidden page) closes the connection and keeps everything the stream held, status included: what the person sees
 * is not the page's visibility's business. On return the connection reopens behind the last state, which stays up until the first
 * event replaces it (`connecting` is only reported while there is nothing to show). Only `enabled` false drops the state.
 */
function useLiveSse<T>(
  path: string,
  event: string,
  parse: (raw: unknown) => T | null,
  enabled: boolean,
  paused: boolean,
): LiveStream<T> {
  const token = useContext(AuthContext)?.token;
  const [stream, setStream] = useState<LiveStream<T>>({
    state: null,
    receivedAt: 0,
    status: 'idle',
  });

  useEffect(() => {
    if (!enabled || !token) {
      // Nothing is read while nobody is looking, and what was read is not kept to show stale later.
      setStream((previous) =>
        previous.status === 'idle' && previous.state == null
          ? previous
          : { state: null, receivedAt: 0, status: 'idle' },
      );
      return undefined;
    }
    if (paused) {
      return undefined;
    }
    let sse: SSE | null = null;
    let retry: number | undefined;
    let closed = false;
    let attempt = 0;
    setStream((previous) =>
      previous.state == null ? { ...previous, status: 'connecting' } : previous,
    );

    const connect = () => {
      if (closed) {
        return;
      }
      sse = new SSE(`${apiBaseUrl()}/api/tenant/browser/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        method: 'GET',
      });
      sse.addEventListener(event, (message: MessageEvent) => {
        let state: T | null = null;
        try {
          state = parse(JSON.parse(message.data));
        } catch (error) {
          logger.error('BrowserLive', `unparseable ${event} event`, error);
        }
        if (state == null) {
          return;
        }
        attempt = 0;
        setStream({ state, receivedAt: Date.now(), status: 'live' });
      });
      // Once per stream: an `error` or an `abort` is followed by the close `onSseClosed` reports too, and a stream the head
      // ended on purpose (an update's drain, LOR-963) reports only that close.
      const current = sse;
      const reconnect = (failure?: SSEvent) => {
        if (closed || sse !== current) {
          return;
        }
        const code = failure?.responseCode;
        sse = null;
        current.close();
        if (code === 404 || code === 400 || code === 401) {
          closed = true;
          setStream((previous) => ({ ...previous, status: 'unavailable' }));
          return;
        }
        setStream((previous) => ({ ...previous, status: 'reconnecting' }));
        retry = window.setTimeout(connect, Math.min(RETRY_FIRST_MS * 2 ** attempt, RETRY_MAX_MS));
        attempt += 1;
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
    };
    // `parse` is a module function of the caller: the stream is not reopened for its identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, paused, token, path, event]);

  return stream;
}

/**
 * `GET /api/tenant/browser/stream?pictures=0|1`: the panel's stream. Connected only while the panel is on screen (`enabled`) and
 * the page is visible (`paused` false): a closed panel or a hidden page keeps nothing connected, so the host takes no picture for
 * nobody. A closed panel forgets what it held; a hidden page does not (LOR-1157). `pictures` is asked for with it, and flipping it
 * opens a new connection.
 */
export function useBrowserLiveStream(
  enabled: boolean,
  pictures: boolean,
  paused = false,
): BrowserLiveStream {
  return useLiveSse(
    `stream?pictures=${pictures ? 1 : 0}`,
    'state',
    parseLiveState,
    enabled,
    paused,
  );
}

/**
 * `GET /api/tenant/browser/activity` (LOR-983): the light feed the head keeps open for as long as it is open, panel or no panel:
 * per profile whether it runs, who holds it and when its tabs last moved, with no picture, title or address. It is what tells
 * the head, with the panel closed, that a browser is in use.
 */
export function useBrowserActivityStream(
  enabled: boolean,
  paused = false,
): LiveStream<ActivityFeedState> {
  return useLiveSse('activity', 'activity', parseActivityFeed, enabled, paused);
}

/** How long a replaced picture's object URL stays valid: longer than the panel's cross-fade. */
const REPLACED_URL_GRACE_MS = 1000;

/** The only type the route answers a picture with. */
const PICTURE_TYPE = 'image/jpeg';

/**
 * A picture that could not be fetched is asked for again after these pauses, then left. A page that did not change keeps
 * its `rev`, so without a retry one failed first request (the session still settling after a reload, the host between two
 * captures) left that tab grey for as long as the page stayed still.
 */
const PICTURE_RETRY_MS = [500, 1500, 4000, 10_000] as const;

async function fetchPicture(profile: string, tab: string): Promise<Blob | null> {
  try {
    const response = await request.getResponse<ArrayBuffer>(
      `${apiBaseUrl()}/api/tenant/browser/picture/${encodeURIComponent(profile)}/${encodeURIComponent(tab)}`,
      { responseType: 'arraybuffer' },
    );
    const type = String(response.headers?.['content-type'] ?? '')
      .split(';')[0]
      .trim();
    return response.status === 200 && type === PICTURE_TYPE
      ? new Blob([response.data], { type })
      : null;
  } catch {
    return null;
  }
}

/**
 * The pictures of one profile's tabs, as object URLs by tab id. A picture is fetched with the session (an `<img src>`
 * cannot carry it) and only again when its `rev` changed (a page that did not change keeps its image); the URL of a
 * picture that was replaced is revoked a moment later, so a cross-fade is never left without its outgoing frame, and that
 * of a tab that lost its picture, or of a panel that is gone (`active` false), at once. A tab with no picture, or one whose picture the service withheld,
 * has no entry, and a fetch that fails keeps what was on screen.
 */
export function useBrowserPictures(
  profile: string | null,
  tabs: readonly LiveTab[],
  active: boolean,
): ReadonlyMap<string, string> {
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  /** What is on screen: the object URL and the picture (`rev`) it shows, by tab id. */
  const held = useRef(new Map<string, { url: string; rev: number }>());
  /** The capture each tab is being fetched for, so a state that repeats it does not fetch twice. */
  const pending = useRef(new Map<string, number>());
  const generation = useRef(0);
  /** Failed fetches so far, by tab and `rev`; and a counter whose change reruns the fetch effect for a retry. */
  const failures = useRef(new Map<string, number>());
  const [retryTick, setRetryTick] = useState(0);

  const publish = () => setUrls(new Map([...held.current].map(([id, entry]) => [id, entry.url])));
  const forget = (id: string, delayMs = 0) => {
    const entry = held.current.get(id);
    if (entry != null) {
      if (delayMs > 0) {
        window.setTimeout(() => URL.revokeObjectURL(entry.url), delayMs);
      } else {
        URL.revokeObjectURL(entry.url);
      }
      held.current.delete(id);
    }
  };

  const wanted = useMemo(
    () =>
      active && profile != null
        ? tabs.filter((tab) => tab.picture != null && tab.withheld == null)
        : [],
    [active, profile, tabs],
  );
  const signature = `${profile ?? ''}|${wanted.map((tab) => `${tab.id}:${tab.picture?.rev}`).join(',')}`;

  useEffect(() => {
    const ids = new Set(wanted.map((tab) => tab.id));
    let changed = false;
    for (const id of [...held.current.keys()]) {
      if (!ids.has(id)) {
        forget(id);
        changed = true;
      }
    }
    const mine = generation.current;
    for (const tab of wanted) {
      const rev = tab.picture?.rev ?? 0;
      if (held.current.get(tab.id)?.rev === rev || pending.current.get(tab.id) === rev) {
        continue;
      }
      pending.current.set(tab.id, rev);
      void fetchPicture(profile as string, tab.id).then((blob) => {
        // A newer capture was asked for meanwhile: this one is not what the tab shows any more.
        const current = pending.current.get(tab.id) === rev;
        if (current) {
          pending.current.delete(tab.id);
        }
        if (mine !== generation.current || !current) {
          return;
        }
        if (blob == null) {
          const key = `${tab.id}:${rev}`;
          const tried = failures.current.get(key) ?? 0;
          if (tried < PICTURE_RETRY_MS.length) {
            failures.current.set(key, tried + 1);
            window.setTimeout(() => {
              if (mine === generation.current) {
                setRetryTick((tick) => tick + 1);
              }
            }, PICTURE_RETRY_MS[tried]);
          }
          return;
        }
        failures.current.delete(`${tab.id}:${rev}`);
        forget(tab.id, REPLACED_URL_GRACE_MS);
        held.current.set(tab.id, { url: URL.createObjectURL(blob), rev });
        publish();
      });
    }
    if (changed) {
      publish();
    }
    // `wanted` is read through its signature: every state event builds new tab objects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, retryTick]);

  // A different profile, or the panel going away, ends what is in flight and frees what is held.
  useEffect(
    () => () => {
      generation.current += 1;
      pending.current.clear();
      failures.current.clear();
      for (const id of [...held.current.keys()]) {
        forget(id);
      }
      setUrls(new Map());
    },

    [profile, active],
  );

  return urls;
}
