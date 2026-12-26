import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocalize } from '~/hooks';
import { Wizard } from '../Wizard';
import type { Primary } from '../Wizard';
import { serverTitle, voiceLabel } from '../labels';
import { Button } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { Callout } from '../ui';
import { errorStatus, useJob, useSaveChange } from '../useTenantSettings';
import type { SettingsState } from '../types';
import { usePersonalScope } from '../personalScope';
import { mountingFor, titleProblem, voiceIndexesUsing } from './ops';
import {
  GOOGLE_STEPS,
  buildHostedAddRequest,
  choosePatch,
  defaultLabel,
  emailProblem as emailProblemOf,
  googleServerName,
  leftBehind,
  normalEmail,
  portFor,
  resolveStep,
} from './googleOps';
import type { GoogleStep } from './googleOps';
import { GoogleAppStep } from './GoogleAppStep';
import { GoogleSignIn } from './GoogleSignIn';
import { CatalogStep } from './wizard/CatalogStep';
import { CheckPanel } from './wizard/CheckPanel';
import { WhoStep } from './wizard/WhoStep';
import { AddStep, Closed, Subject } from './wizard/steps';
import { useCatalog } from './wizard/api';
import type { CatalogEntry } from './wizard/api';
import { useGoogleAccounts, useRemoveGoogleClient } from './wizard/google';
import {
  addFailureText,
  chosenVoices,
  nameTaken,
  useUndoChange,
  useWizardParams,
} from './wizard/common';

const LABELS = {
  choose: 'com_tenant_settings_cw_step_choose',
  google: 'com_tenant_settings_gw_step_google',
  who: 'com_tenant_settings_cw_step_who',
  add: 'com_tenant_settings_cw_step_add',
  signin: 'com_tenant_settings_gw_step_signin',
  check: 'com_tenant_settings_cw_step_check',
} as const;

const HEADINGS = {
  choose: 'com_tenant_settings_cw_head_choose',
  google: 'com_tenant_settings_gw_head_google',
  who: 'com_tenant_settings_cw_head_who',
  add: 'com_tenant_settings_cw_head_add',
  signin: 'com_tenant_settings_gw_head_signin',
  check: 'com_tenant_settings_cw_head_check',
} as const;

const stepIndex = (id: GoogleStep): number => GOOGLE_STEPS.indexOf(id);

/**
 * The wizard of a Google account, the connector wizard whose catalog entry is `hosted`: Choose, Google app, Who uses it, Add, Sign in, Check.
 * The place is in the address (`?area=connectors&add=supported&step=signin&catalog=google-workspace&server=gws-work&email=...&label=Work&flow=...`), so a
 * reload, the head's restart or a tab opened later lands on the same step. The client file Google gives is chosen on the second step, sent at once and
 * kept by the service only: nothing of it is in the address, in a field or in this component. Leaving before the account was added takes the saved
 * file back. Several accounts are several runs of this wizard.
 */
