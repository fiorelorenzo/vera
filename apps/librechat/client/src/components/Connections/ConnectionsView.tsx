import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Globe, Plug } from 'lucide-react';
import { Button, EmptyState } from '@librechat/client';
import { useSearchParams } from 'react-router-dom';
import { useRecoilValue } from 'recoil';
import { Loading } from '~/components/Loading';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import { useMCPConnectionStatus } from '~/hooks/MCP/useMCPConnectionStatus';
import useTenantSections, { useAccountAllowed } from '~/hooks/Nav/useTenantSections';
import store from '~/store';
import { cn } from '~/utils';
import { JobStatus } from '~/components/TenantSettings/JobStatus';
import { PersonalScope } from '~/components/TenantSettings/personalScope';
import { AreaIntro, Block, Callout } from '~/components/TenantSettings/ui';
import { Grid } from '~/components/TenantSettings/models/Grid';
import { problemText } from '~/components/TenantSettings/useTenantSettings';
import {
  isDatabaseConnector,
  isHostedAccount,
  isMessagingAccount,
  serverTitle,
  voiceLabel,
} from '~/components/TenantSettings/labels';
import { ConnectWizard } from '~/components/TenantSettings/connectors/ConnectWizard';
import { CustomWizard } from '~/components/TenantSettings/connectors/CustomWizard';
import { ConnectorRow } from '~/components/TenantSettings/connectors/ConnectorRow';
import { ChangedTools } from '~/components/TenantSettings/connectors/ChangedTools';
import { PageVisits, ToolUse } from '~/components/TenantSettings/connectors/ToolUse';
import { LinkAccountDialog } from '~/components/TenantSettings/linked/LinkAccountDialog';
import { RemoveAccountDialog } from '~/components/TenantSettings/linked/RemoveAccountDialog';
import { useLinkedAccounts } from '~/components/TenantSettings/useLinkedAccounts';
import { KIND_TITLE } from '~/components/TenantSettings/linked/ops';
import type { Account } from '~/components/TenantSettings/linked/ops';
import { RemoveConnectorDialog } from '~/components/TenantSettings/connectors/RemoveConnectorDialog';
import {
  WIZARD_KEYS,
  rememberedWizard,
} from '~/components/TenantSettings/connectors/wizard/common';
import { useCatalog } from '~/components/TenantSettings/connectors/wizard/api';
import { keyStatus } from '~/components/TenantSettings/connectors/ops';
import { ProfileWizard } from '~/components/TenantSettings/browsers/ProfileWizard';
import { BrowsersTable } from '~/components/TenantSettings/browsers/BrowsersTable';
import { readWizard, writeWizard } from '~/components/TenantSettings/browsers/wizardModel';
import type { ConnectionsState } from '~/components/TenantSettings/types';
import { PersonalEditor } from './PersonalEditor';
import { SignIns } from './SignIns';
import { useConnections } from './useConnections';
import { ConnectionsTabs, panelId, tabFrom, tabId } from './ConnectionsTabs';
import type { ConnectionsTab } from './tabs';
import { LIST_REFRESH_MS, useMachines } from './machines/api';
import { MachineWizardHost } from './machines/ConnectMachineWizard';
import { MachinesTab } from './machines/MachinesTab';
import { AccessTab } from './access/AccessTab';
import { useAccess } from './access/api';
import type { Flag } from './machines/model';

type Door = 'supported' | 'custom';

/** The servers of a list of names, with the place each has in the configuration (the page's list is index aligned with the installation's). */
function entriesOf(servers: Array<Record<string, any>>, names: string[]) {
  return names.flatMap((name) => {
    const index = servers.findIndex((server) => String(server.name) === name);
    return index < 0 ? [] : [{ server: servers[index], index }];
  });
}

type BodyProps = { state: ConnectionsState; lang: string; onJob: (id: string) => void };

/**
 * The page's content once the service has answered: the three blocks, or the wizard that replaces them in place. The wizard's place is in
 * the address (as in Settings), so leaving and coming back, a reload or the head's restart resume it.
 */
