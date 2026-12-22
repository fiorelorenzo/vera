import { useId, useState } from 'react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import type { Account, Grant } from '../accounts/types';
import { useAccountAccess } from '../accounts/useAccounts';
import type { Staged } from '../ops';
import type { CredentialRow, ModelCatalog, Path, ModelJob } from '../types';
import { CONTROL, Callout, ENTER, FormRow, SAVE } from '../ui';
import { problemText } from '../useTenantSettings';
import { AccessGrid } from './AccessGrid';
import { providerModels } from './catalogOps';
import { keyGrantEdits, keyGrants, sameGrants } from './grants';
import { ModelsTable } from './ModelsTable';
import { modelsOf, pickableRoles, tidyName } from './ops';
import { ProviderEditor } from './ProviderEditor';

type Config = Record<string, any>;

/** The longest name an administrator gives an account (the service's own limit). */
const NAME_MAX = 80;

/** The roles an account can be given to, from the configuration: every role that is not the administrators' (they have every model of a key) and `member`. */
const rolesOf = (config: Config): string[] => [
  ...pickableRoles(config).map(({ role }) => String(role.name)),
  'member',
];

type Shared = {
  config: Config;
  staged: Staged;
  catalog: ModelCatalog | undefined;
  jobs?: readonly ModelJob[];
  lang: string;
  /** `settings.write`: the models of the provider. */
  canWrite: boolean;
  /** `users.manage`: who uses the account. */
  canManage: boolean;
  onChange: (path: Path, value: unknown) => void;
  onDone: () => void;
};

/** The models of the provider behind an account, under their heading: on and off, hide, defaults, reading the list again. */
function ModelsSection({ provider, ...rest }: Shared & { provider: Config }) {
  const t = useLocalize();
  const heading = useId();
  return (
    <section
      aria-labelledby={heading}
      className="border-border-light flex flex-col gap-2 border-t pt-3"
    >
      <h4 id={heading} className="text-sm font-medium">
        {t('com_tenant_settings_pool_panel_models')}
      </h4>
      <ModelsTable
        providerId={String(provider.id)}
        config={rest.config}
        staged={rest.staged}
        catalog={rest.catalog}
        jobs={rest.jobs}
        lang={rest.lang}
        canWrite={rest.canWrite}
        canManage={rest.canManage}
        onChange={rest.onChange}
      />
    </section>
  );
}

/**
 * The panel a plan account opens: the name the administrator gives it and who uses it with which models, saved together at once (a
 * service call, not a staged edit), then the models of the plan's provider as the Models table draws them.
 */
