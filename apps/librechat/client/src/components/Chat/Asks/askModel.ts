/**
 * TENANT-ONLY. The pure half of the question cards: which questions a surface shows, what a
 * password may look like, and how long a request has left. No React, no I/O.
 */
import type { PasswordAsk, TenantAsk } from '~/hooks/useTenantAsks';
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
 * Which password requests a surface draws as cards: `{ profile }` those of that browser profile (the browser panel, a profile's
 * chat card), `'passwords'` all of them. A gate is never a card: it is a row (`questionRows.ts`).
 */
export type AskScope = { profile: string } | 'passwords';

export function asksInScope(asks: TenantAsk[], scope: AskScope): PasswordAsk[] {
  return asks.filter(
    (ask): ask is PasswordAsk =>
      ask.kind === 'password' && (scope === 'passwords' || ask.profile === scope.profile),
  );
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