function ConnectionsBody({ state, lang, onJob }: BodyProps) {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const [removing, setRemoving] = useState<string | null>(null);
  const [linking, setLinking] = useState<Account | null>(null);
  const { sees } = useTenantSections();
  const mayPair = useAccountAllowed('machine');
  /** Some account of their own takes a permission they do not hold: said once, with who gives it. */
  const permissionMissing =
    state.cannotConnect?.some(
      (kind) => kind !== 'machine' && kind !== 'plan' && kind !== 'github',
    ) === true;

  const { may, browsers } = state;
  const servers: Array<Record<string, any>> = state.config.servers ?? [];
  const own = entriesOf(servers, state.mine);
  const shared = entriesOf(servers, state.signIns);
  const mayAdd = may.supported || may.custom;
  // The person's own WhatsApp and Telegram accounts show the state the linked accounts service reads back.
  const linked = useLinkedAccounts(own.some(({ server }) => isMessagingAccount(server)));
  const removingAccount = servers.find(
    (server) => String(server.name) === removing && isMessagingAccount(server),
  );
  // The head's own word on each shared connector the person signs in to: signed in, never, or a sign-in that stopped working.
  const { connectionStatus } = useMCPConnectionStatus({ enabled: shared.length > 0 });
  const accountOf = (name: string) =>
    linked.data?.accounts.find((account) => account.mine && account.server === name);
  const profiles = browsers.profiles ?? [];
  /** The voices (of the ones the person may use) that use a connector of theirs. */
  const voicesOf = (name: string) =>
    (state.voices ?? []).filter((voice) => (state.mounts?.[name] ?? []).includes(voice.id));
  const mayBrowse = browsers.enabled && browsers.canCreate !== false;
  /** The voices the person may use: the ones a browser of theirs can be given to. */
  const { user } = useAuthContext();
  const me = user?.email;
  const voiceOptions = (state.voices ?? []).map((voice) => ({
    id: voice.id,
    label: voiceLabel(voice, lang),
  }));
  const showBrowsers = browsers.enabled && (profiles.length > 0 || mayBrowse);
  const nothing = !mayAdd && own.length === 0 && shared.length === 0;

  // The tab on show, and the machines the page lists (kept fresh only while the person is on that tab).
  const offeredTabs: ConnectionsTab[] = [
    'connectors',
    ...(showBrowsers ? (['browsers'] as const) : []),
    'machines',
    'access',
  ];
  const tab = tabFrom(params.get('tab'), offeredTabs);
  /* A notification opens the one connection it speaks of: its row is brought into view. */
  const wanted = params.get('connection');
  useEffect(() => {
    if (wanted == null || !/^[\w.-]+$/.test(wanted) || tab !== 'connectors') {
      return;
    }
    const row = document.querySelector<HTMLElement>(
      [`connector-${wanted}`, `signin-${wanted}`].map((id) => `[data-testid="${id}"]`).join(','),
    );
    row?.scrollIntoView?.({ block: 'center' });
    row?.querySelector<HTMLElement>('button, a[href]')?.focus({ preventScroll: true });
  }, [wanted, tab, connectionStatus]);
  const connect = params.get('connect');
  const access = useAccess();
  const machines = useMachines(
    true,
    tab === 'machines' && connect === null ? LIST_REFRESH_MS : false,
  );
  const counts: Partial<Record<ConnectionsTab, number | null>> = {
    connectors: own.length + shared.length,
    browsers: profiles.length,
    machines: machines.data ? machines.data.machines.length : null,
    access: access.data ? access.data.rows.length : null,
  };
  /** What this person's role lets them give a machine (a box their role cannot see is not offered). */
  const offeredFlags: Flag[] = [
    ...(sees('memory') ? (['memory'] as const) : []),
    ...(sees('skills') ? (['skills', 'rules'] as const) : []),
    'connectors',
  ];
  const chooseTab = (next: ConnectionsTab) =>
    setParams(
      (current) => {
        const kept = new URLSearchParams(current);
        kept.set('tab', next);
        return kept;
      },
      { replace: true },
    );
  /** The machines wizard, in the page's place. */
  const openMachineWizard = () =>
    setParams((current) => {
      const kept = new URLSearchParams(current);
      kept.set('tab', 'machines');
      kept.set('connect', 'new');
      return kept;
    });
  const closeMachineWizard = () =>
    setParams(
      (current) => {
        const kept = new URLSearchParams(current);
        kept.delete('connect');
        return kept;
      },
      { replace: true },
    );

  // A wizard opens on a connector the person already has (a sign-in, an unfinished one) without holding the right to add.
  const reachable = new Set([...state.mine, ...state.signIns]);
  const asked = params.get('add');
  const onServer = reachable.has(params.get('server') ?? '');
  let door: Door | null = null;
  if (asked === 'supported' && (may.supported || onServer)) door = 'supported';
  else if (asked === 'custom' && (may.custom || onServer)) door = 'custom';

  /** The wizard to open, and where it starts. */
  const open = (which: Door, extra: Record<string, string> = {}) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const name of WIZARD_KEYS) next.delete(name);
        next.set('add', which);
        next.set('step', which === 'supported' ? 'choose' : 'address');
        for (const [name, value] of Object.entries(extra)) next.set(name, value);
        return next;
      },
      { replace: true },
    );

  // Coming back with a wizard left open (the person went to another page, or reloaded) resumes it.
  useEffect(() => {
    if (params.has('add')) return;
    const saved = rememberedWizard(true);
    if (!saved) return;
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        new URLSearchParams(saved).forEach((value, name) => next.append(name, value));
        return next;
      },
      { replace: true },
    );
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A Google account and a PostgreSQL database are checked by the head as the person, with the catalog's one read call.
  const hosted = own.some(({ server }) => isHostedAccount(server) || isDatabaseConnector(server));
  const entries = useCatalog(hosted && may.supported).data?.entries;
  const checkOf = (server: Record<string, any>) => {
    let kind: 'database' | 'hosted' | null = null;
    if (isDatabaseConnector(server)) kind = 'database';
    else if (isHostedAccount(server)) kind = 'hosted';
    const entry = entries?.find((each) => each.auth.kind === kind);
    return entry ? { tool: entry.check.tool, arguments: entry.check.arguments } : {};
  };
  /** Reopens the wizard on a connector: a Google account at its sign-in, any other at its check (the Check step is where a sign-in is). */
  const reopen = (name: string) => {
    const server = servers.find((each) => String(each.name) === name);
    if (server && isHostedAccount(server)) {
      open('supported', { catalog: 'google-workspace', server: name, step: 'signin' });
    } else {
      open(may.custom && !may.supported ? 'custom' : 'supported', { step: 'check', server: name });
    }
  };

  const addButton = (centered: boolean) => (
    <div
      className={cn('flex flex-col gap-1', centered ? 'items-center text-center' : 'items-start')}
    >
      <Button
        type="button"
        className="min-h-11"
        onClick={() => open(may.supported ? 'supported' : 'custom')}
      >
        {localize('com_tenant_settings_connectors_add')}
      </Button>
    </div>
  );

  /** Adding a browser opens its wizard in place of the page, with its state in the address. */
  const startBrowser = () =>
    setParams((current) => writeWizard(current, readWizard(new URLSearchParams())));
  /** The section's title, with its main action at the end of the line; the words about it come under the tabs, or in a wizard's place under the title. */
  const intro = (action?: ReactNode, text = false) => (
    <AreaIntro
      title={localize('com_connections_title')}
      text={text ? localize('com_connections_intro') : undefined}
      action={action}
    />
  );

  if (door !== null) {
    return (
      <div>
        {intro(undefined, true)}
        {door === 'supported' ? (
          <ConnectWizard
            state={state}
            lang={lang}
            onByAddress={may.custom ? () => open('custom') : undefined}
            onJob={onJob}
          />
        ) : (
          <CustomWizard state={state} lang={lang} onJob={onJob} />
        )}
      </div>
    );
  }
  if (
    asked === 'profile' &&
    browsers.enabled &&
    (browsers.canCreate !== false || readWizard(params).profile !== null)
  ) {
    return (
      <div>
        {intro(undefined, true)}
        <ProfileWizard />
      </div>
    );
  }
  if (tab === 'machines' && connect !== null) {
    return (
      <div>
        {intro(undefined, true)}
        <MachineWizardHost offered={offeredFlags} lang={lang} onClose={closeMachineWizard} />
      </div>
    );
  }

  return (
    <div>
      {intro(tab === 'connectors' && own.length > 0 && mayAdd ? addButton(false) : undefined)}
      <ConnectionsTabs tabs={offeredTabs} active={tab} counts={counts} onChange={chooseTab} />

      <div role="tabpanel" id={panelId(tab)} aria-labelledby={tabId(tab)}>
        {tab === 'connectors' ? (
          <p className="text-text-secondary mb-5 max-w-prose text-sm">
            {localize('com_connections_intro')}
          </p>
        ) : null}
        {tab === 'connectors' && permissionMissing ? (
          <Callout tone="info">
            {localize('com_connections_no_permission', { 0: state.permissionFrom ?? '' })}
          </Callout>
        ) : null}
        {tab === 'connectors' && nothing ? (
          <EmptyState
            icon={Plug}
            title={localize('com_connections_nothing_title')}
            description={localize('com_connections_nothing')}
          />
        ) : null}

        {tab === 'connectors' ? (
          // Their own connectors, so theirs to look at.
          <ChangedTools
            changes={state.toolWatch ?? {}}
            unreadable={state.toolDigestsUnreadable}
            canDismiss
            titleOf={(name) => {
              const server = servers.find((each) => String(each.name) === name);
              return server ? serverTitle(server, lang) : name;
            }}
          />
        ) : null}

        {tab === 'connectors' && (mayAdd || own.length > 0) ? (
          <Block
            title={localize('com_connections_mine_title')}
            help={localize('com_connections_mine_help')}
          >
            {own.length === 0 ? (
              <EmptyState
                icon={Plug}
                description={localize('com_connections_mine_empty')}
                action={addButton(true)}
              />
            ) : (
              <Grid
                label={localize('com_connections_mine_title')}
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
                {own.map(({ server, index }) => {
                  const name = String(server.name);
                  // The service tests a person's connector on their behalf; a hosted account is signed in from the catalog's wizard.
                  const messaging = isMessagingAccount(server);
                  const finish = !messaging && (!isHostedAccount(server) || may.supported);
                  return (
                    <ConnectorRow
                      key={name}
                      server={server}
                      lang={lang}
                      status={keyStatus(server, state.credentials)}
                      voices={voicesOf(name)}
                      canTest
                      check={state.connectorChecks?.[name]}
                      headCheck={checkOf(server)}
                      messaging={
                        messaging
                          ? {
                              account: accountOf(name),
                              telegram: linked.data?.telegram,
                              onLink: () => {
                                const account = accountOf(name);
                                if (account) setLinking(account);
                              },
                            }
                          : undefined
                      }
                      onFinish={finish ? () => reopen(name) : undefined}
                    >
                      {(close) => (
                        <PersonalEditor
                          server={server}
                          index={index}
                          state={state}
                          mounted={state.mounts?.[name] ?? []}
                          lang={lang}
                          onRemove={() => setRemoving(name)}
                          onDone={close}
                          onJob={onJob}
                        />
                      )}
                    </ConnectorRow>
                  );
                })}
              </Grid>
            )}
          </Block>
        ) : null}

        {tab === 'connectors' && shared.length > 0 ? (
          <Block
            title={localize('com_connections_signins_title')}
            help={localize('com_connections_signins_help')}
          >
            <SignIns
              servers={shared.map(({ server }) => server)}
              lang={lang}
              statuses={connectionStatus}
              onSignIn={reopen}
            />
          </Block>
        ) : null}

        {tab === 'connectors' ? (
          <ToolUse
            use={state.toolUse ?? {}}
            titleOf={(name) => {
              const server = servers.find((each) => String(each.name) === name);
              return server ? serverTitle(server, lang) : name;
            }}
          />
        ) : null}

        {tab === 'browsers' ? (
          <Block
            title={localize('com_connections_browsers_title')}
            help={localize('com_connections_browsers_help')}
            action={
              mayBrowse ? (
                <Button type="button" className="min-h-11" onClick={startBrowser}>
                  {localize('com_tenant_settings_browsers_add')}
                </Button>
              ) : undefined
            }
          >
            {profiles.length === 0 ? (
              <EmptyState
                icon={Globe}
                title={localize('com_tenant_settings_browsers_empty_title')}
                description={localize('com_tenant_settings_browsers_empty')}
              />
            ) : (
              <BrowsersTable
                profiles={profiles}
                admin={false}
                voices={voiceOptions}
                voiceNames={Object.fromEntries(
                  voiceOptions.map((voice) => [voice.id, voice.label]),
                )}
                me={me}
                onJob={onJob}
              />
            )}
          </Block>
        ) : null}

        {tab === 'browsers' ? <PageVisits /> : null}

        {tab === 'access' ? <AccessTab mine lang={lang} /> : null}

        {tab === 'machines' ? (
          <MachinesTab
            data={machines.data}
            isError={machines.isError}
            lang={lang}
            canConnect={offeredFlags.length > 0 && mayPair}
            refused={!mayPair}
            onConnect={openMachineWizard}
            googleAccounts={own
              .filter(({ server }) => isHostedAccount(server))
              .map(({ server }) => ({
                name: String(server.name),
                // The account by its name and its address, never the id the connector is filed under.
                title: server.hosted?.email
                  ? `${serverTitle(server, lang)} (${server.hosted.email})`
                  : serverTitle(server, lang),
              }))}
          />
        ) : null}
      </div>

      {linking !== null ? (
        <LinkAccountDialog account={linking} onClose={() => setLinking(null)} onJob={onJob} />
      ) : null}
      {removing !== null && removingAccount ? (
        <RemoveAccountDialog
          server={removing}
          title={KIND_TITLE[removingAccount.hosted?.kind === 'openwa' ? 'whatsapp' : 'telegram']}
          onClose={() => setRemoving(null)}
          onJob={onJob}
        />
      ) : null}
      {removing !== null && !removingAccount ? (
        <RemoveConnectorDialog
          name={removing}
          state={state}
          lang={lang}
          onClose={() => setRemoving(null)}
          onJob={onJob}
        />
      ) : null}
    </div>
  );
}

