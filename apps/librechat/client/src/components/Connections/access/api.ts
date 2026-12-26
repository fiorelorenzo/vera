import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/** The Access views' call (`docs/develop/servers/settings.md`, `GET /v1/access`): the service decides whose rows a person sees; the head draws what it answers. */
const url = (path: string) => `${apiBaseUrl()}/api/tenant/settings${path}`;
export const ACCESS_KEY = ['tenant-settings', 'access'] as const;

/** How far back the views read: the record keeps more, a view of who used a key last month does not need it. */
export const WINDOW_DAYS = 30;
/** The most rows the service answers. */
export const MAX_ROWS = 1000;

export type HolderKind = 'run' | 'machine' | 'job';
export type Holder = {
  kind: HolderKind;
  person: string;
  machine?: string;
  run?: string;
  runId?: string;
  job?: string;
};

export type LeaseState = 'active' | 'released' | 'revoked' | 'expired';

/** One lease as the audit chain tells it. Never a value. */
export type LeaseRow = {
  id: string;
  refused?: false;
  secret: string;
  holder: Holder;
  issuedAt: string;
  endedAt: string | null;
  endReason: Exclude<LeaseState, 'active'> | null;
  /** Who ended it, for a revoke: `settings`, `run ended`, `approval withdrawn`, an operator. */
  endedBy: string | null;
  uses: number;
  lastUsedAt: string | null;
  state: LeaseState;
  scope?: string;
  approval?: { kind: 'once' | 'standing'; id: string };
};

/** A lease that was asked for and refused. */
export type RefusedRow = {
  id: null;
  refused: true;
  secret: string;
  holder: Holder;
  at: string;
  action: 'lease.issue' | 'lease.use';
  reason: string;
};

export type AccessRow = LeaseRow | RefusedRow;

/** What a key is, for a key the person may see. */
export type KeyInfo = { type: string; class: 'personal' | 'shared'; asks: boolean };

export type AccessAnswer = {
  rows: AccessRow[];
  keys: Record<string, KeyInfo>;
  summary: {
    secrets: Array<{
      secret: string;
      leases: number;
      uses: number;
      refused: number;
      last: string;
      people: string[];
    }>;
    people: Array<{
      person: string;
      leases: number;
      uses: number;
      refused: number;
      last: string;
      secrets: string[];
    }>;
  };
  truncated: boolean;
};

export const isRefused = (row: AccessRow): row is RefusedRow => row.refused === true;
/** When a row happened: a lease's issue, a refusal's time. */
export const whenOf = (row: AccessRow): string => (isRefused(row) ? row.at : row.issuedAt);

/** The day the window opens, as a date: it changes once a day, so the query is not asked again and again as the clock moves. */
export const sinceOf = (now: Date = new Date()): string =>
  new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);

/** The rows of the last month: everyone's for whoever reads settings, otherwise the signed-in person's own. */
export const useAccess = (enabled = true) =>
  useQuery<AccessAnswer>(
    [...ACCESS_KEY, sinceOf()],
    () => request.get(url(`/access?since=${sinceOf()}&limit=${MAX_ROWS}`)),
    { enabled, staleTime: 15_000, retry: false, refetchInterval: 60_000 },
  );

/** A person's yes to a lease (`GET /v1/lease-approvals`): once, or standing for one key and one host or repository. Never a value. */
export type Approval = {
  id: string;
  kind: 'once' | 'standing';
  secret: string;
  /** `host:<name>` or `repo:<owner/name>`. */
  scope: string | null;
  person: string;
  state: 'active' | 'used' | 'withdrawn' | 'expired';
  createdAt: string;
  expiresAt: string;
  uses: number;
  lastUsedAt: string | null;
};

export const APPROVALS_KEY = ['tenant-settings', 'lease-approvals'] as const;

/** The standing approvals that are in force: the person's own and, for whoever reads settings, those on keys they may see. */
export const useApprovals = (enabled = true) =>
  useQuery<{ approvals: Approval[] }>(
    APPROVALS_KEY,
    () => request.get(url('/lease-approvals?state=active')),
    { enabled, staleTime: 15_000, retry: false, refetchInterval: 60_000 },
  );

/** Takes an approval back: the leases lent under it end with it, so the next lease asks. */
export function useWithdrawApproval() {
  const client = useQueryClient();
  return useMutation<{ approval: Approval }, unknown, string>(
    (id) => request.post(url(`/lease-approvals/${encodeURIComponent(id)}/withdraw`), {}),
    {
      onSuccess: () => {
        void client.invalidateQueries(APPROVALS_KEY);
        void client.invalidateQueries(ACCESS_KEY);
      },
    },
  );
}

/** Days left until `expiresAt`, rounded up, never below zero. */
export const daysLeft = (expiresAt: string, now: number = Date.now()): number =>
  Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 86_400_000));

/** The last days of an approval, in which the list warns that it is about to end. */
export const EXPIRING_DAYS = 7;
