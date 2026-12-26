import type { Service } from '../models/kinds';
import { isService } from '../models/kinds';
import type { Account, AccountState, AccountsAnswer } from './types';

/**
 * The Accounts area's pure logic: how the list is ordered, what a pasted sign-in address must look like before it is sent, which plans
 * a person may add, and the thresholds a window bar is drawn against. No React, so every rule is unit tested; the Settings service
 * judges everything again and its refusal is shown in its own words.
 */

/** The two thresholds the host's guard alerts at by default (`docs/develop/usage.md`); the list is not given the tenant's own. */
export const ACCOUNT_ALERTS: readonly number[] = [0.8, 0.95];

const STATE_ORDER: Record<AccountState, number> = { ok: 0, expired: 1, error: 2, disabled: 3 };

/** The person's own accounts first, then by plan, then by state (a working one before a broken one), then by name. */
export function sortAccounts(accounts: readonly Account[]): Account[] {
  return [...accounts].sort(
    (a, b) =>
      Number(b.mine) - Number(a.mine) ||
      a.service.localeCompare(b.service) ||
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      accountName(a).localeCompare(accountName(b)),
  );
}

/** What an account is called: the name the administrator gave it, else its own label, else its email. */
export const accountName = (account: Pick<Account, 'name' | 'label' | 'email'>): string => {
  const given = account.name?.trim() ?? '';
  if (given !== '') return given;
  return account.label.trim() !== '' ? account.label : (account.email ?? '');
};

/** Whether the list has an account of someone else's (an administrator's view), which is when each row names its owner. */
export const hasOthers = (answer: Pick<AccountsAnswer, 'accounts'> | undefined): boolean =>
  answer?.accounts.some((account) => !account.mine) === true;

/** The plans a `subscription` provider of the person's role offers, from the model choices the head sent. */
export function offeredServices(
  choices: ReadonlyArray<{ kind: string; service?: string }> | undefined,
): Service[] {
  const found = new Set<Service>();
  for (const choice of choices ?? []) {
    if (choice.kind === 'subscription' && isService(choice.service)) found.add(choice.service);
  }
  return [...found];
}

export type RedirectProblem = 'malformed' | 'nocode' | 'state';

const MAX_ADDRESS = 4096;

/**
 * What a pasted address must be before it is sent: an address (the page that did not load, with its `?code=...&state=...`) that
 * carries a code, or the provider's refusal, and the `state` of this very sign-in when it has one. `null` is fine, or nothing typed yet.
 */
export function redirectProblem(text: string, state: string): RedirectProblem | null {
  const typed = text.trim();
  if (typed === '') return null;
  let address: URL;
  try {
    address = new URL(typed);
  } catch {
    return 'malformed';
  }
  if (typed.length > MAX_ADDRESS || !/^https?:$/.test(address.protocol)) return 'malformed';
  if (!address.searchParams.has('code') && !address.searchParams.has('error')) return 'nocode';
  const given = address.searchParams.get('state');
  return given !== null && given !== state ? 'state' : null;
}

/** Whether the address can be sent now. */
export const canConnect = (text: string, state: string): boolean =>
  text.trim() !== '' && redirectProblem(text, state) === null;

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

/** Whether `text` can be given an account: an email address (the service judges it again). */
export const isEmail = (text: string): boolean => EMAIL.test(text);

/** Whether two lists of people hold the same people, whatever the order. */
export const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item) => b.includes(item));

/**
 * What an account's row says about who spends it. An administrator sees whom it is given to (a service by its name, never its raw
 * `service:<id>`, a role as its name); a person sees that it is theirs (they connected it) or given to them; `null` when there is
 * nothing to say. Which models each one has is the Models area's to say, not this line's.
 */
export function holdersText(
  account: Pick<Account, 'mine' | 'given' | 'grants'>,
  nameOf: (who: string) => string = (who) => who,
): { key: 'yours' | 'given' | 'holders' | 'nobody'; names?: string } | null {
  if (account.grants !== undefined) {
    return account.grants.length === 0
      ? { key: 'nobody' }
      : { key: 'holders', names: account.grants.map((grant) => nameOf(grant.who)).join(', ') };
  }
  if (account.mine) return { key: 'yours' };
  return account.given ? { key: 'given' } : null;
}

/**
 * The accounts of one plan the person may spend, earliest added first: the ones the switch is about. A person with fewer than two has no
 * choice to make and is shown nothing.
 */
export function heldOf(accounts: readonly Account[], service: Service): Account[] {
  return accounts
    .filter((account) => account.given && account.service === service)
    .sort((a, b) => String(a.addedAt).localeCompare(String(b.addedAt)) || a.id.localeCompare(b.id));
}

/**
 * The account a person who turned the switch off stays on, as the service will pick it: the one they chose, else the earliest-added
 * working one. `null` is "none": the chosen account is gone or not theirs any more (the service then sends nothing, so the page says so).
 */
export function stayingOn(held: readonly Account[], chosen: string | null): Account | null {
  if (chosen !== null) return held.find((account) => account.id === chosen) ?? null;
  return held.find((account) => account.state === 'ok') ?? null;
}
