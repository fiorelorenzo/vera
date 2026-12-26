/**
 * TENANT-ONLY. The plans of a project or of a chat (`/api/tenant/plans`, docs/servers/planning.md). A plan is answered in
 * its question rows (`useTenantAsks`), so this only reads them, and drops or tries again the person's own.
 */
import { useCallback, useContext } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
// The context itself, not `useAuthContext`: that hook imports half the app.
import { AuthContext } from '~/hooks/AuthContext';
import { useGetStartupConfig } from '~/data-provider';

export type PlanStage =
  | 'reading'
  | 'asking'
  | 'drawing'
  | 'proposed'
  | 'filing'
  | 'filed'
  | 'dropped';

export interface PlanWaits {
  kind: 'answers' | 'drawing' | 'approval' | 'filing' | 'turn' | 'stopped';
  count?: number;
  reason?: 'allowance' | 'gone' | 'moved' | 'drawing' | 'error' | 'access' | 'filing';
}

export interface PlanSource {
  repository?: string;
  commit?: string;
  path?: string;
  line?: number;
  /** A check run on the commit, instead of a place in a file. */
  command?: string;
  url?: string;
  page?: string;
}

export interface Plan {
  id: string;
  project: string;
  mine: boolean;
  title: string;
  goal: string;
  stage: PlanStage;
  waitsFor: PlanWaits | null;
  findings: { claim: string; sources: PlanSource[]; verified: boolean }[];
  questions: {
    id: string;
    text: string;
    options: string[];
    recommended?: string;
    optional: boolean;
    answer?: string;
    skipped?: boolean;
  }[];
  proposal: {
    title: string;
    cards: { title: string; created?: string }[];
    decision?: 'create' | 'drop';
  } | null;
  /** Only on the person's own. */
  conversationId?: string;
  /** The voice the plan is made with, told to the person who started it alone. */
  voice?: string;
  drawings?: string[];
  updatedAt: string;
}

export type PlanScope = { project: string } | { conversation: string };

const LIVE_MS = 5000;

export const isPlanDone = (plan: Plan) => plan.stage === 'filed' || plan.stage === 'dropped';

export const plansKey = (scope: PlanScope | null) => ['tenantPlans', scope] as const;

export function usePlans(scope: PlanScope | null) {
  const token = useContext(AuthContext)?.token ?? '';
  const { data: config } = useGetStartupConfig();
  const queryClient = useQueryClient();
  const enabled = token !== '' && scope != null && config?.plansEnabled === true;

  const query = useQuery<Plan[]>(
    plansKey(scope),
    async () => {
      const response = await fetch(`/api/tenant/plans?${new URLSearchParams({ ...scope })}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) {
        throw new Error(`plans answered ${response.status}`);
      }
      const body: { plans: Plan[] } = await response.json();
      return body.plans;
    },
    {
      enabled,
      /* A plan under way changes by itself; a finished one, or none, is read again on focus and when its chat moves. */
      refetchInterval: (data) => (data?.some((plan) => !isPlanDone(plan)) ? LIVE_MS : false),
      refetchOnWindowFocus: true,
      retry: false,
    },
  );

  const act = useCallback(
    async (planId: string, action: 'retry' | 'drop') => {
      const response = await fetch(`/api/tenant/plans/${planId}/${action}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      await queryClient.invalidateQueries({ queryKey: ['tenantPlans'] });
      if (!response.ok) {
        throw new Error(`plan ${action} answered ${response.status}`);
      }
    },
    [token, queryClient],
  );

  return { plans: enabled ? (query.data ?? []) : [], act, refetch: query.refetch, enabled };
}
