/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The Usage area's data shapes and pure rules: the answers of `GET /api/tenant/usage` and
 * `.../usage/windows` (`docs/develop/usage.md`), the period a person picks, how a window's use becomes a state, and how money and
 * tokens are written. The ledger stores US dollars: they are written with the locale's own number format and never converted.
 */
import { formatAgo, formatWhen } from '~/utils/format';

export type UsageGroupBy =
  | 'person'
  | 'voice'
  | 'model'
  | 'provider'
  | 'project'
  | 'conversation'
  | 'job'
  | 'day';

export const GROUPINGS: readonly UsageGroupBy[] = [
  'person',
  'voice',
  'model',
  'provider',
  'project',
  'conversation',
  'job',
  'day',
];

/** A person sees only their own rows, so the person grouping is an administrator's. */
export const OWN_GROUPINGS: readonly UsageGroupBy[] = GROUPINGS.filter((g) => g !== 'person');

export interface UsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageSums {
  tokens: UsageTokens;
  costUsd: number;
  subscriptionCostUsd: number;
  /** The part of `costUsd` people paid with API keys of their own: not billed to the installation. */
  ownKeyCostUsd?: number;
  billableCostUsd: number;
  /** The part of `costUsd` coding agents spent, and the part of that a plan covered: the rest is the head's own turns. */
  agentCostUsd: number;
  agentSubscriptionCostUsd: number;
  /** Every row of the group is of a plan the person already pays for: the cost is what the tokens would have cost. */
  subscription: boolean;
  rows: number;
}

export interface UsageGroup extends UsageSums {
  key: string | null;
  label?: string;
}

export interface UsageReport {
  from: string;
  to: string;
  groupBy: UsageGroupBy;
  scope: 'own' | 'all';
  currency: 'USD';
  groups: UsageGroup[];
  totals: UsageSums;
}

export interface WindowLimit {
  id: string;
  usedFraction: number;
  resetsAt: string | null;
}

export interface WindowReading {
  providerId: string;
  kind: string;
  who: string | null;
  userId: string | null;
  /** A `subscription` reading is one plan account's: its credential name, the name to show and the plan. */
  accountId?: string | null;
  accountLabel?: string | null;
  service?: string | null;
  limits: WindowLimit[];
}

export interface WindowsAnswer {
  at: string | null;
  alerts: number[];
  scope: 'own' | 'all';
  readings: WindowReading[];
}

export type PeriodId = '7d' | '30d' | 'month' | 'custom';
export const PERIODS: readonly PeriodId[] = ['7d', '30d', 'month', 'custom'];

export interface Period {
  id: PeriodId;
  /** `YYYY-MM-DD`, used only by `custom`. */
  from: string;
  to: string;
}

const DAY_MS = 24 * 3_600_000;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The query's `from` and `to` (date-only: `to` names a whole day and includes it) of a period, or null when a custom one is not
 * a valid range yet. Days are UTC, as the ledger groups them.
 */
export function periodRange(period: Period, now: number): { from: string; to: string } | null {
  const today = isoDay(now);
  if (period.id === '7d') {
    return { from: isoDay(now - 6 * DAY_MS), to: today };
  }
  if (period.id === '30d') {
    return { from: isoDay(now - 29 * DAY_MS), to: today };
  }
  if (period.id === 'month') {
    return { from: `${today.slice(0, 7)}-01`, to: today };
  }
  const ok = /^\d{4}-\d{2}-\d{2}$/;
  if (!ok.test(period.from) || !ok.test(period.to) || period.from > period.to) {
    return null;
  }
  return { from: period.from, to: period.to };
}

export type WindowState = 'ok' | 'warning' | 'error';

/**
 * Warning at the first alert threshold, error at the second (or at the whole window when there is only one threshold). The same
 * numbers the guard alerts at, so the bar and the notification never disagree.
 */
export function windowState(used: number, alerts: readonly number[]): WindowState {
  const sorted = [...alerts].sort((a, b) => a - b);
  const warn = sorted[0] ?? 0.8;
  const error = sorted.length > 1 ? sorted[1] : 1;
  if (used >= error) {
    return 'error';
  }
  return used >= warn ? 'warning' : 'ok';
}

export const percentOf = (fraction: number): number =>
  Math.min(100, Math.max(0, Math.round(fraction * 100)));

/**
 * When a limit resets: relative ("in 2 hours") inside the next day, else the date and time. Empty when there is no time or one that
 * is not a date.
 */
export function formatReset(iso: string | null, now: number, locale?: string): string {
  const at = iso == null ? NaN : Date.parse(iso);
  if (!Number.isFinite(at)) {
    return '';
  }
  const ahead = at - now;
  return ahead > 0 && ahead < 24 * 3_600_000
    ? formatAgo(at, locale, { now: new Date(now) })
    : formatWhen(at, locale, { now: new Date(now) });
}

export const tokenTotal = (tokens: UsageTokens): number =>
  tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;

export const cacheTotal = (tokens: UsageTokens): number => tokens.cacheRead + tokens.cacheWrite;

/** The thresholds an administrator may set: 1 to 4, each between 1 and 100 percent, each above the one before. */
export type AlertsProblem = 'empty' | 'max' | 'range' | 'order';

export function alertsProblem(percents: readonly number[]): AlertsProblem | null {
  if (percents.length === 0) {
    return 'empty';
  }
  if (percents.length > 4) {
    return 'max';
  }
  if (percents.some((p) => !Number.isFinite(p) || p < 1 || p > 100)) {
    return 'range';
  }
  return percents.every((p, i) => i === 0 || p > percents[i - 1]) ? null : 'order';
}

/** Percent fields to the tenant's fractions (`0.8`), rounded so 80 does not become 0.8000000000000002. */
export const fractionsOf = (percents: readonly number[]): number[] =>
  percents.map((p) => Math.round(p) / 100);

export const percentsOf = (fractions: readonly number[]): number[] =>
  fractions.map((f) => Math.round(f * 100));
