import type { TranslationKeys } from '~/hooks';
import { currentValue } from '../ops';
import type { Staged } from '../ops';
import type { Account, AccountsAnswer } from '../accounts/types';
import type { ModelJob, Path } from '../types';
import { SERVICE_IDS, isService } from './kinds';
import type { Service, ServiceId } from './kinds';
import { modelGroups, providersOf, splitRef } from './ops';
import type { ModelGroup } from './ops';

/**
 * The internal services' pure rules: the jobs that run with no person at the keyboard, each with a model of its own
 * (`models.services.<id>.model`), who pays for each, and which models each may be given. Copied from `src/providers/model-providers.mjs`
 * (`SERVICE_IDS`, `ACCOUNT_SERVICE_IDS`, `NATIVE_SEARCH_KINDS`); the Settings service judges every change again and its refusal is shown
 * in its own words. No React, so each rule is unit tested.
 */

type Config = Record<string, any>;

/**
 * The services that hold subscription accounts like a person does (`service:<id>` in an account's holders). `titles` is not one: a
 * title is made inside a person's turn, so that person pays for it.
 */
export const ACCOUNT_SERVICE_IDS = ['skills', 'research'] as const;
export type AccountServiceId = (typeof ACCOUNT_SERVICE_IDS)[number];

/**
 * Whom an account can be given to besides a person and a service of the table above: the memory role (`service:memory`). It has no row of its
 * own here (its model is the memory model of the Models table), but Hindsight extracts with an account given to it.
 */
export type HolderId = AccountServiceId | 'memory';

/** Whether a service can hold an account at all (titles cannot): the rows that offer Manage. */
export const holdsAccounts = (id: ServiceId): id is AccountServiceId =>
  (ACCOUNT_SERVICE_IDS as readonly string[]).includes(id);

export const SERVICE_NAME: Record<ServiceId, TranslationKeys> = {
  skills: 'com_tenant_settings_services_name_skills',
  research: 'com_tenant_settings_services_name_research',
  titles: 'com_tenant_settings_services_name_titles',
  quickPrompts: 'com_tenant_settings_services_name_quickPrompts',
  cards: 'com_tenant_settings_services_name_cards',
};

export const SERVICE_HELP: Record<ServiceId, TranslationKeys> = {
  skills: 'com_tenant_settings_services_help_skills',
  research: 'com_tenant_settings_services_help_research',
  titles: 'com_tenant_settings_services_help_titles',
  quickPrompts: 'com_tenant_settings_services_help_quickPrompts',
  cards: 'com_tenant_settings_services_help_cards',
};

/** A job beside the voices as a use of a model reads in a list ("Vera, the titles"). */
export const SERVICE_USE: Record<ServiceId | 'summaries', TranslationKeys> = {
  summaries: 'com_tenant_settings_services_use_summaries',
  skills: 'com_tenant_settings_services_use_skills',
  research: 'com_tenant_settings_services_use_research',
  titles: 'com_tenant_settings_services_use_titles',
  quickPrompts: 'com_tenant_settings_services_use_quickPrompts',
  cards: 'com_tenant_settings_services_use_cards',
};

/** A holder as a use reads in a name: the services by their names, and the memory role. */
export const HOLDER_NAME: Record<HolderId, TranslationKeys> = {
  skills: SERVICE_NAME.skills,
  research: SERVICE_NAME.research,
  memory: 'com_tenant_settings_services_name_memory',
};

/** The provider kinds whose own search tool the research service can call (a plan counts, through the proxy). */
export const NATIVE_SEARCH_KINDS: readonly string[] = [
  'anthropic',
  'openai',
  'google',
  'subscription',
];

// ---- holders ------------------------------------------------------------------------------------------------------

export const SERVICE_HOLDER_PREFIX = 'service:';

/** The holder string of a service in an account's holders list, next to the people's emails. */
export const serviceHolder = (id: AccountServiceId): string => `${SERVICE_HOLDER_PREFIX}${id}`;

/** The service a holder string names, or null when it is a person's email (or names no service that can hold an account). */
export function serviceOfHolder(holder: unknown): HolderId | null {
  if (typeof holder !== 'string' || !holder.startsWith(SERVICE_HOLDER_PREFIX)) return null;
  const id = holder.slice(SERVICE_HOLDER_PREFIX.length);
  return (Object.keys(HOLDER_NAME) as string[]).includes(id) ? (id as HolderId) : null;
}

/** A holders list split into the people (emails) and the services it names, each in the order given. */
export function splitHolders(holders: readonly string[]): {
  people: string[];
  services: string[];
} {
  const people: string[] = [];
  const services: string[] = [];
  for (const holder of holders) {
    if (holder.startsWith(SERVICE_HOLDER_PREFIX)) services.push(holder);
    else people.push(holder);
  }
  return { people, services };
}

/**
 * A holder as a person reads it: a service by its name, never `service:research`; anyone else as the email they are. A `service:` string
 * naming no service this version knows reads as itself, so it stays visible and removable.
 */
export function holderName(holder: string, nameOf: (id: HolderId) => string): string {
  const id = serviceOfHolder(holder);
  return id === null ? holder : nameOf(id);
}

// ---- the model of a service ---------------------------------------------------------------------------------------

export const serviceModelPath = (id: ServiceId): Path => ['models', 'services', id, 'model'];

