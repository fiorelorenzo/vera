import { useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { isHostedAccount, serverTitle, voiceLabel } from '../labels';
import { Callout, DANGER, StepDialog } from '../ui';
import { problemText, useSaveChange } from '../useTenantSettings';
import type { SettingsState } from '../types';
import { usePersonalScope } from '../personalScope';
import { buildRemoveRequest, credentialRefOf, voiceIndexesUsing } from './ops';
import { useRemoveGoogleClient } from './wizard/google';

type Props = {
  /** The connector's server name. */
  name: string;
  /** The Settings state, or the person's own (`GET /connections`): the voices it lists, if any, are the only ones named. */
  state: SettingsState;
  lang: string;
  onClose: () => void;
  onJob: (id: string) => void;
};

/**
 * Removing a connector, in one change sent at once: the connector, its place on every voice and its key. The summary names each
 * of those and how long applying takes; the service has the last word and its refusal is shown here, in its own words.
 */
export function RemoveConnectorDialog({ name, state, lang, onClose, onJob }: Props) {
  const localize = useLocalize();
  const save = useSaveChange();
  const removeClient = useRemoveGoogleClient();
  // What the summary says is fixed when the dialog opens: the list refreshes under it once the change lands.
  const [plan] = useState(() => {
    const server = (state.config.servers ?? []).find((s: Record<string, any>) => s.name === name);
    return {
      title: server ? serverTitle(server, lang) : name,
      hosted: server !== undefined && isHostedAccount(server),
      voices: voiceIndexesUsing(state.config, name).map((at) =>
        voiceLabel(state.config.voices[at], lang),
      ),
      hasKey:
        server !== undefined &&
        Object.hasOwn(state.config.credentials ?? {}, credentialRefOf(server) ?? ''),
    };
  });

  const personal = usePersonalScope();
  const remove = () =>
    save.mutate(buildRemoveRequest(state.config, name, state.revision, personal), {
      onSuccess: (result) => {
        // A Google account's client file is the service's, kept under the account's name: it goes once the change that dropped the account is in
        // (the service refuses while the configuration still names it). Best effort: a failure is not the person's to handle.
        if (plan.hosted) removeClient.mutate(name);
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
      title={localize('com_tenant_settings_connectors_remove_heading', { name: plan.title })}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={DANGER}
            loading={save.isLoading}
            onClick={remove}
          >
            {localize('com_tenant_settings_connectors_remove_confirm')}
          </Button>
        </>
      }
    >
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>{localize('com_tenant_settings_connectors_remove_what', { name: plan.title })}</li>
        {plan.voices.length > 0 ? (
          <li>
            {localize('com_tenant_settings_connectors_remove_voices', {
              names: plan.voices.join(', '),
            })}
          </li>
        ) : null}
        {plan.hasKey ? <li>{localize('com_tenant_settings_connectors_remove_key')}</li> : null}
        <li>{localize('com_tenant_settings_connectors_restart')}</li>
      </ul>
      {save.error ? (
        <Callout tone="error">
          {problemText(save.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
