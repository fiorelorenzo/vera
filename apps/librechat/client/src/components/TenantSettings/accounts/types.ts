import type { Service } from '../models/kinds';

/**
 * What `GET /api/tenant/accounts` answers (the Settings service's `/v1/accounts`, `docs/develop/servers/settings.md`): the Claude and ChatGPT
 * plan accounts the caller may see, from the subscription proxy. The head draws it and decides nothing: a member gets their own
 * accounts, an administrator everyone's. No token and no routing prefix is ever in it.
 */
export type AccountState = 'ok' | 'expired' | 'disabled' | 'error';

export type AccountWindow = {
  /** `5h` or `7d`. */
  id: string;
  label: string;
  /** 0 to 1. */
  utilization: number;
  resetsAt: string | null;
};

/**
 * One line of who uses an account and with which models (`src/providers/model-grants.mjs`): `who` is a person's lowercase email,
 * `role:<name>` (`role:member` is everyone in no declared role) or `service:<id>`; `models` is `['*']` (every model) or the ids the
 * account's provider lists, never references.
 */
export type Grant = { who: string; models: string[] };

export type Account = {
  /** The proxy's credential name: what a removal names. */
  id: string;
  service: Service;
  label: string;
  /** The name the administrator gave it ("Claude di Seaview"), or null. */
  name: string | null;
  email: string | null;
  state: AccountState;
  addedAt: string | null;
  /** The signed-in person connected it (so they may remove it). */
  mine: boolean;
  /** It is given to the signed-in person: their turns may spend it. */
  given: boolean;
  /** Who connected it: their email as `name`; null for a person who did not, and for an account nobody connected yet. */
  owner: { id: string; name: string } | null;
  /** Who uses it and with which models. Only an administrator's answer has it. */
  grants?: Grant[];
  windows: AccountWindow[];
};

export type ProxyState = 'up' | 'down' | 'off';

/** A provider the person may bring their own API key for (`own-keys.mjs`, `view`). */
export type KeyProvider = { provider: string; label: string; kind: string };

/** A key of the person's own. `off`: stored and not spent, for the `reason`. The key itself is never sent back. */
export type OwnKey = KeyProvider & {
  state: 'ok' | 'off';
  reason?: 'permission' | 'changed';
  addedAt: string;
};

export type AccountsAnswer = {
  proxy: { state: ProxyState };
  /** The plans the caller has a working account for. */
  services: Service[];
  accounts: Account[];
  /** The people an administrator can give an account to (emails). Only an administrator's answer has it. */
  people?: string[];
  /** The internal services an account can be given to, as holder strings (`service:research`). Only an administrator's answer has it. */
  serviceHolders?: string[];
  /** The roles an account can be given to, by name (`member` included). Only an administrator's answer has it. */
  roles?: string[];
  /** Whose own memory waits for want of an account or key of theirs that can do it (emails). Only an administrator's answer has it, with memory on. */
  memoryWaiting?: string[];
  /** The person's own API keys and what they may add. `holders`, who else has one (emails), is in an administrator's answer only. */
  keys?: { offered: KeyProvider[]; mine: OwnKey[]; holders?: string[] };
};

export type SignInStart = { state: string; url: string; expiresIn: number };

/**
 * `confirm`: the sign-in reached an account someone else holds. It was left as it was; `account` says whom it is given to and
 * `canShare` whether the person may add themselves to its holders instead of taking it. `cancelled` is "keep it as it was".
 */
export type SignInStatus = {
  status: 'wait' | 'ok' | 'error' | 'confirm' | 'cancelled';
  error?: string;
  /** A machine reason the client words itself; `expired` is a sign-in window that passed. `error` stays the fallback text. */
  code?: 'expired';
  accountId?: string;
  account?: { label: string; holders: string[] };
  canShare?: boolean;
};

export type SignInChoice = 'move' | 'share' | 'keep';

/**
 * `GET /api/tenant/accounts/preferences` (the Settings service's `/v1/accounts/preferences`): per plan, whether a limit on one of the
 * caller's accounts moves their turns to another (`autoSwitch`) and, when it does not, the account they stay on (`account`; null is the
 * earliest-added usable one they hold). The caller's own, never anyone else's.
 */
export type SwitchPreference = { autoSwitch: boolean; account: string | null };
export type SwitchPreferences = { preferences: Record<Service, SwitchPreference> };
export type SwitchChange = { service: Service; autoSwitch?: boolean; account?: string | null };
