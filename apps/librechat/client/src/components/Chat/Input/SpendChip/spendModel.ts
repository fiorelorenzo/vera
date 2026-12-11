/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * What the composer's account and cost chip (LOR-724) shows, as pure rules: how a conversation's cost splits into the head's
 * turns and its agents, each as money really spent (an API key) or as what a plan would have cost, how an agent that still runs
 * is added in, and which window of the next turn's plan account is the one to show. The ledger's own answer
 * (`GET /api/tenant/usage/conversation/:id`, the same aggregation as the Usage area's conversation grouping) is the
 * source of every figure but a running agent's, which no ledger row has yet: that is what its run reports so far.
 */
import type { TenantRun } from '~/hooks/useTenantRuns';
import { runCost } from '~/components/Chat/Agents/agentModel';
import { percentOf, windowState } from '~/components/TenantSettings/usage/model';
import type { WindowState } from '~/components/TenantSettings/usage/model';

/** The answer of `GET /api/tenant/usage/conversation/:conversationId`: one group of the Usage API, for one conversation. */
export interface ConversationCostAnswer {
  conversationId: string;
  currency: 'USD';
  costUsd: number;
  subscriptionCostUsd: number;
  billableCostUsd: number;
  /** The part of `costUsd` the agents started from the conversation spent, and the part of that which a plan covered. */
  agentCostUsd: number;
  agentSubscriptionCostUsd: number;
  subscription: boolean;
  rows: number;
}

/** A part of the cost: what an API key was charged (`spentUsd`) and what a plan covered, priced as an API key (`planUsd`). */
export interface SpendPart {
  spentUsd: number;
  planUsd: number;
}

export interface ConversationSpend {
  /** Everything: the head's turns, the agents that ended and what the agents still running report so far. */
  totalUsd: number;
  /** The head's own turns. */
  turns: SpendPart;
  /** The agents that ended (their rows are in the ledger). */
  agents: SpendPart;
  /** The agents still going: their reported cost so far, not yet spent nor plan (that is known when they end). */
  running: { usd: number; count: number; unreported: number };
}

/** Money to the micro-dollar, as the ledger rounds it: sums of small floats leave noise past the sixth decimal. */
export const micro = (value: number): number => Math.round(value * 1e6) / 1e6;
const atLeastZero = (value: number): number => (value > 0 ? micro(value) : 0);

const EMPTY_PART: SpendPart = { spentUsd: 0, planUsd: 0 };

/**
 * The conversation's cost: the ledger's figure split in two by `agentCostUsd`, plus the running agents. The total is the
 * ledger's `costUsd` (the figure the Usage area shows for this conversation) plus the running agents' reports, nothing else, so
 * the parts always add up to it.
 */
export function conversationSpend(
  ledger: ConversationCostAnswer | null | undefined,
  runs: readonly Pick<TenantRun, 'status' | 'usage' | 'liveUsage'>[],
): ConversationSpend {
  const running = { usd: 0, count: 0, unreported: 0 };
  for (const run of runs) {
    if (run.status !== 'running' && run.status !== 'waiting') {
      continue;
    }
    // An agent whose usage is already on the record ended: its cost is the ledger's, never counted twice.
    const cost = runCost(run);
    if (cost.kind === 'final') {
      continue;
    }
    running.count += 1;
    if (cost.kind === 'live') {
      running.usd += cost.costUsd;
    } else {
      running.unreported += 1;
    }
  }
  running.usd = micro(running.usd);

  const cost = ledger?.costUsd ?? 0;
  const plan = ledger?.subscriptionCostUsd ?? 0;
  const agentCost = ledger?.agentCostUsd ?? 0;
  const agentPlan = ledger?.agentSubscriptionCostUsd ?? 0;
  const turns =
    ledger == null
      ? EMPTY_PART
      : {
          spentUsd: atLeastZero(cost - plan - (agentCost - agentPlan)),
          planUsd: atLeastZero(plan - agentPlan),
        };
  const agents =
    ledger == null
      ? EMPTY_PART
      : { spentUsd: atLeastZero(agentCost - agentPlan), planUsd: atLeastZero(agentPlan) };
  return { totalUsd: micro(cost + running.usd), turns, agents, running };
}

/** The plan a model needs an account of, or null for a model on a key or on the shared credential (no account to name). */
export const planServiceOf = (
  choice: { providerKind: string; providerService?: string } | null | undefined,
): 'claude' | 'codex' | null => {
  if (choice?.providerKind !== 'subscription') {
    return null;
  }
  return choice.providerService === 'claude' || choice.providerService === 'codex'
    ? choice.providerService
    : null;
};

/** One window of the account, as `GET /api/tenant/accounts/next` answers it. */
export interface NextAccountWindow {
  /** `5h`, `7d` or `30d`. */
  id: string;
  label?: string;
  /** 0 to 1. */
  utilization: number;
  resetsAt: string | null;
}

/** `GET /api/tenant/accounts/next?service=`: the plan account the person's next turn on that plan is served by. */
export interface NextAccount {
  service: 'claude' | 'codex';
  /** The proxy's credential name; null when the person has no usable account of the plan. */
  accountId: string | null;
  accountLabel: string | null;
  /** `only`, `least-used`, or `none`. */
  reason: string;
  windows: NextAccountWindow[];
}

export interface TightestWindow extends NextAccountWindow {
  state: WindowState;
  percent: number;
}

/** The window of the account closest to its limit: the one the chip shows. Null for an account that reports no window. */
export function tightestWindow(
  windows: readonly NextAccountWindow[] | null | undefined,
  alerts: readonly number[],
): TightestWindow | null {
  let tight: NextAccountWindow | null = null;
  for (const window of windows ?? []) {
    if (
      Number.isFinite(window.utilization) &&
      (tight == null || window.utilization > tight.utilization)
    ) {
      tight = window;
    }
  }
  return tight == null
    ? null
    : {
        ...tight,
        state: windowState(tight.utilization, alerts),
        percent: percentOf(tight.utilization),
      };
}

/** How long a window lasts, in hours, to tell the longest from the shortest. An id this does not know counts as the longest. */
const WINDOW_HOURS: Record<string, number> = { '5h': 5, '7d': 168, '30d': 720 };
const hoursOf = (id: string): number => WINDOW_HOURS[id] ?? Number.POSITIVE_INFINITY;

/** One ring of the chip: a window drawn as an arc from twelve o'clock, in its own state's colour. */
export interface RingWindow {
  id: string;
  /** The arc's share of the circle, 0 to 1. */
  fraction: number;
  percent: number;
  state: WindowState;
}

/**
 * The windows the chip draws as concentric rings, outermost first: the longest window outside and the shortest inside, so a
 * plan account reads weekly outside and 5-hour inside. One window is one ring; three or more keep the longest and the shortest
 * (the rest are in the popover only); none is no ring.
 */
export function ringWindows(
  windows: readonly NextAccountWindow[] | null | undefined,
  alerts: readonly number[],
): RingWindow[] {
  const read = (windows ?? []).filter((window) => Number.isFinite(window.utilization));
  if (read.length === 0) {
    return [];
  }
  const byLength = [...read].sort((a, b) => {
    const diff = hoursOf(b.id) - hoursOf(a.id);
    return Number.isNaN(diff) ? 0 : diff;
  });
  const shown = byLength.length === 1 ? byLength : [byLength[0], byLength[byLength.length - 1]];
  return shown.map((window) => ({
    id: window.id,
    fraction: Math.min(1, Math.max(0, window.utilization)),
    percent: percentOf(window.utilization),
    state: windowState(window.utilization, alerts),
  }));
}
