// The limit windows of every provider and the once-per-window alert rule. Pure: no I/O.
//
// One shape for every provider kind:
//
//   { providerId, kind, who, userId, limits: [{ id: '5h' | '7d' | 'budget' | <the source's own id>, usedFraction, resetsAt }] }
//   (a subscription reading adds `accountId`, `accountLabel` and `service`)
//
//   subscription  one reading per signed-in ACCOUNT of the subscription proxy (`who` and `userId` are its owner, `accountId` its credential
//                 name, `accountLabel` what the person calls it, `service` claude or codex): a person with two accounts has two readings;
//   api-key       the `spend.perUser` allowance as used / limit over its refill interval, from the ledger, one reading per
//                 person (`providerId: "spend"`: the allowance is per person across every pay-per-use provider, not per provider).
//
// A reading never stops anything: it is what the head draws as bars and what the guard compares with
// `spend.alerts`.
import { DEFAULT_SPEND_ALERTS } from "../tenant/tenant.mjs";
import { normalizeEmail, ownerEmail, rolesOf } from "../tenant/capabilities.mjs";
import { ownerUserIdOf } from "../tenant/scope.mjs";
import { subscriptionProviders } from "./model-providers.mjs";

export const BUDGET_PROVIDER_ID = "spend";
export const BUDGET_KIND = "api-key";
const CREDITS_PER_USD = 1e6;
const UNIT_MS = { seconds: 1000, minutes: 60_000, hours: 3_600_000, days: 86_400_000, weeks: 604_800_000 };

/** The id a window goes by: `anthropic:5h`, `primary_5h`, `five_hour` -> `5h`; weekly ones -> `7d`; anything else as the source named it. */
export function windowId(raw) {
  const id = String(raw ?? "").toLowerCase();
  // A weekly window of one model family (`anthropic:7d:fable`) is its own limit: `7d:fable`, never the plain weekly one.
  const family = /(?:^|:)(?:7d|weekly):([^:]+)$/.exec(id);
  if (family) return `7d:${family[1]}`;
  if (/(?:^|:)extra$/.test(id)) return "extra";
  if (/(^|[^a-z0-9])(5h|5_h|five[_-]?hours?|5[_-]?hours?)([^a-z0-9]|$)/.test(id) || /primary/.test(id)) return "5h";
  if (/(^|[^a-z0-9])(7d|7_d|week|weekly|seven[_-]?days?|7[_-]?days?)([^a-z0-9]|$)/.test(id) || /secondary/.test(id)) return "7d";
  if (id === "budget") return "budget";
  return String(raw);
}

const clamp01 = (value) => Math.min(1, Math.max(0, value));

/** Background work waits while a plan's window is used above this share of it: what is left is the person's chat. A chat never waits. */
export const BACKGROUND_WINDOW_LIMIT = 0.8;

/**
 * Why background work may not spend an account now, from its windows as the proxy reads them (`[{ utilization, resetsAt }]`): `null` when none
 * is above `BACKGROUND_WINDOW_LIMIT`, else `{ resetsAt }`, the latest reset of those that are (null when none names a time). A window whose
 * reset has passed is a new one, and a reading that could not be made holds nothing.
 */
export function backgroundHold(windows, now = Date.now()) {
  const over = windows.filter((window) => window.utilization > BACKGROUND_WINDOW_LIMIT && !(Date.parse(window.resetsAt) <= now));
  if (over.length === 0) return null;
  return { resetsAt: over.map((window) => window.resetsAt).filter(Boolean).sort().at(-1) ?? null };
}

/** One limit of a reading, or null when the source did not give a usable fraction. */
export function limitOf(raw) {
  if (typeof raw?.usedFraction !== "number" || !Number.isFinite(raw.usedFraction)) return null;
  const at = typeof raw.resetsAt === "string" ? Date.parse(raw.resetsAt) : Number.NaN;
  return { id: windowId(raw.id), usedFraction: clamp01(raw.usedFraction), resetsAt: Number.isNaN(at) ? null : new Date(at).toISOString() };
}

const limitsOf = (list) => (Array.isArray(list) ? list.map(limitOf).filter(Boolean) : []);

/**
 * The provider id a service's readings carry: the first `subscription` provider of that service, else the service's own name (an account
 * the tenant has no provider for yet is still measured).
 */
export const subscriptionProviderId = (tenant, service) => subscriptionProviders(tenant ?? { models: { providers: [] } }).find((provider) => provider.service === service)?.id ?? service;

/**
 * One account of the subscription proxy as a reading. `owner` is `{ id, email }` (the person whose it is), `windows` the proxy client's
 * `[{ id, utilization 0..1, resetsAt }]`.
 */
export function subscriptionReading({ providerId, service, owner, accountId, accountLabel, windows }) {
  const limits = limitsOf((windows ?? []).map((window) => ({ id: window.id, usedFraction: window.utilization, resetsAt: window.resetsAt })));
  return { providerId, kind: "subscription", who: owner?.email ?? null, userId: owner?.id ?? null, accountId, accountLabel, service, limits };
}

/**
 * The refill period `[start, end)` that contains `now`. Periods are anchored at the epoch (seconds to weeks) or at January of year 1970
 * (months, calendar months in UTC), so the window an alert belongs to is a plain function of the date and needs no state of the head's
 * balance records.
 */
