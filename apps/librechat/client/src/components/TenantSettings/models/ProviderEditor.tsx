import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { TextRow } from '../TextRow';
import { addressProblem } from '../connectors/ops';
import { currentValue } from '../ops';
import type { Staged } from '../ops';
import type { CredentialRow, Path } from '../types';
import { Callout, DANGER } from '../ui';
import { MANAGED_KINDS, hasKey, isKind, needsAddress, needsRegion } from './kinds';
import { providerKindName } from './kindUi';
import { KeyReplace } from './KeyReplace';
import { ModelsEditor } from './ModelsEditor';
import { grantsName, grantsPath, ownGrants, withoutModel } from './grants';
import { modelsOf, providersOf, usesOfProvider } from './ops';
import type { ProviderModel } from './ops';
import { useWords } from './uses';

const ADDRESS_TEXT = {
  scheme: 'com_tenant_settings_connectors_addr_scheme',
  space: 'com_tenant_settings_connectors_addr_space',
  malformed: 'com_tenant_settings_connectors_addr_malformed',
  userinfo: 'com_tenant_settings_connectors_addr_userinfo',
} as const;

type Props = {
  provider: Record<string, any>;
  index: number;
  config: Record<string, any>;
  staged: Staged;
  lang: string;
  revision: string;
  /** Holds `settings.write`. */
  canWrite: boolean;
  /** Holds `credentials.write`. */
  canKeys: boolean;
  /** The provider's own key, when its kind has one. */
  credential: CredentialRow | undefined;
  /** Unsaved edits elsewhere: removing sends at once and would leave them pointing at the wrong place. */
  removeBlocked: boolean;
  onChange: (path: Path, value: unknown) => void;
  onRemove: () => void;
  onJob: (id: string) => void;
  onDone: () => void;
};

/**
 * What can be changed about one provider: its name, its address or region, its key and its models. Name, address, region and models are
 * staged like any other edit (the page's review saves them); the key goes at once and is never staged, and removing is a dialog of its own.
 * A provider of a managed kind keeps its kind, id and key as the installation set them, and says so.
 */