/** The model the file chooses for a service now, staged edits read over it; undefined when it chooses none. */
export function serviceModel(config: Config, staged: Staged, id: ServiceId): string | undefined {
  const value = currentValue(config, staged, serviceModelPath(id));
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export const jobOf = (jobs: readonly ModelJob[] | undefined, id: string): ModelJob | undefined =>
  jobs?.find((job) => job.id === id);

/**
 * What a service runs on while the file chooses no model for it: the title model being chosen, for the cards and quick prompts it writes,
 * else Vera's default. Undefined when the job's feature is off, or no listed model can do it.
 */
export function defaultModel(
  config: Config,
  staged: Staged,
  id: ServiceId,
  jobs: readonly ModelJob[] | undefined,
): string | undefined {
  if (id === 'quickPrompts' || id === 'cards') {
    const titles = serviceModel(config, staged, 'titles');
    if (titles !== undefined) return titles;
  }
  const job = jobOf(jobs, id);
  if (job === undefined || job.inactive !== undefined) return undefined;
  return job.fallback ?? undefined;
}

// ---- which models a service may be given --------------------------------------------------------------------------

/**
 * The models offered to a service, from the providers' lists (`catalog`, grouped by provider): every model for a service that only
 * needs to answer, for research only a provider whose own web search tool the service can call, and A
 * provider left with no model is dropped.
 */
export function serviceCandidates(id: ServiceId, catalog: readonly ModelGroup[]): ModelGroup[] {
  return catalog.filter(
    (group) =>
      group.models.length > 0 &&
      (id !== 'research' || NATIVE_SEARCH_KINDS.includes(String(group.provider.kind))),
  );
}

/** Whether `ref` is a model the service may be given. */
export const isCandidate = (
  id: ServiceId,
  catalog: readonly ModelGroup[],
  ref: string | undefined,
): boolean =>
  ref !== undefined &&
  serviceCandidates(id, catalog).some((group) => group.models.some((model) => model.ref === ref));

// ---- who pays -----------------------------------------------------------------------------------------------------

/**
 * Who pays for a service's calls:
 * - `off`: it has no model (its feature is off, or no listed model can do it), so it does not run;
 * - `person`: titles, made inside a person's turn, are paid by the person whose chat it is, whatever the model;
 * - `key`: the model's provider's own key;
 * - `accounts`: the plan accounts given to this service (a model on a subscription provider);
 * - `no_account`: a model on a subscription provider and no account given to it: it stops until one is;
 * - `unknown`: accounts not read yet, the proxy is not up, or the caller cannot see who holds what.
 */
export type Payer =
  | { kind: 'off' }
  | { kind: 'person' }
  | { kind: 'key'; provider: string }
  | { kind: 'accounts'; plan: Service; accounts: Account[] }
  | { kind: 'no_account'; plan: Service }
  | { kind: 'unknown'; plan: Service };

/** The accounts of `plan` that are given to service `id`. */
export const accountsOfService = (
  accounts: readonly Account[],
  plan: Service,
  id: AccountServiceId,
): Account[] =>
  accounts.filter(
    (account) =>
      account.service === plan &&
      account.grants?.some((grant) => grant.who === serviceHolder(id)) === true,
  );

export function payerOf(
  config: Config,
  staged: Staged,
  id: ServiceId,
  accounts: AccountsAnswer | undefined,
  jobs?: readonly ModelJob[],
): Payer {
  const ref = serviceModel(config, staged, id) ?? defaultModel(config, staged, id, jobs);
  if (ref === undefined) return { kind: 'off' };
  if (id === 'titles') return { kind: 'person' };
  const parts = splitRef(ref);
  const provider = providersOf(config).find((p) => String(p.id) === parts?.providerId);
  if (provider?.kind !== 'subscription') {
    return {
      kind: 'key',
      provider: provider ? String(provider.label) : (parts?.providerId ?? ref),
    };
  }
  // Quick prompts and cards on a plan spend each person's own account, as a title does, so no account is given to the service.
  if ((id === 'quickPrompts' || id === 'cards') && provider?.kind === 'subscription') {
    return { kind: 'person' };
  }
  const plan: Service = isService(provider.service) ? provider.service : 'claude';
  // Only an administrator's answer says who holds an account, and only a proxy that answers can have one spent.
  if (accounts?.proxy.state !== 'up' || accounts.people === undefined) {
    return { kind: 'unknown', plan };
  }
  const given = accountsOfService(accounts.accounts, plan, id as AccountServiceId);
  return given.length > 0
    ? { kind: 'accounts', plan, accounts: given }
    : { kind: 'no_account', plan };
}

// ---- the rows -----------------------------------------------------------------------------------------------------

export type ServiceRow = {
  id: ServiceId;
  /** The model the file chooses now, staged edits included. */
  ref: string | undefined;
  /** What Vera picks while it chooses none; null when no listed model can do the job, undefined when the service listed no jobs. */
  fallback: string | null | undefined;
  /** The models it may be given. */
  candidates: ModelGroup[];
  payer: Payer;
};

/** One row per service, in the order of `SERVICE_IDS`. */
export function serviceRows(
  config: Config,
  staged: Staged,
  accounts: AccountsAnswer | undefined,
  jobs?: readonly ModelJob[],
): ServiceRow[] {
  const catalog = modelGroups(providersOf(config));
  return SERVICE_IDS.map((id) => ({
    id,
    ref: serviceModel(config, staged, id),
    fallback: defaultModel(config, staged, id, jobs) ?? jobOf(jobs, id)?.fallback,
    candidates: serviceCandidates(id, catalog),
    payer: payerOf(config, staged, id, accounts, jobs),
  }));
}
