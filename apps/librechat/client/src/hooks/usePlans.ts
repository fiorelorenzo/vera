/**
 * TENANT-ONLY. The plans of a project or of a chat, or one plan (`/api/tenant/plans`, docs/develop/servers/planning.md). A plan's
 * questions are answered in their rows (`useTenantAsks`); its proposal is edited, approved and asked to change here, and
 * the person's own plan can be tried again or dropped.
 */
import { useCallback, useContext } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
// The context itself, not `useAuthContext`: that hook imports half the app.
import { AuthContext } from '~/hooks/AuthContext';
import { ASKS_QUERY_KEY } from '~/hooks/useTenantAsks';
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

export type PlanChoice = 'update' | 'link' | 'create';

/** A card of the proposal. `added` and `changed` are the versions in which the voice did so. */
export interface PlanNode {
  id: string;
  milestone: string | null;
  title: string;
  body?: string;
  estimate?: number;
  after: string[];
  /**
   * `relation`, `closedAt` and `canceled` come from the comparison with the board; a card the voice marked has none. To
   * anybody but the plan's person it is `private`: that there is such a card, with nothing of it.
   */
  overlaps?: {
    private?: boolean;
    /** False for a card that is not on the board of where the plan goes: shown, never written. */
    writable?: boolean;
    id: string;
    title: string;
    url: string;
    choice: PlanChoice;
    why?: string;
    relation?: 'same' | 'touches' | 'alike';
    closedAt?: string;
    canceled?: boolean;
  };
  dropped?: boolean;
  /** It was to be compared with the project's board and was not. */
  uncompared?: boolean;
  added?: number;
  changed?: number;
  created?: string;
}

export type PlanTracker = 'linear' | 'jira' | 'github' | 'pages' | 'none';

/** Where a yes puts the plan, and what cannot be held or done there. */
export interface PlanTarget {
  tracker: PlanTracker;
  name?: string;
  url?: string;
  newProject?: boolean;
  /** Linear's team the cards are made in. */
  team?: { id: string; name: string };
  /** What the new cards take from an existing one the voice named. */
  like?: { key: string; labels: string[]; milestone?: { name: string }; epic?: string };
  cannot: string[];
  blocked?: { code: string; message?: string; max?: number; used?: number; need?: number };
  /** The tracker did not answer: looked at again on the yes. */
  unchecked?: boolean;
}

/** What filing made so far, what differs when read back, why it stopped and what was taken back. */
export interface PlanFilingState {
  target: PlanTarget;
  total: { create: number; update: number };
  project?: { url?: string };
  milestones: number;
  cards: Record<string, { key: string; url?: string }>;
  updated: Record<string, { key: string; url?: string; missing?: boolean }>;
  diff: {
    card: string;
    key: string;
    what: 'missing' | 'duplicate' | 'copy' | 'differs';
    fields?: string[];
  }[];
  failed?: { code: string; reason: string; step?: string; card?: string };
  finishedAt?: number;
  undoUntil?: number;
  /** The page the plan became, or the one that keeps what was decided. */
  page?: string;
  undo?: {
    closed: string[];
    kept: { key: string; why: string }[];
    finishedAt?: number;
    failed?: { code: string; reason: string };
  };
}

export interface PlanTreeData {
  version: number;
  title: string;
  /** A card of the tracker whose team and project the new ones take, where the plan names one. */
  beside?: string;
  besideChanged?: number;
  target?: PlanTarget;
  targetChanged?: number;
  filing?: PlanFilingState;
  /** Absent on a plan proposed before projects were named. */
  project?: { title: string; new: boolean };
  projectChanged?: number;
  milestones: { id: string; title: string; added?: number; changed?: number }[];
  /** Those of no milestone first, then each milestone's, in order. */
  cards: PlanNode[];
  leftOut: string[];
  leftOutChanged?: number;
  removed: { id: string; title: string; at: number }[];
  /** The version the person last looked at. */
  seen: number;
  decision?: 'create' | 'drop';
  /**
   * What the tracker refused, with its words: filing waits for it to be put right. No `card` where it is the card to file
   * beside.
   */
  refused?: { card?: string; reason: string };
}

