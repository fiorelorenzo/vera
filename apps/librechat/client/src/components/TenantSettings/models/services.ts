import type { TranslationKeys } from '~/hooks';
import { currentValue, pathKey, valueAt } from '../ops';
import type { Staged } from '../ops';
import type { Account, AccountsAnswer } from '../accounts/types';
import type { Path } from '../types';
import { SERVICE_IDS, isService } from './kinds';
import type { Service, ServiceId } from './kinds';
import { modelGroups, providersOf, splitRef } from './ops';
import type { ModelGroup } from './ops';

/**
 * The internal services' pure rules (LOR-698): the jobs that run with no person at the keyboard, each with a model of its own
 * (`models.services.<id>.model`), who pays for each, and which models each may be given. Copied from `packages/core/model-providers.mjs`
 * (`SERVICE_IDS`, `ACCOUNT_SERVICE_IDS`, `NATIVE_SEARCH_KINDS`); the Settings service judges every change again and its refusal is shown
 * in its own words. No React, so each rule is unit tested.
 */

type Config = Record<string, any>;

/**
 * The services that hold subscription accounts like a person does (`service:<id>` in an account's holders). `titles` is not one: a
 * title is made inside a person's turn, so that person pays for it.
 */
export const ACCOUNT_SERVICE_IDS = ['translation', 'skills', 'research'] as const;
export type AccountServiceId = (typeof ACCOUNT_SERVICE_IDS)[number];

/**
 * Whom an account can be given to besides a person and a service of the table above: the memory role (`service:memory`). It has no row of its
 * own here (its model is the memory model of the Models table), but Hindsight extracts with an account given to it (LOR-792).
 */
export type HolderId = AccountServiceId | 'memory';

/** Whether a service can hold an account at all (titles cannot): the rows that offer Manage. */
export const holdsAccounts = (id: ServiceId): id is AccountServiceId =>
  (ACCOUNT_SERVICE_IDS as readonly string[]).includes(id);

export const SERVICE_NAME: Record<ServiceId, TranslationKeys> = {
  translation: 'com_tenant_settings_services_name_translation',
  skills: 'com_tenant_settings_services_name_skills',
  research: 'com_tenant_settings_services_name_research',
  titles: 'com_tenant_settings_services_name_titles',
  quickPrompts: 'com_tenant_settings_services_name_quickPrompts',
  cards: 'com_tenant_settings_services_name_cards',
};

export const SERVICE_HELP: Record<ServiceId, TranslationKeys> = {
  translation: 'com_tenant_settings_services_help_translation',
  skills: 'com_tenant_settings_services_help_skills',
  research: 'com_tenant_settings_services_help_research',
  titles: 'com_tenant_settings_services_help_titles',
  quickPrompts: 'com_tenant_settings_services_help_quickPrompts',
  cards: 'com_tenant_settings_services_help_cards',
};

/** A service as a use of a model reads in a list ("Vera, the translation"). */
export const SERVICE_USE: Record<ServiceId, TranslationKeys> = {
  translation: 'com_tenant_settings_services_use_translation',
  skills: 'com_tenant_settings_services_use_skills',
  research: 'com_tenant_settings_services_use_research',
  titles: 'com_tenant_settings_services_use_titles',
  quickPrompts: 'com_tenant_settings_services_use_quickPrompts',
  cards: 'com_tenant_settings_services_use_cards',
};

/** A holder as a use reads in a name: the services by their names, and the memory role. */
export const HOLDER_NAME: Record<HolderId, TranslationKeys> = {
  translation: SERVICE_NAME.translation,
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
 * A holder as a person reads it: a service by its name, never `service:translation`; anyone else as the email they are. A `service:` string
 * naming no service this version knows reads as itself, so it stays visible and removable.
 */
export function holderName(holder: string, nameOf: (id: HolderId) => string): string {
  const id = serviceOfHolder(holder);
  return id === null ? holder : nameOf(id);
}

// ---- the model of a service ---------------------------------------------------------------------------------------

export const serviceEntryPath = (id: ServiceId): Path => ['models', 'services', id];
export const serviceModelPath = (id: ServiceId): Path => ['models', 'services', id, 'model'];

/** The model a service names now, staged edits read over the file; undefined when it has none (the service is off). */
export function serviceModel(config: Config, staged: Staged, id: ServiceId): string | undefined {
  // A cleared service is staged as its whole entry taken away (an entry without a model is not valid), so that edit wins.
  if (Object.hasOwn(staged.edits, pathKey(serviceEntryPath(id)))) return undefined;
  const value = currentValue(config, staged, serviceModelPath(id));
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export type ServiceEdit = { path: Path; value: unknown };

/**
 * The edits that give a service a model (`ref`) or switch it off (`undefined`), to stage in order through the one `onChange`. A model is
 * `models.services.<id>.model`; an entry without one is not valid, so switching off takes the whole entry away (and a model chosen again
 * first drops that pending removal). Each edit is staged against the file, so choosing what the file already holds leaves nothing staged.
 */
export function setServiceModel(
  config: Config,
  staged: Staged,
  id: ServiceId,
  ref: string | undefined,
): ServiceEdit[] {
  const entry = serviceEntryPath(id);
  const model = serviceModelPath(id);
  const edits: ServiceEdit[] = [];
  const removing = Object.hasOwn(staged.edits, pathKey(entry));
  if (ref === undefined || ref === '') {
    // Whatever model was staged goes back to the file's, then the entry is removed when the file has one.
    edits.push({ path: model, value: valueAt(config, model) });
    if (valueAt(config, entry) !== undefined) edits.push({ path: entry, value: undefined });
    return edits;
  }
  if (removing) edits.push({ path: entry, value: valueAt(config, entry) });
  edits.push({ path: model, value: ref });
  return edits;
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
 * - `off`: it has no model, so it does not run;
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
): Payer {
  // Quick prompts and approval cards with no model of their own are written by the title model, so that model's provider is who pays.
  const ref =
    serviceModel(config, staged, id) ??
    (id === 'quickPrompts' || id === 'cards' ? serviceModel(config, staged, 'titles') : undefined);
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
  /** The model it names now, staged edits included. */
  ref: string | undefined;
  /** The models it may be given. */
  candidates: ModelGroup[];
  payer: Payer;
};

/** One row per service, in the order of `SERVICE_IDS`. */
export function serviceRows(
  config: Config,
  staged: Staged,
  accounts: AccountsAnswer | undefined,
): ServiceRow[] {
  const catalog = modelGroups(providersOf(config));
  return SERVICE_IDS.map((id) => ({
    id,
    ref: serviceModel(config, staged, id),
    candidates: serviceCandidates(id, catalog),
    payer: payerOf(config, staged, id, accounts),
  }));
}
