import { useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import type { LogoRef } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import { Wizard } from '../Wizard';
import type { Primary } from '../Wizard';
import { serverTitle, voiceLabel } from '../labels';
import { AreaLoading, Callout } from '../ui';
import { errorStatus, problemText, useJob, useSaveChange } from '../useTenantSettings';
import { useTestConnector } from '../useBrowsers';
import type { SettingsState } from '../types';
import { usePersonalScope } from '../personalScope';
import { buildAddRequest, credentialRefFor, existingRefs, mountingFor, serverNameFor } from './ops';
import type { NewAuth } from './ops';
import { choosePatch } from './googleOps';
import { GoogleWizard } from './GoogleWizard';
import { MessagingWizard } from './MessagingWizard';
import { buildPostgresRequest, emptyForm, encodeConnection, formReady } from './postgresOps';
import type { DatabaseAuth, PostgresForm } from './postgresOps';
import { AppGuide } from './wizard/AppGuide';
import { CatalogStep } from './wizard/CatalogStep';
import { CheckPanel } from './wizard/CheckPanel';
import { DatabaseCheck } from './wizard/DatabaseCheck';
import type { DatabaseVerdict } from './wizard/DatabaseCheck';
import { PostgresFields } from './wizard/PostgresForm';
import { KeyField, useKeyCheck } from './wizard/KeyField';
import { WhoStep } from './wizard/WhoStep';
import { AddStep, Closed, Subject } from './wizard/steps';
import { useCatalog, useDatabaseCheck } from './wizard/api';
import type { CatalogEntry } from './wizard/api';
import {
  addFailureText,
  chosenVoices,
  linesOf,
  nameTaken,
  pick,
  useUndoChange,
  useWizardParams,
} from './wizard/common';

const STEPS = ['choose', 'connect', 'who', 'add', 'check'] as const;
type StepId = (typeof STEPS)[number];

const LABELS = {
  choose: 'com_tenant_settings_cw_step_choose',
  connect: 'com_tenant_settings_cw_step_connect',
  who: 'com_tenant_settings_cw_step_who',
  add: 'com_tenant_settings_cw_step_add',
  check: 'com_tenant_settings_cw_step_check',
} as const;

/** What the Add step says of how it signs in. */
const ADD_AUTH = {
  key: 'com_tenant_settings_connectors_review_key',
  app: 'com_tenant_settings_cw_add_app',
  oauth: 'com_tenant_settings_cw_add_signin',
  hosted: 'com_tenant_settings_gw_add_after',
  database: 'com_tenant_settings_pg_add_secret',
  messaging: 'com_tenant_settings_mw_add_after',
} as const;

const HEADINGS = {
  choose: 'com_tenant_settings_cw_head_choose',
  connect: 'com_tenant_settings_cw_head_connect',
  who: 'com_tenant_settings_cw_head_who',
  add: 'com_tenant_settings_cw_head_add',
  check: 'com_tenant_settings_cw_head_check',
} as const;

/**
 * The wizard of the Add button's list (LOR-772): the catalog entry the address names decides which one opens. A Google account (`auth.kind`
 * `hosted`, LOR-800) and a WhatsApp or Telegram account (`messaging`, LOR-937) have their own wizards, since they are containers of the installation and not a vendor's server; every other entry is the one
 * below. The catalog is the same query for both, so choosing a card of the other kind on the first step swaps them without a second call.
 */
export function ConnectWizard(props: {
  state: SettingsState;
  lang: string;
  /** The person may also add by address: the catalog's last card goes there. */
  onByAddress?: () => void;
  /** Follows a job the wizard did not start in its own page (the undo of a failed apply): the page's foot. */
  onJob?: (id: string) => void;
}) {
  const localize = useLocalize();
  const { params } = useWizardParams();
  const catalog = useCatalog(true);
  const entries = catalog.data?.entries;
  const server = params.get('server') ?? '';
  // A catalog the person may not read (a 4xx) is an answer, not a failure: someone who only signs in to a connector opens its Check step without it. It is
  // remembered, because the generic wizard's own reading of the catalog asks again when it mounts, and that new wait must not swap it for the loader.
  const refusedRef = useRef(false);
  if (catalog.isError) {
    const status = errorStatus(catalog.error);
    refusedRef.current = status !== undefined && status >= 400 && status < 500;
  }
  const refused = refusedRef.current;
  // An address that names a service or a connector cannot say which wizard it is for until the catalog has answered: the generic one would flash (or,
  // on a failure, stay) over a Google or messaging account. The first step, with nothing named, has its own loading and retry in the wizard's frame.
  if (!refused && ((params.get('catalog') ?? '') !== '' || server !== '')) {
    if (catalog.isLoading) return <AreaLoading />;
    if (catalog.isError && !entries)
      return (
        <div>
          <Callout tone="error">{localize('com_tenant_settings_cw_catalog_failed')}</Callout>
          <Button
            type="button"
            variant="outline"
            className="mt-3 min-h-11"
            onClick={() => void catalog.refetch()}
          >
            {localize('com_tenant_settings_retry')}
          </Button>
        </div>
      );
  }
  const entry =
    entries?.find((each) => each.id === params.get('catalog')) ??
    (server === '' ? undefined : entries?.find((each) => each.added.includes(server)));
  if (entry?.auth.kind === 'messaging') return <MessagingWizard {...props} />;
  return entry?.auth.kind === 'hosted' ? (
    <GoogleWizard {...props} />
  ) : (
    <SupportedWizard {...props} />
  );
}

/**
 * Wizard 1, a connector from the product's list (LOR-772): Choose, Connect, Who uses it, Add, Check. The place is in the address
 * (`?area=connectors&add=supported&step=connect&catalog=linear&server=linear`), so a reload, the head's restart or a tab opened later
 * lands on the same step. A key, a client id or a client secret is typed once, held here, sent in the one change the Add step makes and
 * cleared the moment that call settles: it is never in the address, in a sentence or in an answer, and a reload asks for it again.
 */
function SupportedWizard({
  state,
  lang,
  onByAddress,
  onJob,
}: {
  state: SettingsState;
  lang: string;
  /** The person may also add by address: the catalog's last card goes there. */
  onByAddress?: () => void;
  /** Follows a job the wizard did not start in its own page (the undo of a failed apply): the page's foot. */
  onJob?: (id: string) => void;
}) {
  const localize = useLocalize();
  const { params, patch, leave } = useWizardParams();
  // A person's own connector (the Connections page) is mounted by the service: there is no "who uses it" step and no voice in the request.
  const personal = usePersonalScope();
  const steps: readonly StepId[] = personal ? STEPS.filter((id) => id !== 'who') : STEPS;
  const catalog = useCatalog(true);
  const save = useSaveChange();
  const test = useTestConnector();
  const client = useQueryClient();
  const [key, setKey] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  // A database (LOR-834): what the form holds, and what the check of it found. The verdict belongs to the form as it was when it was checked
  // (`stamp` moves with every edit), so a connection that was changed after it worked is not one that works.
  const [form, setForm] = useState<PostgresForm | null>(null);
  const [verdict, setVerdict] = useState<{ stamp: number; value: DatabaseVerdict }>({
    stamp: 0,
    value: { state: 'idle' },
  });
  const stamp = useRef(0);
  const databaseCheck = useDatabaseCheck();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [cleared, setCleared] = useState(false);
  const [checked, setChecked] = useState(false);
  const undoApply = useUndoChange(params.get('commit'), onJob, leave, (message) =>
    setFailure(message || localize('com_tenant_settings_error')),
  );

  const servers: Array<Record<string, any>> = state.config.servers ?? [];
  const voices: Array<Record<string, any>> = state.config.voices ?? [];
  const roles: Array<Record<string, any>> = state.config.roles ?? [];
  // A change that carries a key or an app's secret needs the right to manage keys (LOR-770); the others carry no credential.
  const canKeys = state.capabilities.includes('credentials.write');

  const server = params.get('server') ?? '';
  const entries = catalog.data?.entries;
  // A connector of another person is a stub with no name on the page of a person: no name in the address is not it.
  const inConfig = server === '' ? undefined : servers.find((s) => String(s.name) === server);
  const jobParam = params.get('job');
  const applied = inConfig !== undefined || jobParam !== null;
  // A connector reopened from its row (`step=check&server=...`) has no `catalog` in the address: the list says which entry it is.
  const entry: CatalogEntry | undefined =
    entries?.find((each) => each.id === params.get('catalog')) ??
    (server === '' ? undefined : entries?.find((each) => each.added.includes(server)));
  const kind = entry?.auth.kind;
  const oauth = kind === 'oauth' || kind === 'app' || (entry === undefined && isOAuth(inConfig));
  const database: DatabaseAuth | undefined =
    entry?.auth.kind === 'database' ? entry.auth : undefined;
  const typed: PostgresForm | null = database ? (form ?? emptyForm(database)) : null;
  const dbVerdict = verdict.stamp === stamp.current ? verdict.value : ({ state: 'idle' } as const);

  const jobQuery = useJob(jobParam !== null && jobParam !== 'none' ? jobParam : null);
  const jobDone = jobParam === null || jobParam === 'none' || jobQuery.data?.status === 'done';

  const chosen = chosenVoices(params, voices, servers);
  const voiceIndexes = voices.flatMap((voice, at) =>
    chosen.includes(String(voice.id)) ? [at] : [],
  );

  const keyCheck = useKeyCheck(async (typed) => {
    if (!entry) return { ok: false };
    try {
      const result = await test.mutateAsync({ catalog: entry.id, key: typed });
      return result.ok
        ? { ok: true, tools: result.tools }
        : { ok: false, code: result.code, status: result.status, reason: result.reason };
    } catch (error) {
      return { ok: false, reason: problemText(error) || undefined };
    }
  }, key);

  const connectReady =
    kind === 'oauth' ||
    (kind === 'key' && key.trim() !== '' && keyCheck.verdict.state === 'ok') ||
    (kind === 'app' && clientId.trim() !== '' && clientSecret.trim() !== '') ||
    (kind === 'database' && typed !== null && formReady(typed) && dbVerdict.state === 'ok');
  const whoReady = personal || chosen.length > 0;

  const asked: StepId = steps.find((id) => id === params.get('step')) ?? 'choose';
  const resume = (): StepId => {
    // The secrets were handed to the request and cleared: the step that sent it stays until the answer comes.
    if (busy) return 'add';
    if (applied) return steps.indexOf(asked) < steps.indexOf('add') ? 'check' : asked;
    if (catalog.isLoading) return asked;
    if (
      !entry ||
      server === '' ||
      asked === 'choose' ||
      (entry.auth.kind !== 'oauth' && !canKeys)
    ) {
      return 'choose';
    }
    if (!connectReady || asked === 'connect') return 'connect';
    if (!whoReady) return 'who';
    return asked === 'check' ? 'add' : asked;
  };
  const step = resume();
  const index = steps.indexOf(step);

  const go = (id: StepId) => {
    setFailure(null);
    patch({ step: id });
  };

  const pick1 = (picked: CatalogEntry) => {
    patch(
      choosePatch(
        picked,
        servers.map((s) => String(s.name)),
      ),
    );
    setKey('');
    setClientId('');
    setClientSecret('');
    keyCheck.reset();
    edit(null);
  };

  /** Every change to the database form takes the verdict of the last check away. */
  const edit = (next: PostgresForm | null) => {
    stamp.current += 1;
    setForm(next);
    setVerdict({ stamp: stamp.current, value: { state: 'idle' } });
  };

  const runDatabaseCheck = () => {
    if (!typed) return;
    const mine = stamp.current;
    setVerdict({ stamp: mine, value: { state: 'checking' } });
    databaseCheck
      .mutateAsync({ connection: encodeConnection(typed), readOnly: typed.readOnly })
      .then((answer) => {
        if (stamp.current !== mine) return;
        setVerdict({
          stamp: mine,
          value: answer.ok
            ? { state: 'ok', count: answer.call?.count }
            : { state: 'bad', code: answer.code, reason: answer.reason },
        });
      })
      .catch((error: unknown) => {
        if (stamp.current !== mine) return;
        const status = errorStatus(error);
        const code = ({ 403: 'forbidden', 429: 'busy' } as Record<number, string>)[status ?? 0];
        setVerdict({
          stamp: mine,
          value: { state: 'bad', code, reason: problemText(error) || undefined },
        });
      });
  };

  /**
   * A refused add, in words. A name already taken (by a connector the page cannot show) moves the connector to the next free name, so adding
   * again is the answer; `back` is the step to return to when what was typed was cleared by the request.
   */
  const refuse = (error: unknown, back: StepId | null) => {
    if (errorStatus(error) === 409) void client.invalidateQueries(['tenant-settings']);
    const next =
      personal && nameTaken(error) && entry
        ? serverNameFor(entry.id, [...servers.map((s) => String(s.name)), server])
        : '';
    setFailure(
      next !== ''
        ? localize('com_connections_name_changed')
        : addFailureText(localize, error, personal),
    );
    if (back !== null || next !== '') {
      patch({ ...(back !== null ? { step: back } : {}), ...(next !== '' ? { server: next } : {}) });
    }
  };

  const submit = () => {
    if (!entry) return;
    if (database && typed) {
      const taken = existingRefs(state.credentials, state.config);
      const request = buildPostgresRequest({
        entry: { name: entry.name, readTools: entry.readTools, auth: database },
        form: typed,
        name: server,
        ref: credentialRefFor(server, taken, 'CONNECTION'),
        ...mountingFor(personal, voiceIndexes),
        revision: state.revision,
      });
      // The password and the SSH key go with the request and are cleared at once; what is not secret stays for another try.
      edit({ ...typed, password: '', sshKey: '' });
      setCleared(true);
      setBusy(true);
      setFailure(null);
      save
        .mutateAsync(request)
        .then((result) => {
          save.reset();
          patch({ job: result.job?.id ?? 'none', commit: result.revision });
        })
        .catch((error: unknown) => refuse(error, 'connect'))
        .finally(() => setBusy(false));
      return;
    }
    if (entry.url === null) return;
    const taken = existingRefs(state.credentials, state.config);
    let auth: NewAuth = { kind: 'oauth' };
    if (entry.auth.kind === 'key') {
      auth = {
        kind: 'key',
        header: entry.auth.header,
        scheme: entry.auth.scheme,
        ref: credentialRefFor(server, taken),
        key,
      };
    } else if (entry.auth.kind === 'app') {
      auth = {
        kind: 'app',
        authorizationUrl: entry.auth.authorizationUrl,
        tokenUrl: entry.auth.tokenUrl,
        ...(entry.auth.scope ? { scope: entry.auth.scope } : {}),
        clientIdRef: credentialRefFor(server, taken, 'CLIENT_ID'),
        clientSecretRef: credentialRefFor(server, taken, 'CLIENT_SECRET'),
        clientId,
        clientSecret,
      };
    }
    const request = buildAddRequest({
      title: entry.name,
      name: server,
      url: entry.url,
      auth,
      readTools: entry.readTools,
      ...mountingFor(personal, voiceIndexes),
      revision: state.revision,
    });
    const hadSecret = auth.kind === 'key' || auth.kind === 'app';
    // Cleared the moment the request is made: the request holds what it needs, the fields hold nothing.
    setKey('');
    setClientId('');
    setClientSecret('');
    keyCheck.reset();
    setCleared(hadSecret);
    setBusy(true);
    setFailure(null);
    save
      .mutateAsync(request)
      .then((result) => {
        save.reset();
        patch({ job: result.job?.id ?? 'none', commit: result.revision });
      })
      .catch((error: unknown) => refuse(error, hadSecret ? 'connect' : null))
      .finally(() => setBusy(false));
  };

  const title = entry?.name ?? (inConfig ? serverTitle(inConfig, lang) : server);
  let logo: LogoRef | null = null;
  if (entry) logo = { kind: 'catalog', id: entry.id };
  else if (server) logo = { kind: 'connector', name: server };

  // What runs unasked: the entry's read tools, and for a database that is read only the tool that runs SQL as well.
  const free = (
    entry
      ? [...entry.readTools, ...(database && typed?.readOnly ? database.readOnlyTools : [])]
      : []
  ).join(', ');
  const closed = entry ? (
    <Closed summary={localize('com_tenant_settings_cw_closed_summary')}>
      <p className="mt-1">{localize('com_tenant_settings_cw_closed_free', { tools: free })}</p>
      <p className="mt-1">{localize('com_tenant_settings_cw_closed_asks')}</p>
    </Closed>
  ) : null;

  const body = () => {
    if (catalog.isLoading) {
      return (
        <CatalogStep
          entries={undefined}
          loading
          failed={false}
          onRetry={() => void catalog.refetch()}
          chosen={null}
          onPick={pick1}
          lang={lang}
          canKeys={canKeys}
        />
      );
    }
    if (step === 'choose') {
      return (
        <CatalogStep
          entries={entries}
          loading={false}
          failed={catalog.isError}
          onRetry={() => void catalog.refetch()}
          chosen={entry?.id ?? null}
          onPick={pick1}
          lang={lang}
          byAddress={onByAddress}
          canKeys={canKeys}
        />
      );
    }
    if (step === 'connect' && entry) {
      const auth = entry.auth;
      return (
        <>
          <Subject
            logo={{ kind: 'catalog', id: entry.id }}
            name={entry.name}
            hue={entry.id}
            detail={entry.host ?? undefined}
          />
          {auth.kind === 'oauth' ? (
            <>
              <p className="text-sm">{localize('com_tenant_settings_cw_connect_oauth')}</p>
              <Callout icon tone="info">
                {localize('com_tenant_settings_cw_connect_access', {
                  access: pick(entry.access, lang),
                })}
              </Callout>
              <p className="text-text-secondary text-sm">
                {localize('com_tenant_settings_cw_connect_oauth_after')}
              </p>
            </>
          ) : null}
          {auth.kind === 'key' ? (
            <>
              <p className="text-sm">{localize('com_tenant_settings_cw_connect_key')}</p>
              <KeyField
                label={
                  pick(auth.keyName, lang) || localize('com_tenant_settings_connectors_key_label')
                }
                help={localize('com_tenant_settings_connectors_key_input_help')}
                value={key}
                onChange={setKey}
                verdict={keyCheck.verdict}
                onPaste={keyCheck.onPaste}
                guide={linesOf(auth.keyHelp, lang)}
                link={{
                  href: auth.keyUrl,
                  label: localize('com_tenant_settings_cw_key_link', { name: entry.name }),
                }}
              />
              {cleared && key === '' ? (
                <p role="status" className="text-text-secondary text-xs">
                  {localize('com_tenant_settings_connectors_key_cleared')}
                </p>
              ) : null}
            </>
          ) : null}
          {auth.kind === 'app' ? (
            <>
              <Callout icon tone="info">
                {localize('com_tenant_settings_cw_connect_access', {
                  access: pick(entry.access, lang),
                })}
              </Callout>
              <AppGuide
                server={server}
                steps={linesOf(auth.appHelp, lang)}
                appUrl={auth.appUrl}
                clientId={clientId}
                clientSecret={clientSecret}
                onClientId={setClientId}
                onClientSecret={setClientSecret}
              />
              {cleared && clientId === '' && clientSecret === '' ? (
                <p role="status" className="text-text-secondary text-xs">
                  {localize('com_tenant_settings_cw_app_cleared')}
                </p>
              ) : null}
            </>
          ) : null}
          {auth.kind === 'database' && typed ? (
            <>
              <Callout icon tone="info">
                {localize('com_tenant_settings_cw_connect_access', {
                  access: pick(entry.access, lang),
                })}
              </Callout>
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {linesOf(auth.help, lang).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <PostgresFields auth={auth} form={typed} onChange={edit} />
              <DatabaseCheck
                verdict={dbVerdict}
                ready={formReady(typed)}
                onRun={runDatabaseCheck}
              />
              {cleared && typed.password === '' ? (
                <p role="status" className="text-text-secondary text-xs">
                  {localize('com_tenant_settings_pg_cleared')}
                </p>
              ) : null}
            </>
          ) : null}
        </>
      );
    }
    if (step === 'who') {
      return (
        <WhoStep
          voices={voices}
          servers={servers}
          roles={roles}
          lang={lang}
          chosen={chosen}
          onChange={(next) => patch({ voice: next })}
          closed={closed}
        />
      );
    }
    if (step === 'add' && entry) {
      const names = voices
        .filter((voice) => chosen.includes(String(voice.id)))
        .map((voice) => voiceLabel(voice, lang));
      const sentences = [
        database && typed
          ? localize('com_tenant_settings_pg_add_adds', {
              name: entry.name,
              database: typed.database.trim(),
              host: typed.host.trim(),
            })
          : localize('com_tenant_settings_cw_add_adds', {
              name: entry.name,
              host: entry.host ?? '',
            }),
        ...(personal
          ? [localize('com_connections_add_mine')]
          : [
              localize('com_tenant_settings_connectors_review_voices', { names: names.join(', ') }),
              localize('com_tenant_settings_cw_add_roles'),
            ]),
        localize('com_tenant_settings_cw_add_tools', { tools: free }),
        ...(database && typed
          ? [
              localize(
                typed.readOnly
                  ? 'com_tenant_settings_pg_add_readonly'
                  : 'com_tenant_settings_pg_add_writes',
              ),
            ]
          : []),
        localize(ADD_AUTH[entry.auth.kind]),
      ];
      return (
        <AddStep
          subject={
            <Subject
              logo={{ kind: 'catalog', id: entry.id }}
              name={entry.name}
              hue={entry.id}
              detail={entry.host ?? undefined}
            />
          }
          sentences={sentences}
          job={jobParam}
          onRetry={(job) => patch({ job: job.id })}
          onUndo={undoApply}
          problem={failure}
          restart
        />
      );
    }
    if (step === 'add') {
      return (
        <AddStep
          subject={null}
          sentences={[]}
          job={jobParam}
          onRetry={(job) => patch({ job: job.id })}
          onUndo={undoApply}
          problem={failure}
          restart={false}
        />
      );
    }
    return (
      <CheckPanel
        server={server}
        title={title}
        logo={logo}
        oauth={oauth}
        entry={entry}
        lang={lang}
        done={
          oauth
            ? localize('com_tenant_settings_cw_done_oauth')
            : localize('com_tenant_settings_cw_done_key')
        }
        onChecked={setChecked}
      />
    );
  };

  const primary = ((): Primary | undefined => {
    if (step === 'add') {
      if (applied) {
        return {
          label: localize('com_tenant_settings_next'),
          onClick: () => go('check'),
          disabled: !jobDone,
        };
      }
      return {
        label: localize('com_tenant_settings_cw_add_do'),
        onClick: submit,
        disabled: !entry || !whoReady || !connectReady,
        submit: true,
      };
    }
    if (step === 'check') {
      return {
        label: localize('com_tenant_settings_cw_finish'),
        onClick: leave,
        disabled: !checked,
        submit: true,
      };
    }
    return undefined;
  })();

  const canNext: Record<StepId, boolean> = {
    choose: entry !== undefined && server !== '',
    connect: connectReady,
    who: whoReady,
    add: false,
    check: false,
  };

  return (
    <Wizard
      label={localize('com_tenant_settings_cw_supported_label')}
      steps={steps.map((id) => ({ id, label: localize(LABELS[id]) }))}
      index={index}
      heading={localize(HEADINGS[step])}
      canNext={canNext[step]}
      busy={busy}
      primary={primary}
      canBack={!applied}
      cancelLabel={applied ? localize('com_tenant_settings_cw_close') : undefined}
      onBack={() => go(steps[Math.max(index - 1, 0)])}
      onNext={() => go(steps[Math.min(index + 1, steps.length - 1)])}
      onCancel={leave}
    >
      {body()}
      {failure && step !== 'add' ? (
        <Callout icon tone="error">
          {failure}
        </Callout>
      ) : null}
    </Wizard>
  );
}

/** A connector already in the configuration that signs in with OAuth (a server reopened from its row has no catalog entry to say so). */
function isOAuth(server: Record<string, any> | undefined): boolean {
  return server?.auth?.kind === 'oauth';
}
