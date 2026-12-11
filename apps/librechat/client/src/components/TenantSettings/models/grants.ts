import { currentValue } from '../ops';
import type { Staged } from '../ops';
import type { Grant } from '../accounts/types';
import type { Path } from '../types';
import type { StagedEdit } from './catalogOps';
import { pickableRoles, providersOf, roleModels, roleModelsPath, splitRef } from './ops';

/**
 * Who uses an account or a key, with which models (LOR-835): the pure rules the access grid and the account rows share. A grant is
 * `{ who, models }` (`packages/core/model-grants.mjs`); the Settings service judges every list again and its refusal is shown in its own
 * words. No React, so each rule is unit tested.
 */

type Config = Record<string, any>;

/** In a grant's `models`: every model of the account. */
export const ALL_MODELS = '*';
export const ROLE_PREFIX = 'role:';
export const SERVICE_PREFIX = 'service:';
export const MEMBER_WHO = `${ROLE_PREFIX}member`;

export type WhoKind = 'person' | 'role' | 'service';

/** What a `who` names. */
export const whoKind = (who: string): WhoKind => {
  if (who.startsWith(ROLE_PREFIX)) return 'role';
  return who.startsWith(SERVICE_PREFIX) ? 'service' : 'person';
};

export const roleWho = (name: string): string => `${ROLE_PREFIX}${name}`;
export const roleNameOf = (who: string): string => who.slice(ROLE_PREFIX.length);

export const isAllModels = (grant: Pick<Grant, 'models'>): boolean =>
  grant.models.includes(ALL_MODELS);

/** Whether the grant gives `id`. */
export const grantAllows = (grant: Pick<Grant, 'models'>, id: string): boolean =>
  isAllModels(grant) || grant.models.includes(id);

/**
 * The grants as the service stores them: one per `who` (two are one with the union of their models, `*` winning), a grant that gives no model
 * dropped, the order of first appearance kept.
 */
export function normalizeGrants(list: readonly Grant[]): Grant[] {
  const byWho = new Map<string, string[]>();
  for (const { who, models } of list) {
    if (models.length === 0) continue;
    const held = byWho.get(who);
    if (held === undefined)
      byWho.set(who, models.includes(ALL_MODELS) ? [ALL_MODELS] : [...new Set(models)]);
    else if (held.includes(ALL_MODELS) || models.includes(ALL_MODELS)) byWho.set(who, [ALL_MODELS]);
    else byWho.set(who, [...new Set([...held, ...models])]);
  }
  return [...byWho].map(([who, models]) => ({ who, models }));
}

/** Whether two lists of grants say the same thing, whatever the order. */
export function sameGrants(a: readonly Grant[], b: readonly Grant[]): boolean {
  const left = normalizeGrants(a);
  const right = normalizeGrants(b);
  if (left.length !== right.length) return false;
  return left.every((grant) => {
    const other = right.find((entry) => entry.who === grant.who);
    return (
      other !== undefined &&
      other.models.length === grant.models.length &&
      grant.models.every((id) => other.models.includes(id))
    );
  });
}

// ---- a key's grants -----------------------------------------------------------------------------------------------

export const grantsPath = (index: number): Path => ['models', 'providers', index, 'grants'];

/** The `grants` the file (staged edits read over it) holds on one provider; entries that are not grants are ignored. */
export function ownGrants(config: Config, staged: Staged, index: number): Grant[] {
  const value = currentValue(config, staged, grantsPath(index));
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): Grant[] =>
    entry !== null &&
    typeof entry === 'object' &&
    typeof entry.who === 'string' &&
    Array.isArray(entry.models)
      ? [{ who: entry.who, models: entry.models.filter((id: unknown) => typeof id === 'string') }]
      : [],
  );
}

/**
 * What the role model lists (`roles[].models`, `access.member.models`) always said about one provider, as grants to those roles: the
 * ids of its models a role lists, read as `role:<name>` (and `role:member` for everyone else). Mirrors `providerGrants` of
 * `packages/core/model-access.mjs`; an administrator's role has no list of its own (it has every model).
 */
export function legacyGrants(config: Config, staged: Staged, providerId: string): Grant[] {
  const read = (who: string, refs: readonly string[]): Grant[] => {
    const models = refs.flatMap((ref) => {
      const parts = splitRef(ref);
      return parts?.providerId === providerId ? [parts.modelId] : [];
    });
    return models.length > 0 ? [{ who, models }] : [];
  };
  return [
    ...pickableRoles(config).flatMap(({ index, role }) =>
      read(roleWho(String(role.name)), roleModels(config, staged, index)),
    ),
    ...read(MEMBER_WHO, roleModels(config, staged, 'member')),
  ];
}