export function ProviderEditor({
  provider,
  index,
  config,
  staged,
  lang,
  revision,
  canWrite,
  canKeys,
  credential,
  removeBlocked,
  onChange,
  onRemove,
  onJob,
  onDone,
}: Props) {
  const t = useLocalize();
  const words = useWords(config, lang);
  const id = String(provider.id);
  const kind = isKind(provider.kind) ? provider.kind : null;
  const managed = kind !== null && MANAGED_KINDS.includes(kind);
  const base: Path = ['models', 'providers', index];
  const path = (key: string): Path => [...base, key];
  const models =
    (currentValue(config, staged, path('models')) as ProviderModel[] | undefined) ??
    modelsOf(provider);
  const uses = usesOfProvider(config, id);
  const last = providersOf(config).length === 1;
  const gateway = kind === 'omp-gateway';
  let removeWhy: TranslationKeys | null = null;
  if (gateway) removeWhy = 'com_tenant_settings_models_remove_gateway';
  else if (last) removeWhy = 'com_tenant_settings_models_remove_last';
  let removeNote: string | null = null;
  if (removeWhy) removeNote = t(removeWhy);
  else if (uses.length > 0) {
    removeNote = t('com_tenant_settings_models_remove_in_use', { names: words(uses) });
  } else if (removeBlocked && canWrite) removeNote = t('com_tenant_settings_models_staged_block');

  const address = currentValue(config, staged, path('baseURL'));
  const addressText = typeof address === 'string' ? address : '';
  const addressBad = kind !== null && needsAddress(kind) ? addressProblem(addressText) : null;
  const addressMoved = typeof provider.baseURL === 'string' && addressText !== provider.baseURL;

  const section = 'mt-2 border-t border-border-light py-3';
  const plain = 'mt-0.5 text-sm text-text-secondary';
  let noKey: TranslationKeys = 'com_tenant_settings_models_key_none';
  if (gateway) noKey = 'com_tenant_settings_models_key_managed';
  else if (kind === 'subscription') noKey = 'com_tenant_settings_models_key_sub';
  let keyBody = <p className={plain}>{t(noKey)}</p>;
  if (kind !== null && hasKey(kind) && credential && !gateway) {
    keyBody = credential.editable ? (
      <>
        <p className="text-text-secondary mt-0.5 mb-2 text-xs">
          {t('com_tenant_settings_models_key_edit_help')}
        </p>
        <KeyReplace
          kind={kind}
          credential={credential.ref}
          revision={revision}
          canKeys={canKeys}
          hasValue={credential.set}
          onJob={onJob}
        />
      </>
    ) : (
      <p className={plain}>{t('com_tenant_settings_models_key_managed')}</p>
    );
  }
  return (
    <div className="border-border-light border-t pb-3">
      {managed ? (
        <Callout tone="info" className="mt-3">
          {t('com_tenant_settings_models_managed_gateway')}
        </Callout>
      ) : null}
      <p className="text-text-secondary pt-3 text-xs">
        {t('com_tenant_settings_models_facts', {
          kind: kind === null ? String(provider.kind) : t(providerKindName(kind, provider.service)),
          id,
        })}
      </p>

      <TextRow
        id={`prov-${id}-label`}
        label={t('com_tenant_settings_models_name_label')}
        path={path('label')}
        config={config}
        staged={staged}
        onChange={onChange}
        disabled={!canWrite}
      />
      {kind !== null && needsAddress(kind) && !managed ? (
        <TextRow
          id={`prov-${id}-address`}
          label={t('com_tenant_settings_models_addr_label')}
          help={t('com_tenant_settings_models_addr_edit_help')}
          path={path('baseURL')}
          config={config}
          staged={staged}
          onChange={onChange}
          disabled={!canWrite}
          problem={addressBad && addressBad !== 'empty' ? t(ADDRESS_TEXT[addressBad]) : null}
        />
      ) : null}
      {addressMoved ? (
        <Callout tone="warn" className="mb-2">
          {t('com_tenant_settings_models_addr_moved')}
        </Callout>
      ) : null}
      {kind !== null && needsRegion(kind) ? (
        <TextRow
          id={`prov-${id}-region`}
          label={t('com_tenant_settings_models_region_label')}
          path={path('region')}
          config={config}
          staged={staged}
          onChange={onChange}
          disabled={!canWrite}
        />
      ) : null}

      <div className={section}>
        <h4 className="text-sm font-medium">{t('com_tenant_settings_models_key_title')}</h4>
        {keyBody}
      </div>

      <div className={section}>
        <h4 className="text-sm font-medium">{t('com_tenant_settings_models_models_title')}</h4>
        <p className="text-text-secondary mt-0.5 mb-2 text-xs">
          {t('com_tenant_settings_models_models_help')}
        </p>
        <ModelsEditor
          providerId={id}
          models={models}
          config={config}
          lang={lang}
          canWrite={canWrite}
          onChange={(next) => {
            onChange(path('models'), next);
            // A grant that names a model the provider no longer lists is refused: the grants this removal leaves behind go in the same stage.
            const gone = models.filter((model) => !next.some((entry) => entry.id === model.id));
            if (gone.some((model) => grantsName(config, staged, index, model.id))) {
              onChange(
                grantsPath(index),
                gone.reduce(
                  (grants, model) => withoutModel(grants, model.id),
                  ownGrants(config, staged, index),
                ),
              );
            }
          }}
        />
      </div>

      <div className="border-border-light flex flex-wrap items-center gap-2 border-t pt-3">
        <Button
          type="button"
          variant="outline"
          className={DANGER}
          disabled={!canWrite || removeBlocked || removeWhy !== null || uses.length > 0}
          onClick={onRemove}
        >
          {t('com_tenant_settings_models_remove')}
        </Button>
        <Button type="button" variant="outline" className="ml-auto min-h-11" onClick={onDone}>
          {t('com_tenant_settings_models_done')}
        </Button>
      </div>
      {removeNote ? <p className="text-text-secondary mt-2 text-xs">{removeNote}</p> : null}
    </div>
  );
}
