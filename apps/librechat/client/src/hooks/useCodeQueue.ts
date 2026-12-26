/**
 * TENANT-ONLY. Vera Code's queue for the signed-in person (docs/develop/head/code-queue.md): the cards in hand, the waiting ones in the order they
 * are taken and why, and putting one first. The service decides whose cards are seen. It is asked again every few seconds while the tab is
 * visible (react-query does not run an interval in a hidden one), and at once when the person's open questions change.
 */
import { useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AuthContext } from '~/hooks/AuthContext';
import { askCode, useCodeEnabled } from '~/hooks/useCodeCards';

export interface QueueCard {
  key: string;
  card: string;
  title?: string;
  project: string;
  /** Who delegated it. */
  person: string;
  /** Its pull request, once it has one. */
  pr?: string;
  first?: boolean;
  /** How Vera took it: `ready` by itself; absent for a delegated one. */
  taken?: string;
  /** The open question it waits on. */
  gate?: string;
}

export interface QueueReason {
  /** One of the codes of docs/develop/servers/code.md, "The order of the queue"; a newer service may say others. */
  code: string;
  until?: string;
  by?: string[];
  limit?: number;
  machine?: string;
  lacks?: { machine: string; what: string }[];
}

export interface QueuedCard extends QueueCard {
  priority: number;
  raisedTo?: number;
  raisedBy?: string;
  due?: string;
  reasons: QueueReason[];
}

export interface WorkingCard extends QueueCard {
  /** `running`, `merge`, `preview`, `production`, `verify` or `round`. */
  stage: string;
  machine?: string;
}

export interface CodeQueueView {
  queue: QueuedCard[];
  working: WorkingCard[];
  /** Cards runs hold now, everyone's, and the most Settings lets them. */
  atOnce: { held: number; limit?: number };
  /** Whether everyone's cards are here. */
  all: boolean;
  canSetLimit: boolean;
}

export const CODE_QUEUE_KEY = ['codeQueue'] as const;
/** While the page is open; the sidebar's entry asks far less often. */
export const QUEUE_POLL_MS = 5000;
export const QUEUE_ENTRY_POLL_MS = 60_000;

export function useCodeQueue(refetchInterval: number = QUEUE_POLL_MS) {
  const enabled = useCodeEnabled();
  const token = useContext(AuthContext)?.token ?? '';
  const query = useQuery<CodeQueueView>(
    CODE_QUEUE_KEY,
    async () => {
      const { status, json } = await askCode<CodeQueueView>(token, '/queue');
      /* A service older than this page (during an upgrade) answers the waiting cards alone: that is no queue it can draw. */
      const whole = Array.isArray(json.queue) && Array.isArray(json.working) && json.atOnce != null;
      if (status !== 200 || !whole) {
        throw new Error(`code queue answered ${status}`);
      }
      return json;
    },
    {
      enabled: enabled && token !== '',
      refetchInterval,
      refetchOnWindowFocus: true,
      retry: false,
    },
  );

  /** Puts a card before the others, or takes that back; the queue as it is after, or null when it was not done. */
  const putFirst = async (card: string, on: boolean): Promise<CodeQueueView | null> => {
    const done = await askCode(token, '/queue/first', { card, on }).then(
      ({ status }) => status === 200,
      () => false,
    );
    if (!done) {
      return null;
    }
    const { data } = await query.refetch();
    return data ?? null;
  };

  /* With nothing read yet, another try puts the query back to loading and forgets its error: what failed last is remembered by its time,
     so a service that is down stays said to be down. */
  const failed = query.errorUpdatedAt > query.dataUpdatedAt;

  return {
    view: query.data,
    loading: query.isInitialLoading && !failed,
    /** The last read failed: what is shown, if anything, is older. */
    failed,
    retry: query.refetch,
    putFirst,
  };
}

/** A card's address in its tracker, asked once it is opened. */
export function useCardLink(key: string, open: boolean) {
  const token = useContext(AuthContext)?.token ?? '';
  const { data } = useQuery<string | null>(
    ['codeCardLink', key],
    async () => {
      const { status, json } = await askCode<{ url?: string }>(token, '/queue/link', { card: key });
      if (status !== 200) {
        throw new Error(`card link answered ${status}`);
      }
      return json.url ?? null;
    },
    { enabled: open && token !== '', staleTime: 5 * 60_000, retry: false },
  );
  return data;
}
