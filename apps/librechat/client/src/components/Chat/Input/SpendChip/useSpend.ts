/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The reads behind the composer's account and cost chip (LOR-724): the conversation's cost from the ledger and the plan account the
 * person's next turn will be served by. Both are the head's own routes and both are asked again when a turn ends, since a turn is what
 * moves them. Nothing is decided here: the cost is the Usage API's figure for this conversation (`docs/usage.md`) and the account is the
 * pool's own pick (`GET /api/tenant/accounts/next`, docs/servers/subscription-proxy.md).
 */
import { useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { toTenantRun } from '~/hooks/useTenantRuns';
import type { TenantRun } from '~/hooks/useTenantRuns';
import { hasAgentsScope, useConversationRunsIndex } from '~/hooks/useTenantRunPanel';
import { useUsageWindows } from '~/components/TenantSettings/usage/useUsage';
import { conversationSpend, tightestWindow } from './spendModel';
import type { ConversationCostAnswer, NextAccount } from './spendModel';

/** Own cache keys, like the other tenant reads: nothing else invalidates them. */
const COST_KEY = ['tenant-usage', 'conversation'] as const;
const NEXT_ACCOUNT_KEY = ['tenant-accounts', 'next'] as const;

/** A turn's ledger rows are written as it ends: ask once as the stream closes and once more after the write has surely landed. */
const SETTLE_MS = 1500;
const DEFAULT_ALERTS = [0.8, 0.95];

/**
 * The conversation's cost and the agents behind it. `cost` is the ledger's group for this conversation, asked again whenever an
 * agent ends (the key names the ended agents: the server writes an ended agent to the ledger before it adds up) and when a turn
 * ends; the agents still going are added from the same list their cards read, so the total and the cards agree.
 */
export function useConversationSpend(
  conversationId: string | null | undefined,
  isSubmitting: boolean,
) {
  const queryClient = useQueryClient();
  const scoped = hasAgentsScope(conversationId);
  const id = scoped ? (conversationId ?? '') : '';
  const { data: summaries } = useConversationRunsIndex(conversationId);
  const runs: TenantRun[] = useMemo(() => (summaries ?? []).map(toTenantRun), [summaries]);
  const endedKey = useMemo(
    () =>
      runs
        .filter((run) => run.usage != null)
        .map((run) => run.identifier)
        .sort()
        .join(','),
    [runs],
  );
  const { data: fresh, isError } = useQuery<ConversationCostAnswer>(
    [...COST_KEY, id, endedKey],
    () => request.get(`${apiBaseUrl()}/api/tenant/usage/conversation/${encodeURIComponent(id)}`),
    { enabled: scoped, retry: false, staleTime: 0 },
  );
  // The key changes each time an agent ends, and the answer for the new key takes a moment: until it lands the chip keeps the
  // figure it had FOR THIS CONVERSATION. It never keeps another conversation's (switching, or a new chat after a costed one),
  // which is why this is not `keepPreviousData`.
  const lastLedger = useRef<{ id: string; ledger: ConversationCostAnswer } | null>(null);
  if (scoped && fresh != null) {
    lastLedger.current = { id, ledger: fresh };
  }
  const ledger =
    fresh ?? (scoped && lastLedger.current?.id === id ? lastLedger.current.ledger : undefined);

  const wasSubmitting = useRef(isSubmitting);
  useEffect(() => {
    const ended = wasSubmitting.current && !isSubmitting;
    wasSubmitting.current = isSubmitting;
    if (!ended || !scoped) {
      return undefined;
    }
    const refresh = () => {
      void queryClient.invalidateQueries(COST_KEY);
      void queryClient.invalidateQueries(NEXT_ACCOUNT_KEY);
    };
    refresh();
    const timer = setTimeout(refresh, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [isSubmitting, scoped, queryClient]);

  const spend = useMemo(() => conversationSpend(ledger, runs), [ledger, runs]);
  return { spend, ledger, isError, loaded: ledger != null };
}

/**
 * The plan account the next turn on `service` uses, with its windows, or null when the person has none, the read failed, or the
 * model in use is not on a plan (`service` null). The thresholds the Usage area colours its bars by come with it, so the chip and
 * Settings never disagree about "getting close".
 */
export function useNextAccount(service: 'claude' | 'codex' | null) {
  const { data, isError, isLoading } = useQuery<NextAccount>(
    [...NEXT_ACCOUNT_KEY, service],
    () => request.get(`${apiBaseUrl()}/api/tenant/accounts/next?service=${service}`),
    { enabled: service != null, retry: false, staleTime: 15_000, refetchOnWindowFocus: true },
  );
  const { data: windows } = useUsageWindows('own');
  const alerts = windows?.alerts ?? DEFAULT_ALERTS;
  const account = data != null && data.accountId != null ? data : null;
  return {
    account,
    /** The answer said the person has no usable account of this plan. */
    none: data != null && data.accountId == null,
    isError,
    isLoading,
    alerts,
    tightest: tightestWindow(account?.windows, alerts),
  };
}