export function budgetWindow(interval, now = Date.now()) {
  const { value, unit } = interval;
  if (unit === "months") {
    const at = new Date(now);
    const index = (at.getUTCFullYear() - 1970) * 12 + at.getUTCMonth();
    const first = Math.floor(index / value) * value;
    const edge = (i) => Date.UTC(1970 + Math.floor(i / 12), i % 12, 1);
    return { start: new Date(edge(first)), end: new Date(edge(first + value)) };
  }
  const length = value * UNIT_MS[unit];
  const start = Math.floor(now / length) * length;
  return { start: new Date(start), end: new Date(start + length) };
}

/** The allowance of one person per interval in US dollars: `spend.perUser.refill` credits, a million to the dollar. */
export const allowanceUsd = (spend) => spend.perUser.refill / CREDITS_PER_USD;

/**
 * The budget readings: one per person who has spent, `usedFraction` = what a pay-per-use provider billed this period / the allowance.
 * `spentByUser` is `[{ userId, costUsd }]` of the rows in `budgetWindow`; `people` is `[{ userId, email }]`.
 * Nothing when the tenant has no `spend.perUser`.
 */
export function budgetReadings({ spend, spentByUser, people = [], now = Date.now() }) {
  if (!spend?.perUser) return [];
  const { end } = budgetWindow(spend.perUser.interval, now);
  const allowance = allowanceUsd(spend);
  return (spentByUser ?? []).map(({ userId, costUsd }) => {
    const person = people.find((p) => p.userId === userId);
    return {
      providerId: BUDGET_PROVIDER_ID,
      kind: BUDGET_KIND,
      who: person?.email ?? null,
      userId: userId ?? null,
      limits: [{ id: "budget", usedFraction: clamp01(costUsd / allowance), resetsAt: end.toISOString() }],
    };
  });
}

/** The thresholds the guard compares with: `spend.alerts`, else 80% and 95%. */
export const alertsOf = (tenant) => [...(tenant?.spend?.alerts ?? DEFAULT_SPEND_ALERTS)];

/**
 * The persons the host can name: `[{ userId, email }]`, those of `inbox.senders`, the owner by `access.ownerUserId` (whose address is the owner's where a
 * sender does not name it, as a fresh installation's did not) and `devices`, the people who subscribed one (`devicePeople`, `librechat-say.mjs`).
 */
export function peopleOf(tenant, devices = []) {
  const seen = new Map();
  for (const sender of tenant?.inbox?.senders ?? []) {
    if (sender.userId && !seen.has(sender.userId)) seen.set(sender.userId, { userId: sender.userId, email: normalizeEmail(sender.email) || null });
  }
  const ownerId = ownerUserIdOf(tenant);
  if (ownerId && !seen.get(ownerId)?.email) seen.set(ownerId, { userId: ownerId, email: ownerEmail(tenant) });
  for (const device of devices) if (!seen.get(device.userId)?.email) seen.set(device.userId, device);
  return [...seen.values()];
}

/** The user ids an alert about `reading` goes to: an account's owner alone (nobody is told about an account that has none), else `adminRecipients`. */
export function recipientsOf(tenant, reading, devices = []) {
  if (reading.kind !== "subscription") return adminRecipients(tenant, devices);
  return reading.userId ? [reading.userId] : [];
}

/** The user ids a budget alert goes to: the administrators among the people. */
export function adminRecipients(tenant, devices = []) {
  const people = peopleOf(tenant, devices);
  return people.filter((p) => p.email && rolesOf(tenant, p.email).kind === "admin").map((p) => p.userId);
}

const ROUND_MS = 5 * 60_000;
/** A window's identity: its reset time, rounded to five minutes (a source's reset jitters by seconds), or `null` when it names none. */
const windowKeyOf = (resetsAt) => (resetsAt ? String(Math.round(Date.parse(resetsAt) / ROUND_MS)) : null);

/** The key of one window of one reading in the state file. */
export const stateKey = (reading, limit) => [reading.providerId, reading.userId ?? reading.who ?? "-", ...(reading.accountId ? [reading.accountId] : []), limit.id].join("|");

/**
 * Which alerts to send now and the state to keep. `state` is `{ [stateKey]: { window: string|null, sent: number[] } }`.
 *
 *   - A threshold fires at most once per window. When one reading crosses several at once (0.5 to 0.97 with 0.8 and 0.95), ONE alert
 *     goes, for the highest, and every threshold it passed is remembered as sent.
 *   - A new window begins when the reset time moved to another one. A window with no reset time begins again when the use falls
 *     below the lowest threshold.
 *   - A reading with no limits, or a limit whose state is not in `readings`, leaves its state alone (a failed read forgets nothing).
 *
 * @returns {{ alerts: Array<{ reading: object, limit: object, threshold: number, key: string }>, state: object }}
 */
export function planAlerts({ readings, state = {}, thresholds }) {
  const sorted = [...thresholds].sort((a, b) => a - b);
  const next = { ...state };
  const alerts = [];
  for (const reading of readings) {
    for (const limit of reading.limits) {
      const key = stateKey(reading, limit);
      const window = windowKeyOf(limit.resetsAt);
      let entry = next[key];
      const fresh = !entry || (window !== null ? entry.window !== window : entry.window !== null || limit.usedFraction < sorted[0]);
      if (fresh) entry = { window, sent: [] };
      const crossed = sorted.filter((t) => limit.usedFraction >= t);
      const unsent = crossed.filter((t) => !entry.sent.includes(t));
      if (unsent.length > 0) {
        const threshold = unsent[unsent.length - 1];
        alerts.push({ reading, limit, threshold, key });
        entry = { window, sent: [...entry.sent, ...unsent] };
      }
      next[key] = entry;
    }
  }
  return { alerts, state: next };
}
