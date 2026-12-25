/**
 * TENANT-ONLY. The pure half of the question cards: which questions a surface shows, what a
 * password may look like, and how long a request has left. No React, no I/O.
 */
import type { TenantAsk } from '~/hooks/useTenantAsks';
import type { TranslationKeys } from '~/hooks';

/** The shape the escalation service enforces (`secret-store.mjs`): 8 to 1024 characters on one line. The field only
 * decides whether to enable its button; the service decides for real. */
export const MIN_PASSWORD_CHARS = 8;
export const MAX_PASSWORD_CHARS = 1024;

export function isPlausiblePassword(value: string): boolean {
  const chars = Array.from(value).length;
  return chars >= MIN_PASSWORD_CHARS && chars <= MAX_PASSWORD_CHARS && !/[\r\n\0]/.test(value);
}

/**
 * Which questions a surface shows:
 *   `{ profile }`  the password requests of that browser profile (the browser panel, a profile's chat card);
 *   `'unscoped'`   the tasks panel's: the questions that belong to no profile (a gate no run's panel answers), and
 *                  every password request when the deployment has no browser panel to show it in;
 *   `'all'`        everything.
 */
export type AskScope = { profile: string } | 'unscoped' | 'passwords' | 'all';

export function asksInScope(asks: TenantAsk[], scope: AskScope, browserPanel = true): TenantAsk[] {
  if (scope === 'all') {
    return asks;
  }
  if (scope === 'unscoped') {
    // Everything no other surface shows: a question of no profile, and, where the deployment has no browser panel to
    // show a profile's password request in, the password requests too (the chat's browser card also shows them).
    return asks.filter((ask) => ask.profile == null || !browserPanel);
  }
  if (scope === 'passwords') {
    return asks.filter((ask) => ask.kind === 'password');
  }
  return asks.filter((ask) => ask.profile === scope.profile);
}

/** What the service's refusal of an answer reads as. */
export const ERROR_KEY: Record<string, TranslationKeys> = {
  answered: 'com_ui_ask_gate_error_answered',
  closed: 'com_ui_ask_gate_error_answered',
  'no-ask': 'com_ui_ask_gate_error_answered',
  invalid: 'com_ui_ask_gate_error_invalid',
  unreachable: 'com_ui_ask_error_unreachable',
};

/** Whole minutes left until `expiresAt` (never below zero), or null when the date does not parse. */
export function minutesLeft(expiresAt: string, now: number): number | null {
  const at = Date.parse(expiresAt);
  if (!Number.isFinite(at)) {
    return null;
  }
  return Math.max(0, Math.ceil((at - now) / 60_000));
}

/** A request whose clock ran out reads as expired at once, without waiting for the next poll. */
export function hasLapsed(expiresAt: string, now: number): boolean {
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) && now >= at;
}
