/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The Usage area's reads: the ledger grouped (`GET /api/tenant/usage`) and the limit windows the host's guard last read
 * (`GET /api/tenant/usage/windows`). Both are the head's own routes; which rows a person gets is decided there, never by what is
 * asked here (`scope=all` is only honoured for an administrator).
 */
import useIsPerson from '~/utils/person';
import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { UsageGroupBy, UsageReport, WindowsAnswer } from './model';

const url = (path: string, query: Record<string, string>) =>
  `${apiBaseUrl()}/api/tenant/usage${path}?${new URLSearchParams(query).toString()}`;

export function useUsageReport(args: {
  from: string | null;
  to: string | null;
  groupBy: UsageGroupBy;
  scope: 'own' | 'all';
}) {
  const { from, to, groupBy, scope } = args;
  return useQuery<UsageReport>(
    ['tenant-usage', from, to, groupBy, scope],
    () => request.get(url('', { from: from!, to: to!, groupBy, scope })),
    {
      enabled: from != null && to != null,
      retry: false,
      staleTime: 30_000,
      keepPreviousData: true,
    },
  );
}

export function useUsageWindows(scope: 'own' | 'all') {
  /* TENANT-ONLY: somebody only in a team holds keys alone, which have no windows. */
  const person = useIsPerson();
  return useQuery<WindowsAnswer>(
    ['tenant-usage-windows', scope],
    () => request.get(url('/windows', { scope })),
    { enabled: !person, retry: false, staleTime: 60_000, refetchOnWindowFocus: true },
  );
}