/**
 * The Connections section of a person's Impostazioni: what a person connects to the assistant for themselves.
 * Their own connectors (added with the Settings wizards, owned by them), the installation's connectors they sign in to with their own account, their own
 * browsers and the machines they pair. The service answers for what they hold (`GET /connections`); an
 * administrator's view of the same installation is the Connections area of the Amministrazione group.
 */
export default function ConnectionsSection() {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const { user } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const { sees } = useTenantSections();
  const enabled = startupConfig?.settingsEnabled === true && sees('connections') && !!user;
  const connections = useConnections(enabled);
  const [jobId, setJobId] = useState<string | null>(null);

  const body = () => {
    if (!enabled) return <Callout tone="warn">{localize('com_connections_denied')}</Callout>;
    if (connections.isError) {
      return (
        <Callout tone="error">
          {problemText(connections.error) || localize('com_connections_unavailable')}
        </Callout>
      );
    }
    if (!connections.data) return <Loading label={localize('com_connections_loading')} />;
    return <ConnectionsBody state={connections.data} lang={lang} onJob={setJobId} />;
  };

  return (
    <PersonalScope>
      {jobId ? (
        <div className="mb-4">
          <JobStatus id={jobId} />
        </div>
      ) : null}
      <div className="min-w-0">{body()}</div>
    </PersonalScope>
  );
}
