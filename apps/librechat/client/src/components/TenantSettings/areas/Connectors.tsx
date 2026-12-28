import { useEffect, useState } from 'react';
import { Plug } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { cn } from '~/utils';
import { useLocalize } from '~/hooks';
import { CredentialRow } from '../CredentialRow';
import {
  heldBy,
  isDatabaseConnector,
  isHeadConnector,
  isHostedAccount,
  serverTitle,
} from '../labels';
import type { Capability } from '../labels';
import { stagedCount } from '../ops';
import { errorStatus } from '../useTenantSettings';
import { AreaIntro, Block, Callout } from '../ui';
import { Grid } from '../models/Grid';
import { ConnectWizard } from '../connectors/ConnectWizard';
import { OwnerChoice } from '../connectors/OwnerChoice';
import { PersonalConnectors } from '../connectors/PersonalConnectors';
import { CustomWizard } from '../connectors/CustomWizard';
import { ConnectorEditor } from '../connectors/ConnectorEditor';
import { ConnectorRow, failureOf } from '../connectors/ConnectorRow';
import { ConnectorStrip } from '../connectors/ConnectorStrip';
import { ChangedTools } from '../connectors/ChangedTools';
import { attentionOf } from '../connectors/attention';
import { Fold } from '../connectors/Fold';
import { RemoveConnectorDialog } from '../connectors/RemoveConnectorDialog';
import { WIZARD_KEYS, rememberedWizard } from '../connectors/wizard/common';
import { useCatalog } from '../connectors/wizard/api';
import { credentialRefOf, keyStatus, voiceIndexesUsing } from '../connectors/ops';
import { LinkedAccountsBlock } from '../linked/LinkedAccounts';
import { ToolUse } from '../connectors/ToolUse';
import { useLinkedAccounts } from '../useLinkedAccounts';
import type { AreaProps } from './types';

type Door = 'supported' | 'custom';

/**
 * Connectors: the outside services the assistant can use. The ones added from the page are listed with who uses them and
 * whether they work, edited in place and removed in one change; the installation's own services are not connectors and are not listed (features in Features, browser mounts in Browsers); the keys it
 * keeps are folded at the bottom. Adding is one button that replaces the list, in the same page, first with the question of whose the connector is, then
 * with a wizard: the list of supported connectors for a person who holds `connectors.add_supported`, the address for one who holds
 * `connectors.add_custom` (both: the list, with one more card for the address). A connector of one's own is added on the person's Connections page, whose wizard
 * makes it theirs, so that answer leads there. The wizard's place is in the address, so leaving and coming back, a reload or the head's restart resume it.
 */
