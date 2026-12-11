/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The stream an open head holds for its questions (LOR-988). A gate a worker raises, or a password request, used to reach
 * the head only at the next poll of `useTenantAsks` (10 s while nothing was pending). The escalation service says, over
 * `GET /api/tenant/asks/stream`, each time the set of questions changed, with no question in the event, and the head then
 * refetches its own list (which the service scopes to the signed identity) and the runs of its conversations, whose panel
 * is where a run's own question is answered. The poll stays as the path while the stream is down (`useAsksStreamLive`),
 * and a reconnect refetches once for what it missed.
 *
 * Mounted once, from `useTenantInbox`, which holds the head's other stream.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { SSE } from 'sse.js';
import type { SSEvent } from 'sse.js';
import { useQueryClient } from '@tanstack/react-query';
import { useAuthContext } from '~/hooks/AuthContext';
import { ASKS_QUERY_KEY, useEscalationEnabled } from '~/hooks/useTenantAsks';
import { RUNS_QUERY_KEY } from '~/hooks/useTenantRunPanel';
import { onSseClosed } from '~/utils/sseClosed';

const RETRY_MS = 3_000;

let live = false;
const listeners = new Set<() => void>();
function setLive(next: boolean) {
  if (live !== next) {
    live = next;
    listeners.forEach((listener) => listener());
  }
}

/** Whether the questions stream is connected now: while it is, `useTenantAsks` does not poll. */
export function useAsksStreamLive(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => live,
  );
}

export default function useTenantAsksStream(isAuthenticated: boolean) {
  const { token } = useAuthContext();
  const queryClient = useQueryClient();
  const escalation = useEscalationEnabled();

  useEffect(() => {
    if (!isAuthenticated || !token || !escalation) {
      return undefined;
    }
    let sse: SSE | null = null;
    let retry: number | undefined;
    let closed = false;
    const refetch = () => {
      void queryClient.invalidateQueries({ queryKey: ASKS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
    };

    const connect = () => {
      if (closed) {
        return;
      }
      sse = new SSE('/api/tenant/asks/stream', {
        headers: { Authorization: `Bearer ${token}` },
        method: 'GET',
      });
      // A question made while this was reconnecting is in the list and not on screen: the first thing after a connect is a read.
      sse.addEventListener('open', () => {
        setLive(true);
        refetch();
      });
      sse.addEventListener('asks', refetch);
      // Once per stream: an `error` or an `abort` is followed by the close `onSseClosed` reports too.
      const current = sse;
      const reconnect = (event?: SSEvent) => {
        if (closed || sse !== current) {
          return;
        }
        sse = null;
        current.close();
        setLive(false);
        // 400, 401 and 404 are the route saying it will never answer (no escalation service, a role with no questions): the poll stays.
        const code = event?.responseCode;
        if (code === 400 || code === 401 || code === 403 || code === 404) {
          return;
        }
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
      setLive(false);
    };
  }, [isAuthenticated, token, escalation, queryClient]);
}