/** One change of the person to their proposal. */
export type PlanEdit =
  | { op: 'drop'; card: string; dropped: boolean }
  | { op: 'card'; card: string; title?: string; body?: string; estimate?: number | null }
  | { op: 'move'; card: string; milestone: string | null; before: string | null }
  | { op: 'choice'; card: string; choice: PlanChoice };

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
  proposal: PlanTreeData | null;
  /** Only on the person's own. */
  conversationId?: string;
  /** The voice the plan is made with, told to the person who started it alone. */
  voice?: string;
  drawings?: string[];
  /** The changes the person asked of the proposal; `sent` once a turn was told. */
  requests?: { id: string; text: string; card?: string; sent?: boolean }[];
  /** On the answer to an edit: whether it changed anything. */
  edited?: boolean;
  updatedAt: string;
}

export type PlanScope = { project: string } | { conversation: string } | { plan: string };

export type PlanAction =
  | 'retry'
  | 'drop'
  | 'edit'
  | 'change'
  | 'keep'
  | 'approve'
  | 'seen'
  | 'undo';

/** Answers the plan as it is afterwards. */
export type PlanAct = (
  planId: string,
  action: PlanAction,
  body?: object,
) => Promise<Plan | undefined>;

export class PlanActionError extends Error {
  code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'PlanActionError';
    this.code = code;
  }
}

const LIVE_MS = 5000;

export const isPlanDone = (plan: Plan) => plan.stage === 'filed' || plan.stage === 'dropped';

/** Whether what filing made is being taken back, which the plan shows as it happens. */
export const isUndoing = (plan: Plan) => {
  const undo = plan.proposal?.filing?.undo;
  return undo != null && undo.finishedAt == null && undo.failed == null;
};

/** Whether a change the person asked of the proposal waits on a plan that has stopped: theirs to try again or take back. */
export const isChangeNotMade = (plan: Plan) =>
  plan.mine &&
  plan.proposal != null &&
  plan.proposal.decision == null &&
  plan.waitsFor?.kind === 'stopped' &&
  plan.requests?.some((request) => request.sent !== true) === true;

/** Whether the plan's proposal is its person's move, or being redone for them. */
export const isProposalAwaited = (plan: Plan) =>
  plan.mine &&
  plan.proposal != null &&
  (plan.waitsFor?.kind === 'approval' ||
    plan.waitsFor?.kind === 'turn' ||
    plan.proposal.refused != null ||
    isChangeNotMade(plan));

export const plansKey = (scope: PlanScope | null) => ['tenantPlans', scope] as const;

export function usePlans(scope: PlanScope | null) {
  const token = useContext(AuthContext)?.token ?? '';
  const { data: config } = useGetStartupConfig();
  const queryClient = useQueryClient();
  const enabled = token !== '' && scope != null && config?.plansEnabled === true;

  const query = useQuery<Plan[]>(
    plansKey(scope),
    async () => {
      const one = scope != null && 'plan' in scope;
      const response = await fetch(
        one
          ? `/api/tenant/plans/${encodeURIComponent(scope.plan)}`
          : `/api/tenant/plans?${new URLSearchParams({ ...scope })}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!response.ok) {
        throw new Error(`plans answered ${response.status}`);
      }
      const body: { plans?: Plan[]; plan?: Plan } = await response.json();
      return one ? [body.plan as Plan] : (body.plans as Plan[]);
    },
    {
      enabled,
      /* A plan under way changes by itself; a finished one, or none, is read again on focus and when its chat moves. */
      refetchInterval: (data) =>
        data?.some((plan) => !isPlanDone(plan) || isUndoing(plan)) ? LIVE_MS : false,
      refetchOnWindowFocus: true,
      retry: false,
    },
  );

  const act: PlanAct = useCallback(
    async (planId, action, body) => {
      const response = await fetch(`/api/tenant/plans/${planId}/${action}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const answer: { plan?: Plan; code?: string } = await response.json().catch(() => ({}));
      const after = response.ok ? answer.plan : undefined;
      if (after != null) {
        queryClient.setQueriesData<Plan[]>(['tenantPlans'], (plans) =>
          plans?.map((plan) => (plan.id === after.id ? after : plan)),
        );
      }
      if (action !== 'seen') {
        /* A yes or a drop takes the plan's question back too. */
        void queryClient.invalidateQueries(ASKS_QUERY_KEY);
        await queryClient.invalidateQueries(['tenantPlans']);
      }
      if (!response.ok) {
        throw new PlanActionError(`plan ${action} answered ${response.status}`, answer.code);
      }
      return after;
    },
    [token, queryClient],
  );

  return { plans: enabled ? (query.data ?? []) : [], act, refetch: query.refetch, enabled };
}