export function GoogleWizard({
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
  // A person's own account (the Connections page) is mounted by the service: there is no "who uses it" step and no voice in the request.
  const personal = usePersonalScope();
  const steps: readonly GoogleStep[] = personal
    ? GOOGLE_STEPS.filter((id) => id !== 'who')
    : GOOGLE_STEPS;
  const catalog = useCatalog(true);
  const accounts = useGoogleAccounts(true);
  const save = useSaveChange();
  const client = useQueryClient();
  const removeClient = useRemoveGoogleClient();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  /** The server the client file was saved under in this page, so a short name changed after is told from the one the file is for. */
  const [savedFor, setSavedFor] = useState<string | null>(null);

  const servers: Array<Record<string, any>> = state.config.servers ?? [];
  const voices: Array<Record<string, any>> = state.config.voices ?? [];
  const roles: Array<Record<string, any>> = state.config.roles ?? [];
  // The client file is a credential: a person who may not manage them cannot add an account (the service answers 403 to the PUT).
  const canKeys = state.ownKeys === true || state.capabilities.includes('credentials.write');

  const server = params.get('server') ?? '';
  const email = params.get('email') ?? '';
  const label = params.get('label') ?? '';
  const flowId = params.get('flow');
  const jobParam = params.get('job');
  // A connector of another person is a stub with no name on the page of a person: no name in the address is not it.
  const inConfig = server === '' ? undefined : servers.find((s) => String(s.name) === server);
  const applied = inConfig !== undefined || jobParam !== null;

  const entries = catalog.data?.entries;
  const found: CatalogEntry | undefined =
    entries?.find((each) => each.id === params.get('catalog')) ??
    (server === '' ? undefined : entries?.find((each) => each.added.includes(server)));
  const entry = found?.auth.kind === 'hosted' ? found : undefined;
  const auth = found?.auth.kind === 'hosted' ? found.auth : undefined;

  const jobQuery = useJob(jobParam !== null && jobParam !== 'none' ? jobParam : null);
  const jobDone = jobParam === null || jobParam === 'none' || jobQuery.data?.status === 'done';

  const service = accounts.data;
  const taken = [
    ...new Set([...(service?.enabled ? service.taken : []), ...servers.map((s) => String(s.name))]),
  ];
  const wanted = googleServerName(label, taken);
  const port = auth && service?.enabled ? portFor(service.nextPort, auth.ports) : null;
  const unavailable = service?.enabled === false ? service.reason : null;
  const noPort = service?.enabled === true && auth !== undefined && port === null;
  const blocked = unavailable !== null || noPort;

  const typedProblem = emailProblemOf(email);
  const labelWhy = titleProblem(label);
  const formReady = server !== '' && typedProblem === null && labelWhy === null;
  const emailText = typedProblem === 'bad' ? localize('com_tenant_settings_gw_email_bad') : null;
  const labelText =
    labelWhy === 'chars' || labelWhy === 'short'
      ? localize(`com_tenant_settings_connectors_name_${labelWhy}`)
      : null;

  const chosen = chosenVoices(params, voices, servers);
  const voiceIndexes = voices.flatMap((voice, at) =>
    chosen.includes(String(voice.id)) ? [at] : [],
  );
  const whoReady = personal || chosen.length > 0;

  const asked: GoogleStep = steps.find((id) => id === params.get('step')) ?? 'choose';
  // The address says the person got past the second step, which needed the file saved: a reload keeps them where they were.
  const trusted = server !== '' && stepIndex(asked) > stepIndex('google');
  const kept = savedFor ?? (trusted ? server : null);
  const undoApply = useUndoChange(
    params.get('commit'),
    onJob,
    () => {
      // The change was taken back: the client file it named is not used by anything now.
      if (kept) removeClient.mutate(kept);
      leave();
    },
    (message) => setFailure(message || localize('com_tenant_settings_error')),
  );
  const step = resolveStep({
    asked,
    loading: catalog.isLoading,
    busy,
    applied,
    entry: entry !== undefined,
    canKeys,
    clientSaved: server !== '' && (savedFor === server || trusted),
    formReady,
    whoReady,
  });
  const index = steps.indexOf(step);

  // Leaving before the account was added takes the saved client file back (best effort: the service refuses one a server names).
  const left = useRef<string | null>(null);
  left.current = leftBehind(kept, applied);
  const removeNow = removeClient.mutate;
  const dropClient = useCallback(() => {
    const name = left.current;
    left.current = null;
    if (name) removeNow(name);
  }, [removeNow]);
  useEffect(() => dropClient, [dropClient]);

  const go = (id: GoogleStep) => {
    setFailure(null);
    patch({ step: id, ...(step === 'signin' ? { flow: null } : {}) });
  };
  const cancel = () => {
    dropClient();
    leave();
  };

  const onEmail = (next: string) => {
    // The short name follows the address until the person writes their own.
    const own = label !== '' && label !== defaultLabel(email);
    patch({ email: next, ...(own ? {} : { label: defaultLabel(next) }) });
  };

  const submit = () => {
    if (!entry || !auth || port === null) return;
    const request = buildHostedAddRequest({
      name: server,
      label,
      email,
      port,
      hosted: auth.hosted,
      readTools: entry.readTools,
      ...mountingFor(personal, voiceIndexes),
      revision: state.revision,
    });
    setBusy(true);
    setFailure(null);
    save
      .mutateAsync(request)
      .then((result) => {
        save.reset();
        patch({ job: result.job?.id ?? 'none', commit: result.revision });
      })
      .catch((error: unknown) => {
        // A conflict means the settings moved under the wizard: they are read again and the person adds once more.
        if (errorStatus(error) === 409) void client.invalidateQueries(['tenant-settings']);
        setFailure(addFailureText(localize, error, personal));
        // A name taken is changed on the second step, where the short name is.
        if (personal && nameTaken(error)) patch({ step: 'google' });
      })
      .finally(() => setBusy(false));
  };

  const address = inConfig ? String(inConfig.hosted?.email ?? '') : normalEmail(email);
  const title = inConfig ? serverTitle(inConfig, lang) : `${entry?.name ?? ''} ${label}`.trim();
  const subject = entry ? (
    <Subject
      logo={{ kind: 'catalog', id: entry.id }}
      name={title || entry.name}
      hue={entry.id}
      detail={address || localize('com_tenant_settings_gw_runs_here')}
    />
  ) : null;

  const closed = entry ? (
    <Closed summary={localize('com_tenant_settings_cw_closed_summary')}>
      <p className="mt-1">
        {localize('com_tenant_settings_cw_closed_free', { tools: entry.readTools.join(', ') })}
      </p>
      <p className="mt-1">{localize('com_tenant_settings_cw_closed_asks')}</p>
    </Closed>
  ) : null;

  const body = () => {
    if (catalog.isLoading || step === 'choose') {
      return (
        <CatalogStep
          entries={entries}
          loading={catalog.isLoading}
          failed={catalog.isError}
          onRetry={() => void catalog.refetch()}
          chosen={entry?.id ?? null}
          onPick={(picked) =>
            patch(
              choosePatch(
                picked,
                servers.map((s) => String(s.name)),
              ),
            )
          }
          lang={lang}
          byAddress={onByAddress}
          canKeys={canKeys}
        />
      );
    }
    if (step === 'google' && auth) {
      if (accounts.isLoading) {
        return <Loading label={localize('com_tenant_settings_gw_loading')} />;
      }
      return (
        <>
          {subject}
          {unavailable !== null ? (
            <Callout icon tone="warn" role="status">
              {localize('com_tenant_settings_gw_unavailable', { reason: unavailable })}
            </Callout>
          ) : null}
          {noPort ? (
            <Callout icon tone="warn" role="status">
              {localize('com_tenant_settings_gw_no_port')}
            </Callout>
          ) : null}
          <GoogleAppStep
            auth={auth}
            lang={lang}
            email={email}
            label={label}
            emailProblem={emailText}
            labelProblem={labelText}
            server={emailText === null && labelText === null && email.trim() !== '' ? wanted : ''}
            saved={savedFor !== null && savedFor === wanted}
            stale={savedFor !== null && savedFor !== wanted}
            blocked={blocked}
            onEmail={onEmail}
            onLabel={(next) => patch({ label: next })}
            onSaved={(name) => {
              // A file saved under an earlier short name is no longer wanted.
              if (savedFor !== null && savedFor !== name) removeClient.mutate(savedFor);
              setSavedFor(name);
              patch({ server: name });
            }}
          />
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
    if (step === 'add') {
      const names = voices
        .filter((voice) => chosen.includes(String(voice.id)))
        .map((voice) => voiceLabel(voice, lang));
      const sentences = entry
        ? [
            localize('com_tenant_settings_gw_add_adds', { name: title, email: address }),
            ...(personal
              ? [localize('com_connections_add_mine')]
              : [
                  localize('com_tenant_settings_connectors_review_voices', {
                    names: names.join(', '),
                  }),
                  localize('com_tenant_settings_cw_add_roles'),
                ]),
            localize('com_tenant_settings_gw_add_tools', { count: entry.readTools.length }),
            localize('com_tenant_settings_gw_add_file'),
            localize('com_tenant_settings_gw_add_after'),
          ]
        : [];
      return (
        <AddStep
          subject={subject}
          sentences={sentences}
          job={jobParam}
          onRetry={(job) => patch({ job: job.id })}
          onUndo={undoApply}
          problem={failure}
          restart={entry !== undefined}
        />
      );
    }
    if (step === 'signin') {
      return (
        <GoogleSignIn
          server={server}
          email={address}
          flowId={flowId}
          canScreen={service?.enabled === true && service.browsers.enabled}
          lang={lang}
          onFlow={(id) => patch({ flow: id })}
          onSignedIn={setSignedIn}
        />
      );
    }
    const used = voiceIndexesUsing(state.config, server).map((at) => voiceLabel(voices[at], lang));
    return (
      <>
        <CheckPanel
          server={server}
          title={title || server}
          logo={{ kind: 'catalog', id: 'google-workspace' }}
          oauth={false}
          entry={entry}
          lang={lang}
          done={
            used.length > 0
              ? localize('com_tenant_settings_gw_done', {
                  email: address,
                  voices: used.join(', '),
                })
              : localize('com_tenant_settings_gw_done_plain', { email: address })
          }
          onChecked={setChecked}
        />
        <Button
          type="button"
          variant="ghost"
          className="text-text-secondary min-h-11 self-start"
          onClick={() => go('signin')}
        >
          {localize('com_tenant_settings_gw_check_signin')}
        </Button>
      </>
    );
  };

  const primary = ((): Primary | undefined => {
    if (step === 'add') {
      if (applied) {
        return {
          label: localize('com_tenant_settings_next'),
          onClick: () => go('signin'),
          disabled: !jobDone,
        };
      }
      return {
        label: localize('com_tenant_settings_cw_add_do'),
        onClick: submit,
        disabled: !entry || !whoReady || !formReady || port === null || blocked,
        submit: true,
      };
    }
    if (step === 'signin') {
      return {
        label: signedIn
          ? localize('com_tenant_settings_next')
          : localize('com_tenant_settings_gw_skip'),
        onClick: () => go('check'),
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

  const canNext: Record<GoogleStep, boolean> = {
    choose: entry !== undefined,
    google:
      entry !== undefined &&
      wanted !== '' &&
      savedFor === wanted &&
      typedProblem === null &&
      !blocked,
    who: whoReady,
    add: false,
    signin: false,
    check: false,
  };

  return (
    <Wizard
      label={localize('com_tenant_settings_gw_label')}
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
      onCancel={cancel}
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
