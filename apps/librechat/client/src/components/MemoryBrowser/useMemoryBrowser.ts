import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type {
  CleanupStatus,
  MemoryArchive,
  MemoryPage,
  MemoryTagsPage,
  MemoryType,
  MemoryWindow,
} from './types';

/** Own cache key, not `QueryKeys`: nothing else invalidates it. */
const MEMORY_QUERY_KEY = ['memory-browser'] as const;
const PAGE_SIZE = 24;

export type MemoryFilters = {
  type: MemoryType | null;
  q: string;
  archive: MemoryArchive;
  /** Chosen tags; a memory matches when it carries any of them. */
  tags: string[];
  /** Only memories about a day inside this window; `all` is no window. */
  range: MemoryWindow;
};

const DAY_MS = 86_400_000;
const day = (at: Date) => at.toISOString().slice(0, 10);

/** The `from` day a window starts at, counted back from `now` in UTC (the server cuts in UTC too); `all` has none. */
export function windowStart(range: MemoryWindow, now: Date): string | undefined {
  if (range === 'days30') return day(new Date(now.getTime() - 29 * DAY_MS));
  if (range === 'days90') return day(new Date(now.getTime() - 89 * DAY_MS));
  if (range === 'year') return `${now.getUTCFullYear()}-01-01`;
  return undefined;
}

/** The only request this page makes. It names no bank: the server is bound to one. */
function itemsUrl(filters: MemoryFilters, offset?: number): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE), archive: filters.archive });
  if (filters.tags.length > 0) {
    params.set('tags', filters.tags.join(','));
  }
  if (filters.type != null) {
    params.set('type', filters.type);
  }
  if (filters.q) {
    params.set('q', filters.q);
  }
  const from = windowStart(filters.range, new Date());
  if (from) {
    params.set('from', from);
  }
  if (offset) {
    params.set('offset', String(offset));
  }
  return `${apiBaseUrl()}/api/memory-browser/items?${params.toString()}`;
}

/** The tags of one archive with their counts, for the chips. Tags change rarely: a minute is fresh. */
export function useMemoryTags(archive: MemoryArchive) {
  return useQuery<MemoryTagsPage>({
    queryKey: [...MEMORY_QUERY_KEY, 'tags', archive],
    queryFn: () =>
      request.get<MemoryTagsPage>(`${apiBaseUrl()}/api/memory-browser/tags?archive=${archive}`),
    staleTime: 60_000,
    retry: false,
  });
}

/** A page of the memory at a time. Totals and the retaining count ride on every page; the first is current. */
export function useMemoryBrowser(filters: MemoryFilters) {
  return useInfiniteQuery<MemoryPage>({
    queryKey: [
      ...MEMORY_QUERY_KEY,
      filters.archive,
      filters.type,
      filters.q,
      filters.tags.join(','),
      filters.range,
    ],
    queryFn: ({ pageParam }) =>
      request.get<MemoryPage>(itemsUrl(filters, pageParam as number | undefined)),
    getNextPageParam: (lastPage) => lastPage.nextOffset ?? undefined,
    keepPreviousData: true,
    staleTime: 10_000,
    /** A bank still retaining is checked again, every loaded page, so not often; an idle one is not polled. */
    refetchInterval: (data) => ((data?.pages[0]?.retaining ?? 0) > 0 ? 15_000 : false),
    /** A server that failed may answer next time; a 400 or a 404 will not. */
    retry: (count, error) => {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      return count < 1 && (status === undefined || status >= 500);
    },
  });
}

const CLEANUP_URL = `${apiBaseUrl()}/api/memory-browser/cleanup`;
const CLEANUP_POLL_MS = 3000;
const CLEANUP_KEY = [...MEMORY_QUERY_KEY, 'cleanup'] as const;

const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

/**
 * The cleanup's last run and schedule. Polled every few seconds while a run is going, and when it ends the memory lists are
 * fetched again (a cleaned bank has other cards). A 404 means this installation has no cleanup: the panel is not drawn.
 */
export function useMemoryCleanup() {
  const queryClient = useQueryClient();
  const query = useQuery<CleanupStatus>({
    queryKey: CLEANUP_KEY,
    queryFn: () => request.get<CleanupStatus>(CLEANUP_URL),
    refetchInterval: (data) => (data?.running === true ? CLEANUP_POLL_MS : false),
    retry: (count, error) => {
      const status = statusOf(error);
      return count < 1 && (status === undefined || status >= 500);
    },
  });
  const running = query.data?.running === true;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running && query.data != null) {
      queryClient.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[0] === 'memory-browser' && queryKey[1] !== 'cleanup',
      });
    }
    wasRunning.current = running;
  }, [running, query.data, queryClient]);
  const start = useMutation<CleanupStatus, unknown, void>(() => request.post(CLEANUP_URL), {
    onSuccess: (data) => queryClient.setQueryData(CLEANUP_KEY, data),
    /** Already running (409): the body is the status, so the page just follows the run. */
    onError: (error) => {
      const data = (error as { response?: { data?: CleanupStatus } } | null)?.response?.data;
      if (statusOf(error) === 409 && data != null) {
        queryClient.setQueryData(CLEANUP_KEY, data);
      }
    },
  });
  const code = (query.error as { response?: { data?: { code?: string } } } | null)?.response?.data
    ?.code;
  return { query, start, notConfigured: code === 'MEMORY_CLEANUP_NOT_CONFIGURED' };
}

const ITEMS_URL = `${apiBaseUrl()}/api/memory-browser/items`;

/** What a removal or a restore answers: the memory's id and the state it is in now. */
type Removed = { id: string; archive: MemoryArchive; state: 'invalidated' | 'valid' };

/**
 * Removing a memory is the memory gate's invalidation, never a delete (LOR-1077), and putting it back is the same call the other way: this is
 * what the Annulla of the page does. Both refetch the lists, whose totals change.
 */
export function useMemoryRemoval(archive: MemoryArchive) {
  const queryClient = useQueryClient();
  const send = (action: 'remove' | 'restore') => (id: string) =>
    request.post(`${ITEMS_URL}/${encodeURIComponent(id)}/${action}?archive=${archive}`);
  const settled = () =>
    queryClient.invalidateQueries({
      predicate: ({ queryKey }) => queryKey[0] === 'memory-browser' && queryKey[1] !== 'cleanup',
    });
  const remove = useMutation<Removed, unknown, string>(send('remove'), { onSuccess: settled });
  const restore = useMutation<Removed, unknown, string>(send('restore'), { onSuccess: settled });
  return { remove, restore };
}
