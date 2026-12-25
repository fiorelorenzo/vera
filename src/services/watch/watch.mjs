// The semantics of a watch, with no I/O: validate a request, decide whether a page
// satisfies the condition, and turn one observation or one failure into the watch's next state
// and the alerts it owes. Modelled on OpenMuse's monitors (`apps/server/src/engine/service.ts`
// `observe` and the failure branch next to it, read, not copied): three conditions, an interval
// of 1 to 10080 minutes, an alert once per change instead of once per check, and a backoff that
// pauses the watch after repeated failures.
//
// Where it departs on purpose: a failing watch says nothing while it still retries by itself and alerts once, when it pauses, which
// is the same "say it once" rule `routine-notify` applies. Each alert carries the chat's line and the two words of its
// notification (`services/notify/notifications.mjs`).

import { createHash } from "node:crypto";
import { chatStrings } from "../../render/chat-strings.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { FetchFailure } from "./failure.mjs";

export const CONDITIONS = ["change", "contains", "price_below"];
/** 15, the floor OpenBot gives routines. A watch is a persistent outbound GET to a host a model
 * picked; one a minute for a week is a polling loop, not a watch. */
export const MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 10080;
export const DEFAULT_INTERVAL_MINUTES = 60;
/** Consecutive failed checks before a watch pauses itself. */
export const PAUSE_AFTER_FAILURES = 5;
export const MAX_BACKOFF_MINUTES = 60;
/** The English phrasebook; the engine passes the tenant's (`chatStrings(locale).watch`). */
const DEFAULT_STRINGS = chatStrings("en").watch;
/** Alert keys remembered per watch, so a retried delivery never doubles an alert. */
export const SENT_LIMIT = 50;
const TEXT_LIMIT = 1000;

const fail = (message) => ({ ok: false, error: message });

/** @returns {{ok: true, value: {title: string, url: string, condition: string, value: string, intervalMinutes: number}} | {ok: false, error: string}} */
export function parseWatchInput(raw) {
  const title = String(raw?.title ?? "").trim();
  if (!title || title.length > 160) return fail("title is required, up to 160 characters");
  const url = String(raw?.url ?? "").trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return fail("url must be an absolute http or https URL");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || url.length > 4096) return fail("url must be an absolute http or https URL");
  const condition = raw?.condition ?? "change";
  if (!CONDITIONS.includes(condition)) return fail(`condition must be one of ${CONDITIONS.join(", ")}`);
  const value = String(raw?.value ?? "").trim();
  if (value.length > 300) return fail("value is up to 300 characters");
  if (condition !== "change" && !value) return fail(`condition "${condition}" needs a value`);
  if (condition === "price_below" && !(Number.isFinite(Number(value)) && Number(value) > 0)) return fail("price_below needs a positive number as value");
  const intervalMinutes = raw?.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES;
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_INTERVAL_MINUTES || intervalMinutes > MAX_INTERVAL_MINUTES) {
    return fail(`intervalMinutes must be a whole number from ${MIN_INTERVAL_MINUTES} to ${MAX_INTERVAL_MINUTES}`);
  }
  return { ok: true, value: { title, url: parsed.href, condition, value: condition === "price_below" ? String(Number(value)) : value, intervalMinutes } };
}

export const MAX_TEXT_CHARS = 64 * 1024;

export function normalizeText(text) {
  return String(text ?? "").slice(0, MAX_TEXT_CHARS * 4).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_CHARS);
}

export const hashText = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** "1.299,00", "1,299.00", "12,99", "12.99", "1.299" -> number. The last separator is the
 * decimal point only when one or two digits follow it. */
