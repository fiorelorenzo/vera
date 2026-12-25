import { useInfiniteQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { LedgerPage, LedgerState } from './types';

/** Own cache key, not `QueryKeys`: nothing else invalidates the ledger. */
export const LEDGER_QUERY_KEY = ['approval-ledger'] as const;
const PAGE_SIZE = 50;

export type LedgerFilters = { state: LedgerState | null; q: string };

function ledgerUrl(filters: LedgerFilters, cursor?: string): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (filters.state != null) {
    params.set('state', filters.state);
  }
  if (filters.q) {
    params.set('q', filters.q);
  }
  if (cursor) {
    params.set('cursor', cursor);
  }
  return `${apiBaseUrl()}/api/approvals/ledger?${params.toString()}`;
}

/**
 * The ledger, newest first, a page at a time. The counts and the start date ride on every page;
 * the first one is current, since a refetch rewrites all of them together.
 */
export function useApprovalLedger(filters: LedgerFilters) {
  return useInfiniteQuery<LedgerPage>({
    queryKey: [...LEDGER_QUERY_KEY, filters.state, filters.q],
    queryFn: ({ pageParam }) =>
      request.get<LedgerPage>(ledgerUrl(filters, pageParam as string | undefined)),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    keepPreviousData: true,
    staleTime: 10_000,
    retry: 1,
  });
}
