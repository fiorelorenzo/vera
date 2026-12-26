import { useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { voiceLabel } from '~/components/TenantSettings/labels';
import { KeyReplace } from '~/components/TenantSettings/models/KeyReplace';
import { Callout, Checklist, DANGER, SAVE } from '~/components/TenantSettings/ui';
import type { PickOption } from '~/components/TenantSettings/ui';
import { isDatabaseConnector } from '~/components/TenantSettings/labels';
import { problemText, useSaveChange } from '~/components/TenantSettings/useTenantSettings';
import { useCheckConnector } from '~/components/TenantSettings/connectors/wizard/api';
import { credentialRefOf, isPattern, toolLabel } from '~/components/TenantSettings/connectors/ops';
import type { ConnectionsState } from '~/components/TenantSettings/types';
import type { TranslationKeys } from '~/hooks';
import { buildEditRequest, sameActions } from './ops';

type Props = {
  server: Record<string, any>;
  /** The connector's place in `state.config.servers` (the page's own list is index aligned with the installation's). */
  index: number;
  state: ConnectionsState;
  lang: string;
  /** The ids of the person's voices that use it now. */
  mounted: string[];
  onRemove: () => void;
  onDone: () => void;
  onJob: (id: string) => void;
};

/**
 * What a person can change about a connector of their own: the voices that use it, which of its actions ask first, its key, and
 * removing it. The voices and the actions are saved with one button (one change, to the person's own route); the key and the removal go at once.
 */
export function PersonalEditor({
  server,
  index,
  state,
  lang,
  mounted,
  onRemove,
  onDone,
  onJob,
}: Props) {
  const localize = useLocalize();
  const save = useSaveChange();
  const read = useCheckConnector();
  const name = String(server.name);
  const saved: string[] = server.approval?.ask ?? [];
  const [draft, setDraft] = useState<string[] | null>(null);
  const [voicesDraft, setVoicesDraft] = useState<string[] | null>(null);
  const [done, setDone] = useState(false);
  const ask = draft ?? saved;
  const usedBy = voicesDraft ?? mounted;
  const askChanged = draft !== null && !sameActions(draft, saved);
  const voicesChanged = voicesDraft !== null && !sameActions(voicesDraft, mounted);
  const changed = (askChanged || voicesChanged) && usedBy.length > 0;

  // The actions the connector offers, read from the connector itself when the person asks: the service keeps no list a person may read.
  const tools = read.data?.tools ?? [];
  const options: PickOption[] = [
    ...tools.map((tool) => ({ value: tool.name, label: toolLabel(tool.name) })),
    // A pattern the installation wrote (`create_*`) stays visible and can be taken away.
    ...ask
      .filter((value) => isPattern(value) && !tools.some((tool) => tool.name === value))
      .map((value) => ({
        value,
        label: localize('com_tenant_settings_connectors_ask_pattern', { pattern: value }),
      })),
  ];

  const submit = () => {
    if (!changed) return;
    setDone(false);
    save.mutate(
      buildEditRequest(
        index,
        name,
        askChanged ? ask : null,
        voicesChanged ? usedBy : null,
        state.revision,
      ),
      {
        onSuccess: (result) => {
          setDraft(null);
          setVoicesDraft(null);
          setDone(true);
          if (result.job) onJob(result.job.id);
        },
      },
    );
  };

  const ref = credentialRefOf(server);
  const credential = state.credentials.find((row) => row.ref === ref);
  const keyed = server.auth?.kind === 'header';
  const database = isDatabaseConnector(server);
  const signsInThemselves = server.auth?.kind === 'oauth' || server.auth?.kind === 'oauth-user';
  let noKeyNote: TranslationKeys = 'com_tenant_settings_connectors_key_none';
  if (database) noKeyNote = 'com_tenant_settings_pg_edit_note';
  else if (signsInThemselves) noKeyNote = 'com_tenant_settings_connectors_key_person';
  // Replacing a key is `credentials.write`; removing the connector with its key is not.
  const canKeys = state.ownKeys === true || state.capabilities.includes('credentials.write');

  return (
    <div className="border-border-light border-t pb-3" data-testid={`personal-editor-${name}`}>
      <Checklist
        legend={localize('com_connections_editor_voices_title')}
        help={localize('com_connections_editor_voices_help')}
        empty={localize('com_tenant_settings_connectors_who_empty')}
        options={(state.voices ?? []).map((voice) => ({
          value: voice.id,
          label: voiceLabel(voice as Record<string, any>, lang),
          hint: voice.client ? localize('com_connections_editor_voices_client') : undefined,
        }))}
        value={usedBy}
        onChange={(next) => {
          setDone(false);
          setVoicesDraft(next);
        }}
      />
      {usedBy.length === 0 ? (
        <p role="alert" className="text-status-error mb-2 text-xs">
          {localize('com_tenant_settings_connectors_add_who_none')}
        </p>
      ) : null}
      <Checklist
        legend={localize('com_tenant_settings_connectors_ask_title')}
        help={localize('com_tenant_settings_connectors_ask_help')}
        empty={localize('com_tenant_settings_connectors_ask_empty')}
        options={options}
        value={ask}
        onChange={(next) => {
          setDone(false);
          setDraft(next);
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          loading={read.isLoading}
          onClick={() => read.mutate({ server: name })}
        >
          {read.isLoading
            ? localize('com_connections_editor_reading')
            : localize('com_connections_editor_read')}
        </Button>
        <Button
          type="button"
          className={SAVE}
          loading={save.isLoading}
          disabled={!changed}
          onClick={submit}
        >
          {localize('com_connections_editor_save')}
        </Button>
      </div>
      {read.data && read.data.state !== 'connected' ? (
        <p role="status" className="text-text-secondary mt-2 text-xs">
          {localize('com_connections_editor_read_none')}
        </p>
      ) : null}
      {read.isError ? (
        <p role="alert" className="text-status-error mt-2 text-sm">
          {localize('com_connections_editor_read_failed')}
        </p>
      ) : null}
      {done && !save.error ? (
        <p role="status" className="text-text-secondary mt-2 text-xs">
          {localize('com_connections_editor_saved')}
        </p>
      ) : null}
      {save.error ? (
        <Callout tone="error" className="mt-2">
          {problemText(save.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}

      <div className="border-border-light mt-2 border-t py-3">
        <h4 className="text-sm font-medium">
          {localize('com_tenant_settings_connectors_key_title')}
        </h4>
        {keyed && credential ? (
          <>
            <p className="text-text-secondary mt-0.5 text-xs">
              {localize('com_tenant_settings_connectors_key_help')}
            </p>
            <div className="mt-2">
              <KeyReplace
                kind="connector"
                credential={credential.ref}
                revision={state.revision}
                canKeys={canKeys}
                hasValue={credential.set}
                onJob={onJob}
              />
            </div>
          </>
        ) : (
          <p className="text-text-secondary mt-0.5 text-sm">{localize(noKeyNote)}</p>
        )}
      </div>

      <div className="border-border-light flex flex-wrap items-center gap-2 border-t pt-3">
        <Button type="button" variant="outline" className={DANGER} onClick={onRemove}>
          {localize('com_tenant_settings_connectors_remove')}
        </Button>
        <Button type="button" variant="outline" className="ml-auto min-h-11" onClick={onDone}>
          {localize('com_tenant_settings_connectors_done')}
        </Button>
      </div>
    </div>
  );
}