/** Who may use a key and with which models: its own grants together with what the role lists name. */
export function keyGrants(config: Config, staged: Staged, index: number): Grant[] {
  const provider = providersOf(config)[index];
  if (provider === undefined) return [];
  return normalizeGrants([
    ...ownGrants(config, staged, index),
    ...legacyGrants(config, staged, String(provider.id)),
  ]);
}

/**
 * The edits that save a key's grants: the whole list on the provider and, in the same stage, that provider's references taken out of
 * every role's and the member list that migrate into it, so the legacy lists keep meaning what they meant (what is read is the grants
 * together with the lists; what is written is the grants alone and the lists without this provider).
 */
export function keyGrantEdits(
  config: Config,
  staged: Staged,
  index: number,
  next: readonly Grant[],
): StagedEdit[] {
  const provider = providersOf(config)[index];
  const providerId = String(provider?.id);
  const grants = normalizeGrants(next);
  const edits: StagedEdit[] = [
    {
      path: grantsPath(index),
      value: grants.length > 0 || Array.isArray(provider?.grants) ? grants : undefined,
    },
  ];
  const targets: Array<number | 'member'> = [
    ...pickableRoles(config).map(({ index: i }) => i),
    'member',
  ];
  for (const target of targets) {
    const list = roleModels(config, staged, target);
    const cleaned = list.filter((ref) => splitRef(ref)?.providerId !== providerId);
    if (cleaned.length !== list.length)
      edits.push({ path: roleModelsPath(target), value: cleaned });
  }
  return edits;
}

/** Whether a key's own grants name `modelId` (a grant to every model names none). */
export const grantsName = (
  config: Config,
  staged: Staged,
  index: number,
  modelId: string,
): boolean => ownGrants(config, staged, index).some((grant) => grant.models.includes(modelId));

/** The grants without `modelId`: a grant left with no model is dropped, a grant to every model is untouched. */
export const withoutModel = (grants: readonly Grant[], modelId: string): Grant[] =>
  grants.flatMap((grant) => {
    if (!grant.models.includes(modelId)) return [grant];
    const models = grant.models.filter((id) => id !== modelId);
    return models.length > 0 ? [{ who: grant.who, models }] : [];
  });

/**
 * The grants after a list of people and services is chosen for an account (the add flow's picker): each one named keeps the models it
 * already had, a new one has every model, and a role's grant, which that picker cannot show, stays as it was.
 */
export function withPeople(held: readonly Grant[] | undefined, chosen: readonly string[]): Grant[] {
  const kept = (held ?? []).filter(
    (grant) => whoKind(grant.who) === 'role' || chosen.includes(grant.who),
  );
  const added = chosen
    .filter((who) => !kept.some((grant) => grant.who === who))
    .map((who) => ({ who, models: [ALL_MODELS] }));
  return [...kept, ...added];
}

// ---- the grid -----------------------------------------------------------------------------------------------------

/** The grant list with `who` holding exactly `models` (none removes the row; a row not there yet is appended). */
export function setModels(
  grants: readonly Grant[],
  who: string,
  models: readonly string[],
): Grant[] {
  const rest = grants.filter((grant) => grant.who !== who);
  if (models.length === 0) return rest;
  const at = grants.findIndex((grant) => grant.who === who);
  const entry = { who, models: models.includes(ALL_MODELS) ? [ALL_MODELS] : [...models] };
  return at < 0 ? [...rest, entry] : [...rest.slice(0, at), entry, ...rest.slice(at)];
}

/** `who`'s row after one model's box is pressed. A row of every model becomes the other models, then. */
export function toggleModel(
  grants: readonly Grant[],
  who: string,
  id: string,
  every: readonly string[],
): Grant[] {
  const held = grants.find((grant) => grant.who === who);
  if (held === undefined) return setModels(grants, who, [id]);
  const ids = isAllModels(held) ? [...every] : held.models;
  const next = ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id];
  return setModels(grants, who, next);
}

/** `who`'s row after "all models" is pressed: every model, or (it was every model) each model on its own, which can then be narrowed. */
export function toggleAllModels(
  grants: readonly Grant[],
  who: string,
  every: readonly string[],
): Grant[] {
  const held = grants.find((grant) => grant.who === who);
  if (held === undefined || !isAllModels(held)) return setModels(grants, who, [ALL_MODELS]);
  return setModels(grants, who, every);
}

/** A row's models in words: every model, or how many of the account's models. */
export type GrantWords = { kind: 'all' } | { kind: 'some'; count: number; total: number };

export function grantWords(grant: Pick<Grant, 'models'>, listed: readonly string[]): GrantWords {
  if (isAllModels(grant)) return { kind: 'all' };
  return {
    kind: 'some',
    count: listed.filter((id) => grant.models.includes(id)).length,
    total: listed.length,
  };
}
