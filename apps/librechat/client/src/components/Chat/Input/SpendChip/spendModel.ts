/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * What the composer's chips show of the account and the cost, as pure rules: the conversation's cost as money really spent (an API key)
 * and as what a plan would have cost, and which window of the next turn's plan account is the one to show. The ledger's own answer
 * (`GET /api/tenant/usage/conversation/:id`, the same aggregation as the Usage area's conversation grouping) is the
 * source of every figure.
 */
import { percentOf, windowState } from '~/components/TenantSettings/usage/model';
import type { WindowState } from '~/components/TenantSettings/usage/model';

/** The answer of `GET /api/tenant/usage/conversation/:conversationId`: one group of the Usage API, for one conversation. */
export interface ConversationCostAnswer {
  conversationId: string;
  currency: 'USD';
  costUsd: number;
  subscriptionCostUsd: number;
  billableCostUsd: number;
  subscription: boolean;
  rows: number;
}

/** Money to the micro-dollar, as the ledger rounds it: sums of small floats leave noise past the sixth decimal. */
export const micro = (value: number): number => Math.round(value * 1e6) / 1e6;
const atLeastZero = (value: number): number => (value > 0 ? micro(value) : 0);

export interface ConversationSpend {
  /** Everything the conversation cost, the ledger's `costUsd`. */
  totalUsd: number;
  /** What an API key was charged. */
  spentUsd: number;
  /** What a plan covered, priced as an API key. */
  planUsd: number;
}

/** The conversation's cost: the ledger's figure split into what a key was charged and what a plan covered. */
export function conversationSpend(
  ledger: ConversationCostAnswer | null | undefined,
): ConversationSpend {
  const cost = ledger?.costUsd ?? 0;
  const plan = ledger?.subscriptionCostUsd ?? 0;
  return {
    totalUsd: atLeastZero(cost),
    spentUsd: atLeastZero(cost - plan),
    planUsd: atLeastZero(plan),
  };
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
