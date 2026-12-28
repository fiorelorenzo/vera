import type { TranslationKeys } from '~/hooks';
import { TABS } from '~/components/Connections/tabs';
import type { ConnectionsTab } from '~/components/Connections/tabs';
import { accountName } from '../accounts/ops';
import type { Account, AccountsAnswer } from '../accounts/types';
import { textOf, voiceLabel } from '../labels';
import { currentValue } from '../ops';
import type { Staged } from '../ops';
import type {
  ModelCatalog,
  ModelCatalogProvider,
  ModelCatalogUse,
  ModelTestRecord,
  CredentialRow,
  ModelJob,
  Path,
} from '../types';
import { windowState } from '../usage/model';
import { rowState } from './catalogOps';
import type { RowState } from './catalogOps';
import { SERVICE_IDS, isKind } from './kinds';
import type { Service, ServiceId } from './kinds';
import { jobRows } from './jobs';
import { defaultModel, jobOf, serviceModel, serviceModelPath } from './services';
import type { HolderId } from './services';
import {
  keyChangedSinceTest,
  keyState,
  credentialRow,
  modelsOf,
  pickableRoles,
  providersOf,
  refOf,
  modelName,
  roleModels,
} from './ops';

/**
 * The merged area's pure rules: the four sections and their anchors, the rows of the model list that an account's panel
 * shows with what each is the default for, and the one worst-of strip over everything. No React, so each rule is unit tested; the Settings
 * service still judges every change and its refusal is shown in its own words.
 */

type Config = Record<string, any>;

// ---- sections -----------------------------------------------------------------------------------------------------

export const SECTIONS = ['accounts', 'services', 'spend'] as const;
export type Section = (typeof SECTIONS)[number];
export const isSection = (value: unknown): value is Section =>
  typeof value === 'string' && (SECTIONS as readonly string[]).includes(value);

/**
 * The old Accounts and Usage areas, now parts of the Models area. Their addresses keep working, and the ones that were
 * parts of it scroll to their part: the limit-alert push opens `/settings?area=usage` (`docs/develop/usage.md`). `models` is the area's own id,
 * not an old address: it opens the area from its top, where the preview of what a person sees is.
 */
const ALIASES: Record<string, Section> = { accounts: 'accounts', usage: 'spend' };

/**
 * The old Connectors, Browsers, Machines and Repositories areas, now the tabs of the Connections area: each tab's id is its old area's id. Their
 * addresses keep working, with every other parameter they carried (`add`, `step`, `server`, the GitHub return's `github`), which the tab's page reads as it did.
 */
const isTab = (value: string): value is ConnectionsTab =>
  (TABS as readonly string[]).includes(value);

/** The area an `?area=` value opens, and the part of it to scroll to or the tab of it to open when the value is an old address. */
export function areaFor(asked: string | null): {
  id: string | null;
  section?: Section;
  tab?: ConnectionsTab;
} {
  if (asked !== null && Object.hasOwn(ALIASES, asked))
    return { id: 'models', section: ALIASES[asked] };
  if (asked !== null && isTab(asked)) return { id: 'connections', tab: asked };
  return { id: asked };
}

/** The id of a section's heading block, which a jump scrolls to. */
export const anchorOf = (section: Section): string => `pool-${section}`;

// ---- the model table ----------------------------------------------------------------------------------------------

/** Where a model is the default: a voice's own model, one of the two uses the installation routes by name, or an internal service's. */
export type Slot = {
  id: string;
  path: Path;
  /** `voice` for a voice's `model`; `service` for an internal service's (`serviceId` says which); the others are the routing entries. */
  kind: 'voice' | 'chat' | 'memory' | 'browser' | 'reading' | 'desktop' | 'service';
  /** Set for a `service` slot. */
  serviceId?: ServiceId;
  /** What it reads as: a voice by its name, a use by its plain name. */
  label: string;
  /** The model it runs on now (staged edits read over it): the one chosen for it, else Vera's default. */
  ref: string | undefined;
  /** Whether the file, or an edit waiting to be saved, chooses that model. */
  chosen: boolean;
};

export type SlotWords = {
  chat: string;
  memory: string;
  browser: string;
  reading: string;
  desktop: string;
  services: Record<ServiceId, string>;
};

