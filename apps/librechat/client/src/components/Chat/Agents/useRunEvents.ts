/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * A run's whole typed transcript, read with `GET /api/tenant/runs/:id/events?cursor=&limit=` (LOR-710, LOR-716):
 * pages forward from the start, because the log is addressed by line (`seq`, the cursor is the last one the
 * reader has) and a page never answers "the last 200". A live run is followed from `nextCursor` each time the
 * run's own SSE stream (`useTenantRunStream`) says something changed, and once more when it ends, so the tail
 * arrives without a second poll loop. The view windows what it draws (see `RunTranscript`), so loading the
 * whole log costs one request per megabyte, not a render per event.
 */
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AuthContext } from '~/hooks/AuthContext';
import { useTenantRunStream } from '~/hooks/useTenantRunPanel';
import type { RunEvent } from './transcriptModel';

const PAGE_LIMIT = 500;

interface EventsPage {
  ok: boolean;
  events: RunEvent[];
  nextCursor: number;
  more: boolean;
  finished: boolean;
}

export type RunEventsStatus = 'loading' | 'ready' | 'error' | 'missing';

export interface RunEventsState {
  events: RunEvent[];
  status: RunEventsStatus;
  /** The run's own SSE stream is connected or waiting: the tail is being followed. */
  following: boolean;
  retry: () => void;
}

export async function fetchEventsPage(
  token: string,
  runId: string,
  cursor: number,
  signal?: AbortSignal,
): Promise<EventsPage | 'missing'> {
  const url = `/api/tenant/runs/${encodeURIComponent(runId)}/events?cursor=${cursor}&limit=${PAGE_LIMIT}`;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal });
  if (response.status === 404 || response.status === 400) {
    return 'missing';
  }
  if (!response.ok) {
    throw new Error(`run events answered ${response.status}`);
  }
  return (await response.json()) as EventsPage;
}

export default function useRunEvents(runId: string, live: boolean): RunEventsState {
  const token = useContext(AuthContext)?.token;
  const stream = useTenantRunStream(live ? runId : null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [status, setStatus] = useState<RunEventsStatus>('loading');
  const [attempt, setAttempt] = useState(0);
  const cursorRef = useRef(0);
  const busyRef = useRef(false);
  const dirtyRef = useRef(false);
  const alive = useRef(true);

  const drain = useCallback(async () => {
    if (!token) {
      return;
    }
    if (busyRef.current) {
      dirtyRef.current = true;
      return;
    }
    busyRef.current = true;
    try {
      do {
        dirtyRef.current = false;
        let more = true;
        while (more && alive.current) {
          const page = await fetchEventsPage(token, runId, cursorRef.current);
          if (page === 'missing') {
            setStatus('missing');
            return;
          }
          more = page.more;
          if (page.events.length > 0 && alive.current) {
            cursorRef.current = page.nextCursor;
            setEvents((prev) => [...prev, ...page.events]);
          } else if (alive.current) {
            cursorRef.current = page.nextCursor;
          }
        }
        if (alive.current) {
          setStatus('ready');
        }
      } while (dirtyRef.current && alive.current);
    } catch {
      if (alive.current) {
        setStatus('error');
      }
    } finally {
      busyRef.current = false;
    }
  }, [token, runId]);

  useEffect(() => {
    alive.current = true;
    cursorRef.current = 0;
    busyRef.current = false;
    setEvents([]);
    setStatus('loading');
    void drain();
    return () => {
      alive.current = false;
    };
  }, [drain, attempt]);

  // The stream sends its rows again each time the run's log changes, and its state when the run ends:
  // either means "ask for what came after my cursor".
  const wasLive = useRef(live);
  const drainedFor = useRef<typeof drain | null>(null);
  useEffect(() => {
    // The first pass for a run or a token is the load above, not a change to follow.
    if (drainedFor.current !== drain) {
      drainedFor.current = drain;
      wasLive.current = live;
      return;
    }
    // Either the stream said the log changed, or the run just ended (live -> not live): one last read.
    const justEnded = wasLive.current && !live;
    wasLive.current = live;
    if (justEnded || (live && stream.status !== 'connecting')) {
      void drain();
    }
  }, [live, stream.rows, stream.plan, stream.usage, stream.status, drain]);

  return {
    events,
    status,
    following: live && (stream.status === 'live' || stream.status === 'waiting'),
    retry: () => setAttempt((n) => n + 1),
  };
}