export function PlanAccountPanel({
  account,
  provider,
  people,
  roles,
  services,
  ...shared
}: Shared & {
  account: Account;
  /** The provider of the account's plan, when the installation has one. */
  provider: Config | undefined;
  /** Emails an administrator can add; undefined when the answer is not an administrator's. */
  people: readonly string[] | undefined;
  roles: readonly string[] | undefined;
  services: readonly string[] | undefined;
}) {
  const t = useLocalize();
  const give = useAccountAccess();
  const nameId = useId();
  const heading = useId();
  const held = account.grants ?? [];
  const [name, setName] = useState(account.name ?? '');
  const [grants, setGrants] = useState<Grant[]>(held);
  const allowed = shared.canManage && people !== undefined;
  const dirty = tidyName(name) !== (account.name ?? '') || !sameGrants(grants, held);
  // What the service accepts: the models the plan's provider lists now, not the ones staged on and not saved yet.
  const models = modelsOf(provider).map(({ id, label }) => ({ id, label }));
  return (
    <div className={cn('flex flex-col gap-4', ENTER)}>
      <FormRow
        htmlFor={nameId}
        label={t('com_tenant_settings_pool_name_label')}
        help={t('com_tenant_settings_pool_name_help')}
      >
        <Input
          id={nameId}
          className={CONTROL}
          value={name}
          maxLength={NAME_MAX}
          disabled={!allowed}
          onChange={(e) => setName(e.target.value)}
        />
      </FormRow>

      <section aria-labelledby={heading} className="flex flex-col gap-2">
        <h4 id={heading} className="text-sm font-medium">
          {t('com_tenant_settings_pool_panel_uses')}
        </h4>
        <p className="text-text-secondary text-xs">
          {t('com_tenant_settings_pool_grid_help_plan')}
        </p>
        <AccessGrid
          grants={grants}
          models={models}
          people={people ?? []}
          roles={roles ?? []}
          services={services}
          emptyWarning={t('com_tenant_settings_pool_grid_nobody_plan')}
          disabled={!allowed}
          denied={t('com_tenant_settings_models_roles_denied')}
          onChange={setGrants}
        />
        {give.error ? (
          <Callout tone="error">
            {problemText(give.error) || t('com_tenant_settings_error')}
          </Callout>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            className={SAVE}
            loading={give.isLoading}
            disabled={!allowed || !dirty}
            onClick={() => give.mutate({ id: account.id, name: tidyName(name), grants })}
          >
            {t('com_ui_accounts_give_save')}
          </Button>
        </div>
      </section>

      {provider ? <ModelsSection provider={provider} {...shared} /> : null}

      <div className="border-border-light flex justify-end border-t pt-3">
        <Button type="button" variant="outline" className="min-h-11" onClick={shared.onDone}>
          {t('com_tenant_settings_models_done')}
        </Button>
      </div>
    </div>
  );
}

/**
 * The panel a key (or a plan nobody connected an account to yet) opens: who uses a key with which models, staged like every other edit
 * (the grants of the provider, and the role lists that migrate into them, in the same stage), the models of the provider, and its own
 * settings (name, address, key, model list, removal) as the provider editor draws them.
 */
export function ProviderPanel({
  provider,
  index,
  credential,
  revision,
  canKeys,
  removeBlocked,
  people,
  onRemove,
  onJob,
  ...shared
}: Shared & {
  provider: Config;
  index: number;
  credential: CredentialRow | undefined;
  revision: string;
  canKeys: boolean;
  removeBlocked: boolean;
  people: readonly string[] | undefined;
  onRemove: () => void;
  onJob: (id: string) => void;
}) {
  const t = useLocalize();
  const heading = useId();
  const { config, staged, onChange } = shared;
  const keyed = provider.kind !== 'subscription';
  const models = providerModels(config, staged, index, provider).map(({ id, label }) => ({
    id,
    label,
  }));
  return (
    <div className={cn('flex flex-col gap-4', ENTER)}>
      {keyed ? (
        <section aria-labelledby={heading} className="flex flex-col gap-2">
          <h4 id={heading} className="text-sm font-medium">
            {t('com_tenant_settings_pool_panel_uses')}
          </h4>
          <p className="text-text-secondary text-xs">
            {t('com_tenant_settings_pool_grid_help_key')}
          </p>
          <AccessGrid
            grants={keyGrants(config, staged, index)}
            models={models}
            people={people ?? []}
            roles={rolesOf(config)}
            emptyWarning={t('com_tenant_settings_pool_grid_nobody_key')}
            note={t('com_tenant_settings_pool_uses_admins')}
            disabled={!shared.canManage}
            denied={t('com_tenant_settings_models_roles_denied')}
            onChange={(next) => {
              for (const edit of keyGrantEdits(config, staged, index, next)) {
                onChange(edit.path, edit.value);
              }
            }}
          />
        </section>
      ) : null}

      <ModelsSection provider={provider} {...shared} />

      <ProviderEditor
        provider={provider}
        index={index}
        config={config}
        staged={staged}
        lang={shared.lang}
        revision={revision}
        canWrite={shared.canWrite}
        canKeys={canKeys}
        credential={credential}
        removeBlocked={removeBlocked}
        onChange={onChange}
        onRemove={onRemove}
        onJob={onJob}
        onDone={shared.onDone}
      />
    </div>
  );
}
