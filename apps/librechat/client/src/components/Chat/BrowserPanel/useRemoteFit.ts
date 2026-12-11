/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * Full screen draws the remote page at the viewport's size, not scaled up: while it is on and the screen is live, the host
 * is asked (through the head, over the person's own handoff) to give the profile's desktop the size of the screen's box and
 * to fill it with the Chrome window, and to put both back the moment full screen ends. A host that cannot (an older one, a
 * profile with no display it controls) answers "not fitted" and the screen stays fitted into its box as before.
 * The host also puts it back by itself when the handoff ends or no screen is attached any more, so a closed tab or a lost
 * connection never leaves a profile at a phone's size; this hook is the prompt way back, not the only one.
 */
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

/** Chrome will not draw a window much narrower than this: a narrower box is asked for at this width, same shape. */
export const MIN_REMOTE_WIDTH = 800;
/** The host refuses anything past this. */
export const MAX_REMOTE_SIDE = 4096;
const DEBOUNCE_MS = 250;

/** The size to ask for a box of `width` x `height`: the box's own shape, at least `MIN_REMOTE_WIDTH` wide, at most `MAX_REMOTE_SIDE` a side. */
export function remoteSizeFor(
  width: number,
  height: number,
): { width: number; height: number } | null {
  if (!(width > 0) || !(height > 0)) {
    return null;
  }
  const up = Math.max(1, MIN_REMOTE_WIDTH / width);
  const down = Math.min(1, MAX_REMOTE_SIDE / Math.max(width * up, height * up));
  const scale = up * down;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

export type RemoteFit = 'idle' | 'fitted' | 'scaled';

export function useRemoteFit({
  profile,
  token,
  active,
  live,
  targetRef,
}: {
  profile: string;
  token: string | undefined;
  /** Full screen is on (and the screen is not over). */
  active: boolean;
  /** The stream is up: a reconnect after a drop asks again, since the host puts the window back when no screen is attached. */
  live: boolean;
  targetRef: RefObject<HTMLElement>;
}): RemoteFit {
  const [state, setState] = useState<RemoteFit>('idle');
  const latest = useRef({ profile, token });
  latest.current = { profile, token };
  /** Requests go to the host one after another, so an "unfit" is never overtaken by a "fit" sent before it. */
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const fitted = useRef(false);
  const asking = useRef<(() => void) | null>(null);

  useEffect(() => {
    const target = targetRef.current;
    if (!active || target == null) {
      return undefined;
    }
    const call = (path: string, body: Record<string, unknown>, keepalive = false) => {
      const { profile: name, token: bearer } = latest.current;
      const run = async (): Promise<Record<string, unknown>> => {
        try {
          const response = await fetch(`/api/tenant/screen/${encodeURIComponent(name)}/${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              Authorization: `Bearer ${bearer ?? ''}`,
            },
            body: JSON.stringify(body),
            keepalive,
          });
          return (await response.json()) as Record<string, unknown>;
        } catch {
          return {};
        }
      };
      const next = queue.current.then(run, run);
      queue.current = next;
      return next;
    };

    let timer: number | null = null;
    let cancelled = false;
    const send = async () => {
      const size = remoteSizeFor(target.clientWidth, target.clientHeight);
      if (size == null) {
        return;
      }
      // Counted as fitted from the moment it is asked: an "unfit" must follow a fit that is still in flight.
      fitted.current = true;
      const answer = await call('fit', size);
      if (cancelled) {
        return;
      }
      setState(answer.fitted === true ? 'fitted' : 'scaled');
    };
    const later = () => {
      if (timer != null) {
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(() => void send(), DEBOUNCE_MS);
    };
    asking.current = () => void send();
    void send();
    const observer = new ResizeObserver(later);
    observer.observe(target);

    return () => {
      cancelled = true;
      asking.current = null;
      observer.disconnect();
      if (timer != null) {
        window.clearTimeout(timer);
      }
      // Full screen ended (or the screen went): both go back at once. `keepalive` lets the request leave with a closing tab.
      if (fitted.current) {
        fitted.current = false;
        void call('unfit', {}, true);
      }
      setState('idle');
    };
  }, [active, targetRef]);

  useEffect(() => {
    if (live) {
      asking.current?.();
    }
  }, [live]);

  return state;
}
