import { humanizeModelId } from 'librechat-data-provider';
import { EMPTY_STAGED, currentValue } from '../ops';
import type { Staged } from '../ops';
import { credentialRefFor, existingRefs } from '../connectors/ops';
import type { ChangeRequest, CredentialRow, ModelTestRecord, Path } from '../types';
import {
  KIND_SPEC,
  RESERVED_ENDPOINT_NAMES,
  SERVICE_IDS,
  hasKey,
  isKind,
  isSingleton,
  needsAddress,
  needsRegion,
  rendersBuiltInAnthropic,
} from './kinds';
import type { ProviderKind, Service, ServiceId } from './kinds';

/**
 * The Models area's pure logic: references (`<provider id>/<model id>`), what a provider's key state is, which kinds may still be
 * added, the names a new provider gets, and the requests the area sends (add, replace a key, remove, role lists). No React, so every
 * rule here is unit tested; the service still judges each one and its refusal is shown in its own words.
 */

type Config = Record<string, any>;
type Provider = Record<string, any>;

export type ModelPrice = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
export type ProviderModel = { id: string; label: string; price?: ModelPrice };

/** A model's name: its own label, or, when the catalogue carries none (or only repeats the id), the id read as a name. */
export const modelName = (model: { id: string; label?: string }): string =>
  model.label && model.label !== model.id ? model.label : humanizeModelId(model.id);

// ---- references ---------------------------------------------------------------------------------------------------

/** `"claude/claude-opus-5"` -> `{ providerId: "claude", modelId: "claude-opus-5" }`, split at the first `/`; null when it is not one. */
export function splitRef(ref: unknown): { providerId: string; modelId: string } | null {
  if (typeof ref !== 'string') return null;
  const at = ref.indexOf('/');
  if (at <= 0 || at === ref.length - 1) return null;
  return { providerId: ref.slice(0, at), modelId: ref.slice(at + 1) };
}

export const refOf = (providerId: string, modelId: string): string => `${providerId}/${modelId}`;

export const providersOf = (config: Config | undefined): Provider[] =>
  Array.isArray(config?.models?.providers) ? (config!.models.providers as Provider[]) : [];

export const modelsOf = (provider: Provider | undefined): ProviderModel[] =>
  Array.isArray(provider?.models) ? (provider!.models as ProviderModel[]) : [];

/** Every model of every provider as a reference, in provider order: what a picker offers. */
export type ModelGroup = { provider: Provider; models: Array<ProviderModel & { ref: string }> };
export const modelGroups = (providers: readonly Provider[]): ModelGroup[] =>
  providers.map((provider) => ({
    provider,
    models: modelsOf(provider).map((model) => ({
      ...model,
      label: modelName(model),
      ref: refOf(String(provider.id), model.id),
    })),
  }));

/** A reference in words: the model's label, and its provider's when more than one provider exists. A reference nothing lists reads as itself. */
export function refLabel(config: Config | undefined, ref: unknown, withProvider = true): string {
  const parts = splitRef(ref);
  if (parts === null) return typeof ref === 'string' ? ref : '';
  const provider = providersOf(config).find((p) => p.id === parts.providerId);
  const model = modelsOf(provider).find((m) => m.id === parts.modelId);
  if (!provider || !model) return String(ref);
  const name = modelName(model);
  return withProvider ? `${provider.label}: ${name}` : name;
}

// ---- keys ---------------------------------------------------------------------------------------------------------

/** The name of the credential a provider uses: its own, else its kind's default; null for a kind with none. */
export function credentialName(provider: Provider): string | null {
  if (typeof provider.credential === 'string' && provider.credential !== '')
    return provider.credential;
  return isKind(provider.kind) ? KIND_SPEC[provider.kind].credential : null;
}

/** `none`: the kind has no key at all ("uses the server's own access"). */
export type KeyState = 'set' | 'unset' | 'none';

export function keyState(provider: Provider, rows: readonly CredentialRow[]): KeyState {
  if (!isKind(provider.kind) || !hasKey(provider.kind)) return 'none';
  const name = credentialName(provider);
  return name !== null && rows.find((row) => row.ref === name)?.set === true ? 'set' : 'unset';
}