export default function Connectors(p: AreaProps) {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [removing, setRemoving] = useState<string | null>(null);
  const linked = useLinkedAccounts();

  const servers: Array<Record<string, any>> = p.state.config.servers ?? [];
  const voices: Array<Record<string, any>> = p.state.config.voices ?? [];
  const mine = servers.flatMap((server, index) =>
    isHeadConnector(server) ? [{ server, index }] : [],
  );
  const ownRefs = new Set(mine.flatMap(({ server }) => credentialRefOf(server) ?? []));
  const installationKeys = p.state.credentials.filter((row) => !ownRefs.has(row.ref));

  const canKeys = p.state.capabilities.includes('credentials.write');
  const canPeople = p.state.capabilities.includes('users.manage');
  // A dialog that saves at once moves the revision and the list indexes under any edit still waiting to be saved.
  const waiting = stagedCount(p.staged) > 0;
  // Adding is two capabilities of their own: the list of supported connectors, and any address. `settings.write` holds both.
  const holds = (capability: Capability) =>
    p.state.capabilities.includes(capability) ||
    heldBy(capability, p.state.capabilities) !== undefined;
  const may = {
    supported: holds('connectors.add_supported'),
    custom: holds('connectors.add_custom'),
  };
  const mayAdd = may.supported || may.custom;
  const asked = params.get('add');
  let door: Door | null = null;
  if (asked === 'supported' && may.supported) door = 'supported';
  else if (asked === 'custom' && may.custom) door = 'custom';
  /** The first step of a door: the list of supported connectors, or the address. */
  const firstStep = (which: Door) => (which === 'supported' ? 'choose' : 'address');
  /** The door a new connector goes through: the list when the person holds it, else the address. */
  const addDoor: Door = may.supported ? 'supported' : 'custom';
  /** Replaces the wizard's parameters in the address with `set`, so Back leaves the area's flow instead of walking it. */
  const place = (set: Record<string, string>) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const name of WIZARD_KEYS) next.delete(name);
        for (const [name, value] of Object.entries(set)) next.set(name, value);
        return next;
      },
      { replace: true },
    );
  /** The wizard to open, and where it starts. */
  const open = (which: Door, extra: Record<string, string> = {}) =>
    place({ add: which, step: firstStep(which), ...extra });
  /** One's own connector is added from the person's Connections page, at the same first step. */
  const addMine = () =>
    navigate(`/settings?area=my-connections&add=${addDoor}&step=${firstStep(addDoor)}`);
  // Coming back to the area with a wizard left open (the person went to another area, or the page was reloaded away) resumes it.
  useEffect(() => {
    if (params.has('add')) return;
    const saved = rememberedWizard();
    if (!saved) return;
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        new URLSearchParams(saved).forEach((value, name) => next.append(name, value));
        return next;
      },
      { replace: true },
    );
    // Once, when the area opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** In the area's header the button starts its line; in the empty state it sits in the middle, under the sentence, with its reason. */
  const addButton = (centered: boolean) => (
    <div
      className={cn('flex flex-col gap-1', centered ? 'items-center text-center' : 'items-start')}
    >
      <Button
        type="button"
        className="min-h-11"
        disabled={!mayAdd}
        onClick={() => place({ add: 'whose' })}
      >
        {localize('com_tenant_settings_connectors_add')}
      </Button>
      {!mayAdd ? (
        <p className="text-text-secondary max-w-xs text-xs">
          {localize('com_tenant_settings_cw_denied_add')}
        </p>
      ) : null}
    </div>
  );

  // A Google account and a PostgreSQL database are checked by the head as the person, with the catalog's one read call; the list is read only when there is one.
  const hosted = mine.some(({ server }) => isHostedAccount(server) || isDatabaseConnector(server));
  const entries = useCatalog(hosted).data?.entries;
  const checkOf = (server: Record<string, any>) => {
    let kind: 'database' | 'hosted' | null = null;
    if (isDatabaseConnector(server)) kind = 'database';
    else if (isHostedAccount(server)) kind = 'hosted';
    const entry = entries?.find((each) => each.auth.kind === kind);
    return entry ? { tool: entry.check.tool, arguments: entry.check.arguments } : {};
  };
  /** Reopens the wizard on a connector: a Google account at its sign-in, any other at its check. */
  const reopen = (name: string) => {
    const server = servers.find((each) => String(each.name) === name);
    if (server && isHostedAccount(server)) {
      open('supported', { catalog: 'google-workspace', server: name, step: 'signin' });
    } else {
      open(may.supported ? 'supported' : 'custom', { step: 'check', server: name });
    }
  };
  /** Whether the person holds the wizard a connector's Finish or Sign in reopens: the list's for a Google account. */
  const mayFinish = (server: Record<string, any>) =>
    isHostedAccount(server) ? may.supported : mayAdd;
  const attention = attentionOf({
    connectors: mine.map(({ server }) => ({
      name: String(server.name),
      title: serverTitle(server, p.lang),
      status: keyStatus(server, p.state.credentials),
      check: p.state.connectorChecks?.[String(server.name)],
      finish: mayFinish(server),
    })),
    failure: (check) => failureOf(localize, check),
    canFinish: mayAdd,
  });

  if (asked === 'whose' && mayAdd) {
    return (
      <div>
        <AreaIntro
          title={localize('com_tenant_settings_connectors_title')}
          text={localize('com_tenant_settings_connectors_intro')}
        />
        <OwnerChoice
          onInstallation={() => open(addDoor)}
          onMine={addMine}
          onCancel={() => place({})}
        />
      </div>
    );
  }

  if (door !== null) {
    return (
      <div>
        <AreaIntro
          title={localize('com_tenant_settings_connectors_title')}
          text={localize('com_tenant_settings_connectors_intro')}
        />
        {door === 'supported' ? (
          <ConnectWizard
            state={p.state}
            lang={p.lang}
            onByAddress={may.custom ? () => open('custom') : undefined}
            onJob={p.onJob}
          />
        ) : (
          <CustomWizard state={p.state} lang={p.lang} onJob={p.onJob} />
        )}
      </div>
    );
  }

  return (
    <div>
      <AreaIntro
        title={localize('com_tenant_settings_connectors_title')}
        text={localize('com_tenant_settings_connectors_intro')}
        action={mine.length > 0 ? addButton(false) : undefined}
      />

      {!p.canWrite && !mayAdd ? (
        <Callout tone="info" className="mb-4">
          {localize('com_tenant_settings_connectors_need_write')}
        </Callout>
      ) : null}

      <ChangedTools
        changes={p.state.toolWatch ?? {}}
        unreadable={p.state.toolDigestsUnreadable}
        canDismiss={p.canWrite}
        titleOf={(name) => {
          const server = servers.find((each) => String(each.name) === name);
          return server ? serverTitle(server, p.lang) : name;
        }}
      />
      <ConnectorStrip items={attention} onFinish={reopen} />
      <LinkedAccountsBlock
        answer={linked.data}
        failed={linked.isError && errorStatus(linked.error) !== 404}
        onJob={p.onJob}
      />

      <Block
        title={localize('com_tenant_settings_connectors_mine_title')}
        help={localize('com_tenant_settings_connectors_mine_help')}
      >
        {mine.length === 0 ? (
          <EmptyState
            icon={Plug}
            description={localize('com_tenant_settings_connectors_empty')}
            action={addButton(true)}
          />
        ) : (
          <Grid
            label={localize('com_tenant_settings_connectors_mine_title')}
            columns="connectors"
            testId="connectors-grid"
            headers={[
              { id: 'name', label: localize('com_tenant_settings_cw_col_connector') },
              { id: 'state', label: localize('com_tenant_settings_cw_col_state') },
              { id: 'tools', label: localize('com_tenant_settings_cw_col_tools') },
              { id: 'used', label: localize('com_tenant_settings_cw_col_used') },
              { id: 'actions', label: localize('com_tenant_settings_pool_col_actions') },
            ]}
          >
            {mine.map(({ server, index }) => {
              const ref = credentialRefOf(server);
              const credential = p.state.credentials.find((row) => row.ref === ref);
              return (
                <ConnectorRow
                  key={String(server.name)}
                  server={server}
                  lang={p.lang}
                  status={keyStatus(server, p.state.credentials)}
                  voices={voiceIndexesUsing(p.state.config, String(server.name)).map(
                    (at) => voices[at],
                  )}
                  canTest={p.canWrite}
                  check={p.state.connectorChecks?.[String(server.name)]}
                  outage={p.state.outages?.[String(server.name)]}
                  headCheck={checkOf(server)}
                  onFinish={mayFinish(server) ? () => reopen(String(server.name)) : undefined}
                >
                  {(close) => (
                    <ConnectorEditor
                      server={server}
                      index={index}
                      config={p.state.config}
                      staged={p.staged}
                      catalog={p.catalog}
                      lang={p.lang}
                      canWrite={p.canWrite}
                      canKeys={canKeys}
                      canPeople={canPeople}
                      credential={credential}
                      removeBlocked={waiting}
                      onChange={p.onChange}
                      onRemove={() => setRemoving(String(server.name))}
                      onDone={close}
                    />
                  )}
                </ConnectorRow>
              );
            })}
          </Grid>
        )}
      </Block>

      <ToolUse
        use={p.state.toolUse ?? {}}
        titleOf={(name) => {
          const server = servers.find((each) => String(each.name) === name);
          return server ? serverTitle(server, p.lang) : name;
        }}
      />

      <PersonalConnectors people={p.state.personal ?? []} />

      {installationKeys.length > 0 ? (
        <Fold
          title={localize('com_tenant_settings_connectors_keys_title')}
          help={localize('com_tenant_settings_connectors_keys_help')}
        >
          <ul>
            {installationKeys.map((row) => (
              <CredentialRow
                key={row.ref}
                row={row}
                canWrite={canKeys}
                servers={servers}
                lang={p.lang}
              />
            ))}
          </ul>
        </Fold>
      ) : null}

      {removing !== null ? (
        <RemoveConnectorDialog
          name={removing}
          state={p.state}
          lang={p.lang}
          onClose={() => setRemoving(null)}
          onJob={p.onJob}
        />
      ) : null}
    </div>
  );
}