export function parseAmount(raw) {
  const s = String(raw).replace(/[ \u00a0\u202f']/g, "");
  const last = Math.max(s.lastIndexOf("."), s.lastIndexOf(","));
  if (last === -1) return Number(s);
  const tail = s.slice(last + 1);
  const decimal = tail.length >= 1 && tail.length <= 2;
  const digits = (decimal ? s.slice(0, last) : s).replace(/[.,]/g, "");
  return Number(decimal ? `${digits}.${tail}` : digits);
}

// Every repetition is bounded: an unbounded `\d+` or group chain is quadratic over a page that is
// one long digit run (60,000 digits took 11 s before this). Groups of three digits may be
// separated by `.`, `,`, a space, NBSP (U+00A0), narrow NBSP (U+202F) or `'` (1 299,00 / 1'299.00).
const SEP = String.raw`[.,'\u0020\u00a0\u202f]`;
const NUMBER = String.raw`\d{1,3}(?:${SEP}\d{3}){1,4}(?:[.,]\d{1,2})?(?!\d)|\d{1,12}(?:[.,]\d{1,2})?(?!\d)`;
const CURRENCY = String.raw`(?:[$€£]|\b(?:USD|EUR|GBP)\b)`;
// A number must start a token: not glued to a letter, digit or separator before it.
const BEFORE = new RegExp(String.raw`(${CURRENCY})[\s\u00a0\u202f]*(${NUMBER})`, "giu");
const AFTER = new RegExp(String.raw`(?<![\p{L}\p{N}_.,'])(${NUMBER})[\s\u00a0\u202f]*(${CURRENCY})(?!\p{L})(?=([\s\u00a0\u202f]*\d)?)`, "giu");

/**
 * Every amount written next to a currency marker, before or after it. A bare number is not a
 * price. When a number sits before a marker that is itself followed by a number ("Sleeps 4 €
 * 1299", "1 €299") the marker belongs to the second number, so the first counts only when it is
 * written as an amount (has decimals, "12,99 € 15,00 €"). Every price on the page counts, not
 * only the main one.
 */
function pricesIn(text) {
  const prices = [];
  for (const m of text.matchAll(BEFORE)) prices.push({ amount: parseAmount(m[2]), currency: m[1] });
  for (const m of text.matchAll(AFTER)) {
    const claimed = m[3] !== undefined;
    if (claimed && !/[.,]\d{1,2}$/.test(m[1])) continue;
    prices.push({ amount: parseAmount(m[1]), currency: m[2] });
  }
  return prices.filter((price) => Number.isFinite(price.amount));
}

export const findPrices = (text) => pricesIn(text).map((price) => price.amount);

export function conditionMatched(watch, text, previousHash) {
  const current = hashText(text);
  if (watch.condition === "change") return Boolean(previousHash) && previousHash !== current;
  if (watch.condition === "contains") return text.toLowerCase().includes(watch.value.toLowerCase());
  const threshold = Number(watch.value);
  return findPrices(text).some((p) => p < threshold);
}

export function newWatch(input, { id, now }) {
  return {
    id,
    ...input,
    status: "active",
    createdAt: now.toISOString(),
    nextCheckAt: now.toISOString(),
    checks: 0,
    lastCheckedAt: null,
    lastHash: null,
    lastValue: null,
    matched: false,
    failures: 0,
    failureStreak: 0,
    error: null,
    sent: [],
    pending: [],
  };
}

function owe(watch, key, title, body, notification) {
  if (watch.sent.includes(key) || watch.pending.some((a) => a.key === key)) return;
  watch.pending.push({ key, title, body, notification });
}

/**
 * One successful observation. Returns a new watch; never mutates its argument.
 * `change` alerts on every new content (keyed by check number, so A to B to A to B alerts each
 * time, and a delivery that is retried never doubles); `contains` and `price_below` alert when the
 * condition becomes true and again only after it has been false in between.
 */
export function applyObservation(watch, { text }, now, strings = DEFAULT_STRINGS, words = notificationsIn("en")) {
  const flat = normalizeText(text);
  const current = hashText(flat);
  const matched = conditionMatched(watch, flat, watch.lastHash);
  const next = structuredClone(watch);
  const notify = matched && (watch.condition === "change" || !watch.matched);
  if (notify) {
    // The alert states the rule that matched and never quotes the page: it is posted as an
    // assistant message the next model turn reads as its own, and a page can say anything.
    // The only page-derived content is a number we parsed ourselves; the URL is the owner's
    // `watch.url`, never the post-redirect one, which the watched host chooses.
    let lead;
    let said;
    const { title, value } = watch;
    if (watch.condition === "change") {
      lead = strings.changed(watch.url);
      said = words.watchChanged({ title });
    } else if (watch.condition === "contains") {
      lead = strings.contains(watch.url, value);
      said = words.watchContains({ title, value });
    } else {
      const lowest = pricesIn(flat).filter((price) => price.amount < Number(value)).reduce((a, b) => (b.amount < a.amount ? b : a));
      lead = strings.priceBelow(lowest.amount, value, watch.url);
      said = words.watchPrice({ title, price: lowest.amount, limit: Number(value), currency: lowest.currency });
    }
    owe(next, `watch:${watch.id}:${watch.checks + 1}`, title, lead, said);
  }
  Object.assign(next, {
    checks: watch.checks + 1,
    lastCheckedAt: now.toISOString(),
    lastHash: current,
    lastValue: flat.slice(0, TEXT_LIMIT),
    matched,
    failures: 0,
    error: null,
    nextCheckAt: new Date(now.getTime() + watch.intervalMinutes * 60_000).toISOString(),
  });
  return next;
}

/** The fixed sentence for a failure, in the phrasebook's language; the fetcher's own message is
 * kept on the watch (`watch.error`) for `watch_list` and never reaches an alert. */
function failureSentence(error, strings) {
  if (!(error instanceof FetchFailure)) return strings.failure.unknown;
  if (error.kind === "http") return error.status === undefined ? strings.failure.unknown : strings.failure.http(error.status);
  return strings.failure[error.kind] ?? strings.failure.unknown;
}

/** One failed check: back off 2^n minutes (capped), pause at the fifth in a row. */
export function applyFailure(watch, error, now, strings = DEFAULT_STRINGS, words = notificationsIn("en")) {
  const next = structuredClone(watch);
  // Only a classified failure's own fixed sentence is used; anything else is not forwarded.
  const stored = error instanceof FetchFailure ? error.message : "the check failed";
  const detail = failureSentence(error, strings);
  const failures = watch.failures + 1;
  const streak = watch.failureStreak + (failures === 1 ? 1 : 0);
  const paused = failures >= PAUSE_AFTER_FAILURES;
  Object.assign(next, {
    failures,
    failureStreak: streak,
    error: stored,
    status: paused ? "paused" : "active",
    nextCheckAt: new Date(now.getTime() + Math.min(MAX_BACKOFF_MINUTES, 2 ** failures) * 60_000).toISOString(),
  });
  if (paused) owe(next, `watch-error:${watch.id}:${streak}:paused`, watch.title, strings.paused(failures, watch.url, detail), words.watchStopped({ title: watch.title }));
  return next;
}

/** Records one delivered alert and drops it from the queue. */
export function markSent(watch, key) {
  const next = structuredClone(watch);
  next.pending = next.pending.filter((a) => a.key !== key);
  next.sent = [...next.sent, key].slice(-SENT_LIMIT);
  return next;
}

/** Resuming restarts the failure count, as pausing it by hand does not. */
export function resume(watch, now) {
  const next = structuredClone(watch);
  Object.assign(next, { status: "active", failures: 0, error: null, nextCheckAt: now.toISOString() });
  return next;
}

export const isDue = (watch, now) => watch.status === "active" && new Date(watch.nextCheckAt) <= now;
