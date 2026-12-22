import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { CredentialRow } from '../CredentialRow';
import { isDatabaseConnector, voiceLabel } from '../labels';
import { currentValue } from '../ops';
import type { Staged, ToolCatalog } from '../ops';
import { Callout, Checklist, DANGER } from '../ui';
import type { PickOption } from '../ui';
import type { CredentialRow as Row, Path } from '../types';
import { MachineScope } from './MachineScope';
import { isPattern, toolLabel } from './ops';

type Config = Record<string, any>;

type Props = {
  server: Config;
  index: number;
  config: Config;
  staged: Staged;
  catalog: ToolCatalog;
  lang: string;
  /** Holds `settings.write`. */
  canWrite: boolean;
  /** Holds `credentials.write`. */
  canKeys: boolean;
  /** Holds `users.manage`: everyone's machines can be listed. */
  canPeople: boolean;
  /** The connector's own key, when it has one. */
  credential: Row | undefined;
  /** Unsaved edits elsewhere: removing sends at once and would leave them pointing at the wrong place. */
  removeBlocked: boolean;
  onChange: (path: Path, value: unknown) => void;
  onRemove: () => void;
  onDone: () => void;
};

/** As the Settings service reads it (`isLocalService`): on the installation's own address and not one it hosts for a person. */
function isLocalService(server: Config): boolean {
  if (server.transport?.kind !== 'streamable-http' || server.hosted !== undefined) return false;
  const host = /^https?:\/\/(\[[^\]]*\]|[^/:]+)/.exec(String(server.transport.url))?.[1] ?? '';
  return (
    host === '[::1]' ||
    host === 'host.docker.internal' ||
    /^127\./.test(host) ||
    !host.includes('.')
  );
}

/**
 * What can be changed about one connector: who may use it, which of its actions ask first, its key, and removing it. The two
 * lists are staged like any other edit (the page's own review saves them); the key and the removal go at once.
 */
export function ConnectorEditor({
  server,
  index,
  config,
  staged,
  catalog,
  lang,
  canWrite,
  canKeys,
  canPeople,
  credential,
  removeBlocked,
  onChange,
  onRemove,
  onDone,
}: Props) {
  const localize = useLocalize();
  const voices: Config[] = config.voices ?? [];
  const name = String(server.name);

  const mounted = (at: number): string[] =>
    (currentValue(config, staged, ['voices', at, 'servers']) as string[] | undefined) ?? [];
  const using = voices
    .filter((_, at) => mounted(at).includes(name))
    .map((voice) => String(voice.id));

  const setVoices = (next: string[]) => {
    voices.forEach((voice, at) => {
      const list = mounted(at);
      const has = list.includes(name);
      const wants = next.includes(String(voice.id));
      if (has !== wants) {
        onChange(
          ['voices', at, 'servers'],
          wants ? [...list, name] : list.filter((s) => s !== name),
        );
      }
    });
  };

  const machinesPath: Path = ['servers', index, 'machines'];

  const askPath: Path = ['servers', index, 'approval', 'ask'];
  const ask = (currentValue(config, staged, askPath) as string[] | undefined) ?? [];
  const tools = catalog.servers[name] ?? [];
  const toolOptions: PickOption[] = [
    ...tools.map((tool) => ({ value: tool.name, label: toolLabel(tool.name) })),
    // A pattern the installation wrote (`create_*`) stays visible and can be taken away.
    ...ask
      .filter((value) => isPattern(value) && !tools.some((tool) => tool.name === value))
      .map((value) => ({
        value,
        label: localize('com_tenant_settings_connectors_ask_pattern', { pattern: value }),
      })),
  ];

  const keyed = server.auth?.kind === 'header';
  // A PostgreSQL connector keeps its whole connection as one sealed credential: it cannot be edited in place, only replaced.
  const database = isDatabaseConnector(server);
  const signsInThemselves = server.auth?.kind === 'oauth' || server.auth?.kind === 'oauth-user';
  let noKeyNote: TranslationKeys = 'com_tenant_settings_connectors_key_none';
  if (database) noKeyNote = 'com_tenant_settings_pg_edit_note';
  else if (signsInThemselves) noKeyNote = 'com_tenant_settings_connectors_key_person';
  // A key the installation keeps (a file of another folder) cannot be removed with the connector from here: the service refuses it.
  const keyIsTheInstallations = credential !== undefined && !credential.editable;

  return (
    <div className="border-border-light border-t pb-3">
      <Checklist
        legend={localize('com_tenant_settings_connectors_who_title')}
        help={localize('com_tenant_settings_connectors_who_help')}
        empty={localize('com_tenant_settings_connectors_who_empty')}
        options={voices.map((voice) => ({
          value: String(voice.id),
          label: voiceLabel(voice, lang),
        }))}
        value={using}
        onChange={setVoices}
        disabled={!canWrite}
      />
      {using.length === 0 ? (
        <Callout tone="warn">{localize('com_tenant_settings_connectors_who_last')}</Callout>
      ) : null}

      <div className="border-border-light mt-2 border-t">
        <Checklist
          legend={localize('com_tenant_settings_connectors_ask_title')}
          help={localize('com_tenant_settings_connectors_ask_help')}
          empty={localize('com_tenant_settings_connectors_ask_empty')}
          options={toolOptions}
          value={ask}
          onChange={(next) => onChange(askPath, next)}
          disabled={!canWrite}
        />
      </div>

      <MachineScope
        value={currentValue(config, staged, machinesPath)}
        unset={
          name === 'websearch' || using.length === 0 || isLocalService(server) ? 'none' : 'all'
        }
        canList={canPeople}
        disabled={!canWrite}
        onChange={(next) => onChange(machinesPath, next)}
      />

      <div className="border-border-light mt-2 border-t py-3">
        <h4 className="text-sm font-medium">
          {localize('com_tenant_settings_connectors_key_title')}
        </h4>
        {keyed && credential ? (
          <>
            <p className="text-text-secondary mt-0.5 text-xs">
              {localize('com_tenant_settings_connectors_key_help')}
            </p>
            <ul>
              <CredentialRow
                row={credential}
                canWrite={canKeys}
                title={localize('com_tenant_settings_cred_title_key')}
              />
            </ul>
            {!canKeys ? (
              <p className="text-text-secondary text-xs">
                {localize('com_tenant_settings_connectors_need_keys')}
              </p>
            ) : null}
          </>
        ) : (
          <p className="text-text-secondary mt-0.5 text-sm">{localize(noKeyNote)}</p>
        )}
      </div>

      <div className="border-border-light flex flex-wrap items-center gap-2 border-t pt-3">
        <Button
          type="button"
          variant="outline"
          className={DANGER}
          disabled={
            !canWrite ||
            removeBlocked ||
            keyIsTheInstallations ||
            (credential !== undefined && !canKeys)
          }
          onClick={onRemove}
        >
          {localize('com_tenant_settings_connectors_remove')}
        </Button>
        <Button type="button" variant="outline" className="ml-auto min-h-11" onClick={onDone}>
          {localize('com_tenant_settings_connectors_done')}
        </Button>
      </div>
      {removeBlocked && canWrite ? (
        <p className="text-text-secondary mt-2 text-xs">
          {localize('com_tenant_settings_connectors_staged_block')}
        </p>
      ) : null}
      {keyIsTheInstallations ? (
        <p className="text-text-secondary mt-2 text-xs">
          {localize('com_tenant_settings_connectors_remove_managed')}
        </p>
      ) : null}
    </div>
  );
}
