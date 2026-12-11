import { useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, DANGER, StepDialog } from '../ui';
import { problemText, useSaveChange } from '../useTenantSettings';
import type { SettingsState } from '../types';
import { buildRemoveProviderRequest, providersOf, splitRef } from './ops';

type Props = {
  providerId: string;
  state: SettingsState;
  onClose: () => void;
  onJob: (id: string) => void;
};

/**
 * Removing a provider, in one change sent at once: the provider, the roles' references to its models and, when the key is the head's own,
 * the key. The summary names each of those and how long applying takes; the service has the last word and its refusal is shown here.
 */
export function RemoveProviderDialog({ providerId, state, onClose, onJob }: Props) {
  const t = useLocalize();
  const save = useSaveChange();
  // What the summary says is fixed when the dialog opens: the list refreshes under it once the change lands.
  const [plan] = useState(() => {
    const provider = providersOf(state.config).find((p) => p.id === providerId);
    const request = buildRemoveProviderRequest(state.config, providerId, state.revision);
    const lists = [
      ...((state.config.roles ?? []) as Array<Record<string, any>>).map((role) => role.models),
      state.config.access?.member?.models,
    ].filter(
      (list) =>
        Array.isArray(list) && list.some((entry) => splitRef(entry)?.providerId === providerId),
    ).length;
    return {
      label: String(provider?.label ?? providerId),
      models: Array.isArray(provider?.models) ? provider.models.length : 0,
      hasKey: (request.credentials ?? []).length > 0,
      lists,
    };
  });

  const remove = () =>
    save.mutate(buildRemoveProviderRequest(state.config, providerId, state.revision), {
      onSuccess: (result) => {
        onClose();
        if (result.job) onJob(result.job.id);
      },
    });

  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('com_tenant_settings_models_remove_heading', { name: plan.label })}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {t('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={DANGER}
            loading={save.isLoading}
            onClick={remove}
          >
            {t('com_tenant_settings_models_remove_confirm')}
          </Button>
        </>
      }
    >
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>
          {t('com_tenant_settings_models_remove_what', { name: plan.label, count: plan.models })}
        </li>
        {plan.lists > 0 ? (
          <li>{t('com_tenant_settings_models_remove_lists', { count: plan.lists })}</li>
        ) : null}
        {plan.hasKey ? <li>{t('com_tenant_settings_models_remove_key')}</li> : null}
        <li>{t('com_tenant_settings_models_restart')}</li>
      </ul>
      {save.error ? (
        <Callout tone="error">{problemText(save.error) || t('com_tenant_settings_error')}</Callout>
      ) : null}
    </StepDialog>
  );
}