/** The credential row behind a provider's key, when the kind has one. */
export const credentialRow = (
  provider: Provider,
  rows: readonly CredentialRow[],
): CredentialRow | undefined => {
  const name = credentialName(provider);
  return name === null ? undefined : rows.find((row) => row.ref === name);
};

/** True when the key was written after the last test, so that test no longer says anything about the key now in place. */
export function keyChangedSinceTest(
  row: CredentialRow | undefined,
  test: ModelTestRecord | undefined,
): boolean {
  if (!row?.updatedAt || !test) return false;
  const changed = Date.parse(row.updatedAt);
  const tested = Date.parse(test.at);
  return Number.isFinite(changed) && Number.isFinite(tested) && changed > tested;
}

/**
 * A key as it is sent: trimmed. A `vertex` service-account file is JSON; a credential is one line, so JSON that parses is sent
 * compact (`JSON.stringify`), and anything else is sent as typed for the service to refuse in words.
 */
export function normalizeKey(kind: ProviderKind | string, typed: string): string {
  const text = typed.trim();
  if (kind !== 'vertex') return text;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? JSON.stringify(parsed) : text;
  } catch {
    return text;
  }
}

// ---- which kinds may be added -------------------------------------------------------------------------------------

/** Why a kind cannot be added now: `present` (one of it exists) or `shared` (another provider already uses its one LibreChat endpoint). */
export type KindBlock = 'present' | 'shared' | null;

export function kindBlock(kind: ProviderKind, providers: readonly Provider[]): KindBlock {
  if (isSingleton(kind) && providers.some((provider) => provider.kind === kind)) return 'present';
  // Anthropic and Vertex render the one built-in `anthropic` endpoint, so they exclude each other. A plan is a custom
  // endpoint, so it never blocks nor is blocked.
  if (rendersBuiltInAnthropic({ kind }) && providers.some(rendersBuiltInAnthropic)) return 'shared';
  return null;
}

// ---- names --------------------------------------------------------------------------------------------------------

/** A name as typed, tidied: no edge spaces, runs of spaces as one. */
export const tidyName = (text: string): string => text.trim().replace(/\s+/g, ' ');

/** The id a friendly name becomes: ASCII letters, digits and single hyphens, starting with a letter. */
export function slugOf(text: string): string {
  const base = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return /^[a-z]/.test(base) || base === '' ? base : `p-${base}`;
}

const MAX_ID = 40;

/**
 * The provider id for a new provider, unique among `taken`: the kind's own name for a built-in kind (the left side of every model
 * reference, so `anthropic/claude-opus-5`), the friendly name's slug for an `openai-compatible` one, which can never be a name
 * LibreChat keeps. Empty while a custom name has fewer than two letters or digits.
 */
export function providerIdFor(kind: ProviderKind, label: string, taken: readonly string[]): string {
  // A kind with no LibreChat endpoint of its own takes its id from the name; a subscription does too, whatever the plan.
  const named = KIND_SPEC[kind].endpoint === null;
  const base = named ? slugOf(label).slice(0, MAX_ID).replace(/-+$/, '') : kind;
  if (base.length < 2) return '';
  const used = new Set(taken);
  const free = (id: string) => !used.has(id) && !(named && RESERVED_ENDPOINT_NAMES.includes(id));
  if (free(base)) return base;
  for (let n = 2; ; n += 1) {
    const tail = `-${n}`;
    const candidate = `${base.slice(0, MAX_ID - tail.length)}${tail}`;
    if (free(candidate)) return candidate;
  }
}

export type LabelProblem = 'empty' | 'long';
export const LABEL_MAX = 60;

/** Why a provider's or a model's friendly name cannot be used, or null. `empty` is not worth a message: nothing is typed yet. */
export function labelProblem(raw: string): LabelProblem | null {
  const text = tidyName(raw);
  if (text === '') return 'empty';
  return text.length > LABEL_MAX ? 'long' : null;
}

export type IdProblem = 'empty' | 'space' | 'taken';

/** Why a model id cannot be added to a provider, or null: it is the provider's own API id, so it only has to be one word and new. */
export function modelIdProblem(raw: string, taken: readonly string[]): IdProblem | null {
  const id = raw.trim();
  if (id === '') return 'empty';
  if (/\s/.test(id)) return 'space';
  return taken.includes(id) ? 'taken' : null;
}

