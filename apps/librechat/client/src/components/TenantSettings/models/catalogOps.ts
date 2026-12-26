import { currentValue } from '../ops';
import type { Staged } from '../ops';
import type { ModelCatalogProvider, Path } from '../types';
import { grantsName, grantsPath, ownGrants, withoutModel } from './grants';
import { modelsOf, pickableRoles, providersOf, refOf, roleModels, roleModelsPath } from './ops';
import type { ProviderModel } from './ops';

/**
 * The catalog block's pure rules: the words for a failed read, the provider's model list after enabling or removing a model, and the
 * edits that take a model out of every list that holds it. No React; the service still judges what is saved.
 */

type Config = Record<string, any>;

/** The label key of each reason a read of a provider's list failed (`code` of the catalog, `docs/develop/servers/settings.md`). */
export const READ_CODES = {
  auth: 'com_tenant_settings_models_catalog_code_auth',
  no_key: 'com_tenant_settings_models_catalog_code_no_key',
  timeout: 'com_tenant_settings_models_catalog_code_timeout',
  unreachable: 'com_tenant_settings_models_catalog_code_unreachable',
  blocked: 'com_tenant_settings_models_catalog_code_blocked',
  bad_url: 'com_tenant_settings_models_catalog_code_bad_url',
  empty: 'com_tenant_settings_models_catalog_code_empty',
  unreadable: 'com_tenant_settings_models_catalog_code_unreadable',
  rate_limited: 'com_tenant_settings_models_catalog_code_rate_limited',
  server: 'com_tenant_settings_models_catalog_code_server',
  refused: 'com_tenant_settings_models_catalog_code_refused',
  certificate: 'com_tenant_settings_models_catalog_code_certificate',
  not_configured: 'com_tenant_settings_models_catalog_code_not_configured',
  proxy_error: 'com_tenant_settings_models_catalog_code_proxy_error',
} as const;

export const READ_CODE_FALLBACK = 'com_tenant_settings_models_catalog_code_failed';

/** The label key for a failure code; the generic sentence for a code this page does not know. */
export const readCodeKey = (code: string | undefined) =>
  code !== undefined && Object.prototype.hasOwnProperty.call(READ_CODES, code)
    ? READ_CODES[code as keyof typeof READ_CODES]
    : READ_CODE_FALLBACK;

/** The provider's models as the person would save them now: the staged list when there is one, else the saved one. */
export function providerModels(
  config: Config,
  staged: Staged,
  index: number,
  fallback?: Config,
): ProviderModel[] {
  const value = currentValue(config, staged, ['models', 'providers', index, 'models']);
  return Array.isArray(value) ? (value as ProviderModel[]) : modelsOf(fallback);
}

/** The list with one model appended (a model already in it is not added twice). */
export const withEnabled = (
  models: readonly ProviderModel[],
  model: { id: string; label: string },
): ProviderModel[] =>
  models.some((m) => m.id === model.id)
    ? [...models]
    : [...models, { id: model.id, label: model.label }];

/** A catalog provider's place among the configuration's providers, or -1 (it is not there: nothing can be staged for it). */
export const providerIndex = (providers: readonly Config[], id: string): number =>
  providers.findIndex((p) => String(p.id) === id);

export type StagedEdit = { path: Path; value: unknown };

/**
 * The edits that take a model out of the catalog: out of its provider's `models`, out of every role's and the member list that holds it
 * and out of every grant of that provider that names it (a list or a grant that names a model nobody serves is refused, so it all goes
 * in the same change); a grant left with no model is dropped. Lists and grants that do not hold it are left alone.
 */
export function removalEdits(
  config: Config,
  staged: Staged,
  index: number,
  providerId: string,
  modelId: string,
  provider?: Config,
): StagedEdit[] {
  const ref = refOf(providerId, modelId);
  const edits: StagedEdit[] = [
    {
      path: ['models', 'providers', index, 'models'],
      value: providerModels(config, staged, index, provider).filter((m) => m.id !== modelId),
    },
  ];
  if (grantsName(config, staged, index, modelId)) {
    edits.push({
      path: grantsPath(index),
      value: withoutModel(ownGrants(config, staged, index), modelId),
    });
  }
  const targets: Array<number | 'member'> = [
    ...pickableRoles(config).map(({ index: i }) => i),
    'member',
  ];
  for (const target of targets) {
    const list = roleModels(config, staged, target);
    if (list.includes(ref)) {
      edits.push({ path: roleModelsPath(target), value: list.filter((entry) => entry !== ref) });
    }
  }
  return edits;
}

/** Whether any role, the member list or an explicit grant of the provider holds the model (staged edits included). */
export const heldByLists = (
  config: Config,
  staged: Staged,
  providerId: string,
  modelId: string,
): boolean => {
  const ref = refOf(providerId, modelId);
  const index = providerIndex(providersOf(config), providerId);
  return (
    (index >= 0 && grantsName(config, staged, index, modelId)) ||
    [...pickableRoles(config).map(({ index: i }) => i), 'member' as const].some((target) =>
      roleModels(config, staged, target).includes(ref),
    )
  );
};

/** What a catalog row is, once the staged edits are read over it. */
export type RowState = 'enabled' | 'staged_on' | 'staged_off' | 'new' | 'available' | 'hidden';

export function rowState(
  model: ModelCatalogProvider['models'][number],
  stagedIds: ReadonlySet<string>,
): RowState {
  if (model.enabled) return stagedIds.has(model.id) ? 'enabled' : 'staged_off';
  if (stagedIds.has(model.id)) return 'staged_on';
  if (model.hidden) return 'hidden';
  return model.new ? 'new' : 'available';
}