/**
 * Every place a default model is chosen: each voice, the normal turn and memory always, and each internal service that runs (one with
 * nothing to run on has nothing to read; the services table is where it is given a model).
 */
export function slotsOf(
  config: Config,
  staged: Staged,
  lang: string,
  words: SlotWords,
  jobs?: readonly ModelJob[],
): Slot[] {
  const read = (path: Path): string | undefined => {
    const value = currentValue(config, staged, path);
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const slots: Slot[] = ((config.voices ?? []) as Config[]).map((voice, index) => {
    const path: Path = ['voices', index, 'model'];
    const label =
      textOf(currentValue(config, staged, ['voices', index, 'label']), lang) ||
      voiceLabel(voice, lang);
    const id = `voice:${String(voice.id)}`;
    const job = jobOf(jobs, id);
    const picked = read(path);
    const ref = picked ?? job?.direct ?? job?.fallback ?? undefined;
    return { id, path, kind: 'voice', label, ref, chosen: picked !== undefined };
  });
  const uses: Array<['chat' | 'memory', Path]> = [
    ['chat', ['models', 'routing', 'chat']],
    ['memory', ['models', 'routing', 'memoryAgent']],
  ];
  for (const [kind, path] of uses) {
    const picked = read(path);
    const ref = picked ?? (kind === 'memory' ? jobOf(jobs, 'memory')?.fallback : null) ?? undefined;
    slots.push({ id: kind, path, kind, label: words[kind], ref, chosen: picked !== undefined });
  }
  /** A helper's job only where some voice has one. */
  const helpers = [
    ['browser', 'browserAgent'],
    ['reading', 'readingAgent'],
    ['desktop', 'desktopAgent'],
  ] as const;
  for (const [kind, name] of helpers) {
    const job = jobOf(jobs, kind);
    if (job === undefined || job.inactive !== undefined) continue;
    const path: Path = ['models', 'routing', name];
    const picked = read(path);
    const ref = picked ?? job.fallback ?? undefined;
    slots.push({ id: kind, path, kind, label: words[kind], ref, chosen: picked !== undefined });
  }
  for (const id of SERVICE_IDS) {
    const picked = serviceModel(config, staged, id);
    const ref = picked ?? defaultModel(config, staged, id, jobs);
    if (ref === undefined) continue;
    slots.push({
      id: `service:${id}`,
      path: serviceModelPath(id),
      kind: 'service',
      serviceId: id,
      label: words.services[id],
      ref,
      chosen: picked !== undefined,
    });
  }
  return slots;
}

/** The slots a model is the default of. */
export const defaultsOf = (slots: readonly Slot[], ref: string): Slot[] =>
  slots.filter((slot) => slot.ref === ref);

export type ModelRow = {
  ref: string;
  id: string;
  label: string;
  providerId: string;
  providerLabel: string;
  /** The provider's place in `models.providers`, or -1 when the catalog knows a provider the file does not. */
  providerIndex: number;
  state: RowState;
  retired: boolean;
  /** The provider's list had it appear since the last look. */
  isNew: boolean;
  upstream: 'listed' | 'gone' | 'unlisted' | 'unknown';
  uses: ModelCatalogUse[];
};

/**
 * One row per model of every provider: what the catalog read, with the staged edits over it. A service that predates the catalog (or
 * a provider it does not list) falls back to the models the file enables, so the table is never emptier than the configuration.
 */
export function modelRows(
  config: Config,
  staged: Staged,
  catalog: ModelCatalog | undefined,
): ModelRow[] {
  const providers = providersOf(config);
  const rows: ModelRow[] = [];
  const seen = new Set<string>();
  const stagedIds = (providerIndex: number, provider: Config | undefined): Set<string> => {
    if (providerIndex < 0) return new Set();
    const value = currentValue(config, staged, ['models', 'providers', providerIndex, 'models']);
    const list = Array.isArray(value) ? (value as Array<{ id: string }>) : modelsOf(provider);
    return new Set(list.map((model) => model.id));
  };
  for (const entry of catalog?.providers ?? ([] as ModelCatalogProvider[])) {
    const index = providers.findIndex((p) => String(p.id) === entry.id);
    const ids = stagedIds(index, providers[index]);
    for (const model of entry.models) {
      const ref = refOf(entry.id, model.id);
      seen.add(ref);
      rows.push({
        ref,
        id: model.id,
        label: modelName(model),
        providerId: entry.id,
        providerLabel: entry.label,
        providerIndex: index,
        state: rowState(model, ids),
        retired: model.enabled && model.retired,
        isNew: model.new,
        upstream: model.upstream,
        uses: model.uses,
      });
    }
  }
  providers.forEach((provider, index) => {
    for (const model of modelsOf(provider)) {
      const ref = refOf(String(provider.id), model.id);
      if (seen.has(ref)) continue;
      rows.push({
        ref,
        id: model.id,
        label: modelName(model),
        providerId: String(provider.id),
        providerLabel: String(provider.label),
        providerIndex: index,
        state: 'enabled',
        retired: false,
        isNew: false,
        upstream: 'unknown',
        uses: [],
      });
    }
  });
  return rows;
}

export type ModelFilter = 'all' | 'offered' | 'new' | 'off' | 'hidden';
export const MODEL_FILTERS: readonly ModelFilter[] = ['all', 'offered', 'new', 'off', 'hidden'];

/** Whether a row is offered now, or waiting to be (a removal waiting to be saved still shows where it was). */
const isOffered = (state: RowState) =>
  state === 'enabled' || state === 'staged_on' || state === 'staged_off';

export function matchesFilter(filter: ModelFilter, row: Pick<ModelRow, 'state'>): boolean {
  switch (filter) {
    case 'offered':
      return isOffered(row.state);
    case 'new':
      return row.state === 'new';
    case 'off':
      return row.state === 'new' || row.state === 'available';
    case 'hidden':
      return row.state === 'hidden';
    default:
      return row.state !== 'hidden';
  }
}

export const filterCounts = (rows: readonly ModelRow[]): Record<ModelFilter, number> =>
  Object.fromEntries(
    MODEL_FILTERS.map((filter) => [
      filter,
      rows.filter((row) => matchesFilter(filter, row)).length,
    ]),
  ) as Record<ModelFilter, number>;

// ---- the strip ----------------------------------------------------------------------------------------------------

export type Attention = {
  id: string;
  level: 'error' | 'warn';
  section: Section;
  key: TranslationKeys;
  values: Record<string, string>;
};

export type AttentionInput = {
  config: Config;
  staged: Staged;
  credentials: readonly CredentialRow[];
  modelTests: Record<string, ModelTestRecord> | undefined;
  catalog: ModelCatalog | undefined;
  accounts: AccountsAnswer | undefined;
  jobs?: readonly ModelJob[];
  /** The thresholds a window is judged against: the installation's alerts. */
  alerts: readonly number[];
  words: {
    plan: (service: Service) => string;
    window: (id: string) => string;
    uses: (uses: ModelCatalogUse[]) => string;
    /** A service that holds accounts, by its name. */
    service: (id: HolderId) => string;
  };
};

const WINDOW_RANK = { ok: 0, warning: 1, error: 2 } as const;

function accountItems(account: Account, input: AttentionInput): Attention[] {
  const name = `${accountName(account)} (${input.words.plan(account.service)})`;
  const at = (suffix: string) => `account:${account.id}:${suffix}`;
  const items: Attention[] = [];
  if (account.state === 'expired') {
    items.push({
      id: at('expired'),
      level: 'warn',
      section: 'accounts',
      key: 'com_tenant_settings_pool_att_account_expired',
      values: { name },
    });
  } else if (account.state === 'error') {
    items.push({
      id: at('error'),
      level: 'error',
      section: 'accounts',
      key: 'com_tenant_settings_pool_att_account_error',
      values: { name },
    });
  }
  if (account.state === 'ok') {
    let worst: { id: string; state: 'warning' | 'error' } | null = null;
    for (const window of account.windows) {
      const state = windowState(window.utilization, input.alerts);
      if (state === 'ok') continue;
      if (worst === null || WINDOW_RANK[state] > WINDOW_RANK[worst.state]) {
        worst = { id: window.id, state };
      }
    }
    if (worst) {
      items.push({
        id: at('window'),
        level: worst.state === 'error' ? 'error' : 'warn',
        section: 'accounts',
        key:
          worst.state === 'error'
            ? 'com_tenant_settings_pool_att_account_limit'
            : 'com_tenant_settings_pool_att_account_near',
        values: { name, window: input.words.window(worst.id) },
      });
    }
    if (account.grants !== undefined && account.grants.length === 0) {
      items.push({
        id: at('nobody'),
        level: 'warn',
        section: 'accounts',
        key: 'com_tenant_settings_pool_att_account_nobody',
        values: { name },
      });
    }
  }
  return items;
}

/**
 * What needs the administrator, worst first: a proxy that does not answer, an account that signed out, is broken, is at or near a limit
 * or is given to nobody, a key that is missing, failed its last test or is given to nobody, a model the provider retired that something still uses, a model
 * list that could not be read, an internal service on a plan that no account is given to, No item carries a percentage or a cost:
 * those have one home each (the account's row, the spend table), and an item only says which row to look at.
 */
export function attentionOf(input: AttentionInput): Attention[] {
  const items: Attention[] = [];
  if (input.accounts?.proxy.state === 'down') {
    items.push({
      id: 'proxy:down',
      level: 'error',
      section: 'accounts',
      key: 'com_tenant_settings_pool_att_proxy_down',
      values: {},
    });
  }
  for (const account of input.accounts?.accounts ?? []) items.push(...accountItems(account, input));

  const roleLists = pickableRoles(input.config)
    .map(({ index }) => roleModels(input.config, input.staged, index))
    .concat([roleModels(input.config, input.staged, 'member')]);
  for (const [index, provider] of providersOf(input.config).entries()) {
    if (!isKind(provider.kind) || provider.kind === 'subscription') continue;
    const name = String(provider.label);
    const state = keyState(provider, [...input.credentials]);
    const last = input.modelTests?.[String(provider.id)];
    if (state === 'unset') {
      items.push({
        id: `key:${String(provider.id)}:missing`,
        level: 'warn',
        section: 'accounts',
        key: 'com_tenant_settings_pool_att_key_missing',
        values: { name },
      });
    } else if (
      last &&
      !last.ok &&
      !keyChangedSinceTest(credentialRow(provider, [...input.credentials]), last)
    ) {
      items.push({
        id: `key:${String(provider.id)}:failed`,
        level: 'warn',
        section: 'accounts',
        key: 'com_tenant_settings_pool_att_key_failed',
        values: { name },
      });
    }
    // Given to nobody: no grant on the key and no role's list names one of its models (administrators have every key regardless).
    const grants = currentValue(input.config, input.staged, [
      'models',
      'providers',
      index,
      'grants',
    ]);
    const prefix = `${String(provider.id)}/`;
    const given =
      (Array.isArray(grants) && grants.length > 0) ||
      roleLists.some((list) => list.some((ref) => ref.startsWith(prefix)));
    if (!given) {
      items.push({
        id: `key:${String(provider.id)}:nobody`,
        level: 'warn',
        section: 'accounts',
        key: 'com_tenant_settings_pool_att_key_nobody',
        values: { name },
      });
    }
  }

  for (const retired of input.catalog?.retired ?? []) {
    if (retired.uses.length === 0) continue;
    items.push({
      id: `model:${retired.ref}:retired`,
      level: 'warn',
      section: 'accounts',
      key: 'com_tenant_settings_pool_att_model_retired',
      values: { model: retired.label, names: input.words.uses(retired.uses) },
    });
  }
  for (const provider of input.catalog?.providers ?? []) {
    if (provider.listable && provider.ok === false) {
      items.push({
        id: `read:${provider.id}`,
        level: 'warn',
        section: 'accounts',
        key: 'com_tenant_settings_pool_att_read_failed',
        values: { name: provider.label },
      });
    }
  }

  // A job on a plan that no account is given to fails closed (the learner skips, research answers an error): the same state as an
  // account given to nobody, seen from the other side.
  for (const row of jobRows(input.config, input.staged, input.jobs ?? [], input.accounts)) {
    const holder = row.job.holder;
    if (holder === undefined || row.payer.kind !== 'no_account') continue;
    items.push({
      id: `service:${holder}:account`,
      level: 'warn',
      section: 'accounts',
      key: 'com_tenant_settings_pool_att_service_no_account',
      values: { name: input.words.service(holder) },
    });
  }

  return items.sort((a, b) => Number(b.level === 'error') - Number(a.level === 'error'));
}