export type RegionProblem = 'empty' | 'space';
export function regionProblem(raw: string): RegionProblem | null {
  const text = raw.trim();
  if (text === '') return 'empty';
  return /\s/.test(text) ? 'space' : null;
}

// ---- model rows ---------------------------------------------------------------------------------------------------

export type ModelDraft = { id: string; label: string };

/** The rows that are complete and not repeated: what a dialog may send. An incomplete row is kept on screen and left out of the request. */
export function readyModels(rows: readonly ModelDraft[]): ProviderModel[] {
  const seen = new Set<string>();
  const out: ProviderModel[] = [];
  for (const row of rows) {
    const id = row.id.trim();
    const label = tidyName(row.label);
    if (id === '' || label === '' || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

/** Ticking a model a test offered adds a row; unticking takes it away again. A row the person typed is never touched by the offer. */
export function toggleOffered(
  rows: readonly ModelDraft[],
  offered: { id: string; label?: string },
): ModelDraft[] {
  return rows.some((row) => row.id === offered.id)
    ? rows.filter((row) => row.id !== offered.id)
    : [
        ...rows.filter((row) => row.id.trim() !== '' || row.label.trim() !== ''),
        { id: offered.id, label: offered.label ?? offered.id },
      ];
}

/** A price field's text as a number: null for empty (no price), `bad` for text that is not a non-negative number. */
export function parsePrice(text: string): number | null | 'bad' {
  const t = text.trim().replace(',', '.');
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : 'bad';
}

export type PriceTexts = { input: string; output: string; cacheRead: string; cacheWrite: string };

export const priceTexts = (price: ModelPrice | undefined): PriceTexts => ({
  input: price ? String(price.input) : '',
  output: price ? String(price.output) : '',
  cacheRead: price?.cacheRead !== undefined ? String(price.cacheRead) : '',
  cacheWrite: price?.cacheWrite !== undefined ? String(price.cacheWrite) : '',
});

export type PriceResult =
  | { kind: 'none' }
  | { kind: 'price'; price: ModelPrice }
  | { kind: 'problem'; problem: 'bad' | 'both' };

/**
 * The price the four texts say: nothing typed is "no price" (the fork's own table prices the model), a price needs both input and
 * output, cache prices are optional. Anything else is a problem and is never stored.
 */
export function priceFrom(texts: PriceTexts): PriceResult {
  const input = parsePrice(texts.input);
  const output = parsePrice(texts.output);
  const cacheRead = parsePrice(texts.cacheRead);
  const cacheWrite = parsePrice(texts.cacheWrite);
  if ([input, output, cacheRead, cacheWrite].includes('bad'))
    return { kind: 'problem', problem: 'bad' };
  if (input === null && output === null && cacheRead === null && cacheWrite === null)
    return { kind: 'none' };
  if (input === null || output === null) return { kind: 'problem', problem: 'both' };
  return {
    kind: 'price',
    price: {
      input: input as number,
      output: output as number,
      ...(cacheRead !== null ? { cacheRead: cacheRead as number } : {}),
      ...(cacheWrite !== null ? { cacheWrite: cacheWrite as number } : {}),
    },
  };
}

/** The list with one model's label or price replaced; a `none` price takes the field away. */
export function withModel(
  models: readonly ProviderModel[],
  id: string,
  change: { label?: string; price?: ModelPrice | null },
): ProviderModel[] {
  return models.map((model) => {
    if (model.id !== id) return model;
    const next: ProviderModel = { ...model };
    if (change.label !== undefined) next.label = change.label;
    if (change.price === null) delete next.price;
    else if (change.price !== undefined) next.price = change.price;
    return next;
  });
}

// ---- what uses a model --------------------------------------------------------------------------------------------

export type Use =
  | { kind: 'voice'; voice: string }
  | { kind: 'chat' }
  | { kind: 'memory' }
  | { kind: 'browser' }
  | { kind: 'reading' }
  | { kind: 'desktop' }
  | { kind: 'schedules' }
  | { kind: 'service'; id: ServiceId | 'summaries' };

/** Where a reference is used by name, from the configuration alone: the service refuses to remove a provider or model still used there. */
export function usesOfRef(config: Config, matches: (ref: unknown) => boolean): Use[] {
  const uses: Use[] = [];
  for (const voice of (config.voices ?? []) as Config[]) {
    if (matches(voice.model)) uses.push({ kind: 'voice', voice: String(voice.id) });
  }
  if (matches(config.models?.routing?.chat)) uses.push({ kind: 'chat' });
  if (matches(config.models?.routing?.memoryAgent)) uses.push({ kind: 'memory' });
  if (matches(config.models?.routing?.browserAgent)) uses.push({ kind: 'browser' });
  if (matches(config.models?.routing?.readingAgent)) uses.push({ kind: 'reading' });
  if (matches(config.models?.routing?.desktopAgent)) uses.push({ kind: 'desktop' });
  if (matches(config.models?.routing?.schedules)) uses.push({ kind: 'schedules' });
  for (const id of [...SERVICE_IDS, 'summaries' as const]) {
    if (matches(config.models?.services?.[id]?.model)) uses.push({ kind: 'service', id });
  }
  return uses;
}

export const usesOfProvider = (config: Config, providerId: string): Use[] =>
  usesOfRef(config, (ref) => splitRef(ref)?.providerId === providerId);

export const usesOfModel = (config: Config, providerId: string, modelId: string): Use[] =>
  usesOfRef(config, (ref) => ref === refOf(providerId, modelId));

// ---- the requests -------------------------------------------------------------------------------------------------

export type AddProviderInput = {
  kind: ProviderKind;
  /** The plan a `subscription` provider spends. */
  service?: Service;
  id: string;
  label: string;
  baseURL?: string;
  region?: string;
  models: ProviderModel[];
  /** The generated credential name, or null for a kind with no key. */
  ref: string | null;
  /** The typed key, sent once; ignored without a `ref`. */
  key: string;
  revision: string;
};

/** The credential name a new provider's key is stored under: `CONN_<ID>_KEY`, unique among what exists. */
export const newCredentialRef = (
  id: string,
  config: Config,
  rows: readonly CredentialRow[],
): string => credentialRefFor(id, existingRefs(rows, config));

/**
 * The one change that adds a provider: the key's entry in the credentials map (when the kind has a key), the provider itself naming
 * that entry, and the key's value beside it. The key exists only in the `credentials` list of this request.
 */
export function buildAddProviderRequest(input: AddProviderInput): ChangeRequest {
  const { ref } = input;
  const provider: Record<string, unknown> = {
    id: input.id,
    kind: input.kind,
    label: tidyName(input.label),
    ...(input.kind === 'subscription' && input.service ? { service: input.service } : {}),
    ...(ref ? { credential: ref } : {}),
    ...(needsAddress(input.kind) && input.baseURL ? { baseURL: input.baseURL.trim() } : {}),
    ...(needsRegion(input.kind) && input.region ? { region: input.region.trim() } : {}),
    models: input.models,
  };
  return {
    ops: [
      ...(ref
        ? [{ op: 'set' as const, path: ['credentials', ref], value: `${ref.toLowerCase()}.secret` }]
        : []),
      { op: 'append' as const, path: ['models', 'providers'], value: provider },
    ],
    credentials: ref ? [{ ref, action: 'set', value: normalizeKey(input.kind, input.key) }] : [],
    expectedRevision: input.revision,
  };
}

/**
 * A request that adds a provider, extended so the new models are also given to the roles ticked (a role by its index, or the built-in
 * member role): one `set` of that role's list with the models it holds now and the new references, in the same change, so the models
 * exist for those roles the moment the provider does. A role ticked twice is written once. The service judges every list again.
 */
export function withRoleModels(
  request: ChangeRequest,
  config: Config,
  targets: ReadonlyArray<number | 'member'>,
  refs: readonly string[],
): ChangeRequest {
  const seen = new Set<number | 'member'>();
  const sets = targets.flatMap((target) => {
    if (seen.has(target)) return [];
    seen.add(target);
    const held = roleModels(config, EMPTY_STAGED, target);
    return [
      {
        op: 'set' as const,
        path: roleModelsPath(target),
        value: [...held, ...refs.filter((ref) => !held.includes(ref))],
      },
    ];
  });
  return { ...request, ops: [...request.ops, ...sets] };
}

/** Replaces an existing provider's key: no map entry changes, only the value, written under the credential's own name. */
export function buildReplaceKeyRequest(
  kind: ProviderKind | string,
  credential: string,
  key: string,
  revision: string,
): ChangeRequest {
  return {
    ops: [],
    credentials: [{ ref: credential, action: 'set', value: normalizeKey(kind, key) }],
    expectedRevision: revision,
  };
}

/** A credential name made by the head (`CONN_...`): the only kind a removal takes along, never an installation's own key. */
const isHeadRef = (ref: string): boolean => /^CONN_[A-Z0-9_]{1,50}$/.test(ref);

/** True when something besides provider `index` points at `ref`: another provider or a connector. */
function refShared(config: Config, ref: string, index: number): boolean {
  const others = providersOf(config).some((p, at) => at !== index && p.credential === ref);
  const servers = ((config.servers ?? []) as Config[]).some((s) => s.auth?.ref === ref);
  return others || servers;
}

/**
 * The one change that removes a provider: the roles' and the member list's references to its models (a list that names a model
 * nobody serves is refused), the provider by its index and, when the key is the head's own and nothing else uses it, the key's entry and
 * value. The service decides whether the result is allowed (a voice or a routing entry that still uses it is refused there).
 */
export function buildRemoveProviderRequest(
  config: Config,
  providerId: string,
  revision: string,
): ChangeRequest {
  const providers = providersOf(config);
  const index = providers.findIndex((p) => p.id === providerId);
  if (index < 0) throw new Error(`there is no provider named ${providerId}`);
  const ref =
    typeof providers[index].credential === 'string'
      ? (providers[index].credential as string)
      : null;
  const ownKey =
    ref !== null &&
    isHeadRef(ref) &&
    Object.hasOwn(config.credentials ?? {}, ref) &&
    !refShared(config, ref, index);
  const stale = (list: unknown) =>
    Array.isArray(list) && list.some((entry) => splitRef(entry)?.providerId === providerId);
  const clean = (list: unknown[]) =>
    list.filter((entry) => splitRef(entry)?.providerId !== providerId);
  const roleOps = ((config.roles ?? []) as Config[]).flatMap((role, at) =>
    stale(role.models)
      ? [{ op: 'set' as const, path: ['roles', at, 'models'] as Path, value: clean(role.models) }]
      : [],
  );
  const memberOps = stale(config.access?.member?.models)
    ? [
        {
          op: 'set' as const,
          path: ['access', 'member', 'models'] as Path,
          value: clean(config.access.member.models),
        },
      ]
    : [];
  return {
    ops: [
      ...roleOps,
      ...memberOps,
      { op: 'unset' as const, path: ['models', 'providers', index] },
      ...(ownKey ? [{ op: 'unset' as const, path: ['credentials', ref] }] : []),
    ],
    credentials: ownKey ? [{ ref: ref as string, action: 'remove' as const }] : [],
    expectedRevision: revision,
  };
}

// ---- role lists ---------------------------------------------------------------------------------------------------

/** Where a role's model list lives: a role by its index, or the built-in member role. */
export const roleModelsPath = (target: number | 'member'): Path =>
  target === 'member' ? ['access', 'member', 'models'] : ['roles', target, 'models'];

/** A role's list of references (a role with none declared has none), after the staged edits. */
export function roleModels(config: Config, staged: Staged, target: number | 'member'): string[] {
  const value = currentValue(config, staged, roleModelsPath(target));
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** The model-pickable roles: the ones that are not the administrator's (an administrator may pick every model). */
export const pickableRoles = (config: Config): Array<{ index: number; role: Config }> =>
  ((config.roles ?? []) as Config[]).flatMap((role, index) =>
    role.admin === true ? [] : [{ index, role }],
  );

// ---- limits -------------------------------------------------------------------------------------------------------

/** A token limit as typed: a whole number above zero, else null (the schema's own rule for `models.defaults`). */
export function parseLimit(text: string): number | null {
  // Thousands separators a person reads or types ("1.000.000", "1,000,000", "1 000 000") are not part of the number.
  const t = text.trim().replace(/(?<=\d)[.,'\s\u00a0\u202f](?=\d{3}(?!\d))/g, '');
  if (!/^\d{1,9}$/.test(t)) return null;
  const n = Number(t);
  return n > 0 ? n : null;
}
