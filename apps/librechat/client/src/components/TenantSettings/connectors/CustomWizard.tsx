import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { LogoRef } from '~/components/Logo';
import { Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { Wizard } from '../Wizard';
import type { Primary } from '../Wizard';
import { Segmented } from '../Choices';
import { serverTitle, voiceLabel } from '../labels';
import { Callout, CONTROL, FormRow } from '../ui';
import { errorStatus, problemText, useJob, useSaveChange } from '../useTenantSettings';
import type { SettingsState } from '../types';
import { usePersonalScope } from '../personalScope';
import {
  addressProblem,
  buildAddRequest,
  credentialRefFor,
  existingRefs,
  gateOf,
  hostOfAddress,
  moveTool,
  mountingFor,
  readToolsOf,
  serverNameFor,
  tidyTitle,
  titleFromHost,
  titleProblem,
} from './ops';
import type { Gate, NewAuth } from './ops';
import { AppGuide } from './wizard/AppGuide';
import { CheckPanel, SignInBlock } from './wizard/CheckPanel';
import { KeyField, useKeyCheck } from './wizard/KeyField';
import { ToolLedger, countGates } from './wizard/ToolLedger';
import { WhoStep } from './wizard/WhoStep';
import { AddStep, Subject } from './wizard/steps';
import { logoSrc, useCheckConnector, useClassify, useDiscover, useProposal } from './wizard/api';
import type { DiscoverTool, Discovery } from './wizard/api';
import {
  Line,
  addFailureText,
  chosenVoices,
  codeKey,
  nameTaken,
  useUndoChange,
  useWizardParams,
} from './wizard/common';
import type { LineState } from './wizard/common';

const NORMAL = ['address', 'access', 'tools', 'who', 'add', 'check'] as const;
const LATER = ['address', 'access', 'who', 'add', 'signin', 'tools'] as const;
type StepId = (typeof NORMAL)[number] | (typeof LATER)[number];

const LABELS: Record<StepId, TranslationKeys> = {
  address: 'com_tenant_settings_cw_step_address',
  access: 'com_tenant_settings_cw_step_access',
  tools: 'com_tenant_settings_cw_step_tools',
  who: 'com_tenant_settings_cw_step_who',
  add: 'com_tenant_settings_cw_step_add',
  check: 'com_tenant_settings_cw_step_check',
  signin: 'com_tenant_settings_cw_step_signin',
};

const HEADINGS: Record<StepId, TranslationKeys> = {
  address: 'com_tenant_settings_cw_head_address',
  access: 'com_tenant_settings_cw_head_access',
  tools: 'com_tenant_settings_cw_head_tools',
  who: 'com_tenant_settings_cw_head_who',
  add: 'com_tenant_settings_cw_head_add',
  check: 'com_tenant_settings_cw_head_check',
  signin: 'com_tenant_settings_cw_head_signin',
};

/** What the Add step says of how it signs in. */
const ADD_AUTH = {
  none: 'com_tenant_settings_connectors_review_nokey',
  key: 'com_tenant_settings_connectors_review_key',
  app: 'com_tenant_settings_cw_add_app',
  oauth: 'com_tenant_settings_cw_add_signin',
} as const;

const AUTH_LINE: Record<Discovery['auth']['kind'], TranslationKeys> = {
  none: 'com_tenant_settings_cw_auth_none',
  key: 'com_tenant_settings_cw_auth_key',
  oauth_dcr: 'com_tenant_settings_cw_auth_dcr',
  oauth_app: 'com_tenant_settings_cw_auth_app',
  unknown: 'com_tenant_settings_cw_auth_unknown',
};

/** What the discovery found it needs, as the Access step treats it: a server that says nothing of its sign-in is asked about. */
type Access = 'none' | 'key' | 'oauth' | 'app';

const accessOf = (found: Discovery, chosen: string | null): Access => {
  switch (found.auth.kind) {
    case 'key':
      return 'key';
    case 'oauth_dcr':
      return 'oauth';
    case 'oauth_app':
      return 'app';
    case 'unknown':
      return chosen === 'key' ? 'key' : 'none';
    default:
      return 'none';
  }
};

/** The tools of a probe that can change things: every one the service did not propose to run freely. */
const changers = (tools: readonly DiscoverTool[], proposal: Record<string, Gate>) =>
  tools.filter((tool) => proposal[tool.name] !== 'free').length;

/** The tools the person moved off what the service proposed, as address parameters (none left is no parameter). */
const movedPatch = (next: { free: string[]; ask: string[] }) => ({
  free: next.free.length > 0 ? next.free : null,
  ask: next.ask.length > 0 ? next.ask : null,
});

const pendingShape = (server: Record<string, any> | undefined): boolean =>
  server !== undefined &&
  server.auth?.kind === 'oauth' &&
  server.gateUnclassified === true &&
  (server.readTools ?? []).length === 0;

/**
 * Wizard 2, a connector by its address (LOR-773): Address, Access, Tools, Who uses it, Add, Check. For an OAuth server that lists no
 * tools before a sign-in the order is Address, Access, Who uses it, Add, Sign in, Tools: the tools are read after the head restarted
 * and the last step is a second apply. The place is in the address (an address with a query is not: it may carry a secret), what a
 * key, a client id or a client secret was is never anywhere but its field, and the wizard sends one change with the revision it loaded.
 */
export function CustomWizard({
  state,
  lang,
  onJob,
}: {
  state: SettingsState;
  lang: string;
  /** Follows a job the wizard did not start in its own page (the undo of a failed apply): the page's foot. */
  onJob?: (id: string) => void;
}) {
  const localize = useLocalize();
  const { params, patch, leave } = useWizardParams();
  // A person's own connector (the Connections page) is mounted by the service: there is no "who uses it" step and no voice in the request.
  const personal = usePersonalScope();
  const save = useSaveChange();
  const client = useQueryClient();
  const discover = useDiscover();
  const proposalCall = useProposal();
  const classify = useClassify();
  const toolsCheck = useCheckConnector();
  const [urlText, setUrlText] = useState(params.get('url') ?? '');
  const [found, setFound] = useState<Discovery | null>(null);
  const [probed, setProbed] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeFailure, setProbeFailure] = useState<string | null>(null);
  /** The probe made with the key: it lists the tools the key sees. */
  const [keyed, setKeyed] = useState<Discovery | null>(null);
  const [key, setKey] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [cleared, setCleared] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [checked, setChecked] = useState(false);
  const undoApply = useUndoChange(params.get('commit'), onJob, leave, (message) =>
    setFailure(message || localize('com_tenant_settings_error')),
  );
  /** After the sign-in: the tools the head lists and what the service proposes for them. */
  const [later, setLater] = useState<{
    tools: DiscoverTool[];
    proposal: Record<string, Gate>;
  } | null>(null);
  const [laterFailure, setLaterFailure] = useState<string | null>(null);
  const seq = useRef(0);

  const servers: Array<Record<string, any>> = state.config.servers ?? [];
  const voices: Array<Record<string, any>> = state.config.voices ?? [];
  const roles: Array<Record<string, any>> = state.config.roles ?? [];
  // A key, or an app's secret, is a credential: saving one needs the right to manage keys (LOR-770).
  const canKeys = state.capabilities.includes('credentials.write');

  const server = params.get('server') ?? '';
  // A connector of another person is a stub with no name on the page of a person: no name in the address is not it.
  const inConfig = server === '' ? undefined : servers.find((s) => String(s.name) === server);
  const jobParam = params.get('job');
  const job2 = params.get('job2');
  const applied = inConfig !== undefined || jobParam !== null;
  const isLater = params.get('later') === '1' || (inConfig !== undefined && pendingShape(inConfig));
  const base: readonly StepId[] = isLater ? LATER : NORMAL;
  const order: readonly StepId[] = personal ? base.filter((id) => id !== 'who') : base;

  const address = urlText.trim();
  const addressIssue = addressProblem(urlText);
  const current = found !== null && probed === address ? found : null;
  const withKey = keyed !== null && probed === address ? keyed : null;
  const seen = withKey ?? current;
  const access: Access | null = current ? accessOf(current, params.get('access')) : null;
  const tools = seen?.tools ?? null;
  const proposal = seen?.proposal ?? {};
  const moved = { free: params.getAll('free'), ask: params.getAll('ask') };

  const jobQuery = useJob(jobParam !== null && jobParam !== 'none' ? jobParam : null);
  const jobDone = jobParam === null || jobParam === 'none' || jobQuery.data?.status === 'done';
  const job2Query = useJob(job2 !== null && job2 !== 'none' ? job2 : null);
  const job2Done = job2 !== null && (job2 === 'none' || job2Query.data?.status === 'done');

  const chosen = chosenVoices(params, voices, servers);
  const voiceIndexes = voices.flatMap((voice, at) =>
    chosen.includes(String(voice.id)) ? [at] : [],
  );

  const title = params.get('title') ?? '';
  const problem = titleProblem(title);
  const nameReady = problem === null && server !== '';

  /** The probe of an address: public, MCP, what it wants, its tools. A refusal of the probe itself is shown in words. */
  const probe = useCallback(
    (text: string, withKeyValue?: string, keep?: boolean) => {
      const target = text.trim();
      if (addressProblem(text) !== null) return Promise.resolve(null);
      seq.current += 1;
      const mine = seq.current;
      if (withKeyValue === undefined) {
        setProbing(true);
        setProbeFailure(null);
      }
      return discover
        .mutateAsync({
          url: target,
          ...(withKeyValue !== undefined
            ? { key: withKeyValue, header: 'Authorization', scheme: 'Bearer' }
            : {}),
        })
        .then((answer) => {
          if (withKeyValue !== undefined) return answer;
          if (mine !== seq.current) return null;
          setFound(answer);
          setKeyed(null);
          setProbed(target);
          const taken = servers.map((s) => String(s.name));
          const proposed = tidyTitle(
            answer.server.title || answer.server.name || titleFromHost(answer.host),
          );
          const own = titleProblem(proposed) === null ? proposed : titleFromHost(answer.host);
          const deferred =
            answer.tools === null &&
            (answer.auth.kind === 'oauth_dcr' || answer.auth.kind === 'oauth_app');
          // Reading the address again on a reload keeps what the person had chosen: the name, the ledger's moves.
          if (answer.ok && !keep) {
            patch({
              title: own,
              server: serverNameFor(own, taken) || null,
              later: deferred ? '1' : null,
              url: /[?#]/.test(target) ? null : target,
              free: null,
              ask: null,
            });
          }
          return answer;
        })
        .catch((error: unknown) => {
          if (withKeyValue !== undefined) throw error;
          if (mine === seq.current) {
            setFound(null);
            setProbed(null);
            setProbeFailure(problemText(error) || localize('com_tenant_settings_error'));
          }
          return null;
        })
        .finally(() => {
          if (withKeyValue === undefined && mine === seq.current) setProbing(false);
          discover.reset();
        });
    },
    // `discover`, `patch` and `localize` are new objects each render; the probe depends on the names taken only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [servers.length],
  );

  // A reload past the Address step holds the address but not what was found: the probe runs again by itself, once, on arrival.
  const [resuming, setResuming] = useState(
    () => !['address', null].includes(params.get('step')) && urlText !== '' && !applied,
  );
  useEffect(() => {
    if (resuming) void probe(urlText, undefined, true).finally(() => setResuming(false));
    // Once, when the wizard opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const keyCheck = useKeyCheck(async (typed) => {
    try {
      const answer = await probe(urlText, typed);
      if (!answer) return { ok: false };
      const refused = answer.checks.find((line) => line.ok === false);
      if (refused || answer.tools === null) {
        return { ok: false, code: refused?.code, reason: refused?.detail };
      }
      setKeyed(answer);
      return { ok: true, tools: answer.tools.length };
    } catch (error) {
      return { ok: false, reason: problemText(error) || undefined };
    }
  }, key);

  const needsKeys = (access === 'key' || access === 'app') && !canKeys;
  const accessReady =
    !needsKeys &&
    (access === 'none' ||
      access === 'oauth' ||
      (access === 'key' && key.trim() !== '' && keyCheck.verdict.state === 'ok') ||
      (access === 'app' &&
        clientId.trim() !== '' &&
        clientSecret.trim() !== '' &&
        Boolean(current?.auth.authorizationUrl) &&
        Boolean(current?.auth.tokenUrl)));
  const toolsReady = isLater || tools !== null;
  const whoReady = personal || chosen.length > 0;

  const asked = ((): StepId => {
    const wanted = params.get('step');
    if (wanted === 'check' && isLater) return 'signin';
    return order.find((id) => id === wanted) ?? 'address';
  })();
  const stepFor = (): StepId => {
    // The secrets were handed to the request and cleared: the step that sent it stays until the answer comes.
    if (busy && !applied) return 'add';
    if (applied) {
      const first: StepId = isLater ? 'signin' : 'check';
      return order.indexOf(asked) < order.indexOf('add') ? first : asked;
    }
    if (asked === 'address') return 'address';
    if (probing || resuming) return asked;
    if (!current?.ok || !nameReady) return 'address';
    if (asked === 'access' || !accessReady) return 'access';
    // The ledger comes before "who" in the plain order, after the sign-in in the other.
    const upTo = (id: StepId) => order.indexOf(asked) >= order.indexOf(id);
    if (!isLater && upTo('tools') && !toolsReady) return 'access';
    if (asked === 'tools' && !isLater) return 'tools';
    if (!whoReady) return 'who';
    return asked === 'check' || asked === 'signin' || asked === 'tools' ? 'add' : asked;
  };
  const step = stepFor();
  const index = order.indexOf(step);

  const go = (id: StepId) => {
    setFailure(null);
    patch({ step: id });
  };

  const setTitle = (next: string) => {
    const taken = servers.map((s) => String(s.name));
    patch({ title: next, server: serverNameFor(next, taken) || null });
  };

  const submit = () => {
    if (!current) return;
    const taken = existingRefs(state.credentials, state.config);
    let auth: NewAuth = { kind: 'none' };
    if (access === 'key') {
      auth = {
        kind: 'key',
        header: 'Authorization',
        scheme: 'Bearer',
        ref: credentialRefFor(server, taken),
        key,
      };
    } else if (access === 'oauth') {
      auth = { kind: 'oauth' };
    } else if (access === 'app') {
      const scope = (params.get('scope') ?? current.auth.scopes?.join(' ') ?? '').trim();
      auth = {
        kind: 'app',
        authorizationUrl: current.auth.authorizationUrl ?? '',
        tokenUrl: current.auth.tokenUrl ?? '',
        ...(scope ? { scope } : {}),
        clientIdRef: credentialRefFor(server, taken, 'CLIENT_ID'),
        clientSecretRef: credentialRefFor(server, taken, 'CLIENT_SECRET'),
        clientId,
        clientSecret,
      };
    }
    const free = (tools ?? [])
      .filter((tool) => gateOf(tool.name, proposal, moved) === 'free')
      .map((tool) => tool.name);
    const request = buildAddRequest({
      title,
      name: server,
      url: address,
      auth,
      // A server whose tools could not be listed before the sign-in starts with none running freely; the Tools step comes after.
      readTools: isLater ? [] : readToolsOf(free),
      ...mountingFor(personal, voiceIndexes),
      revision: state.revision,
    });
    const hadSecret = auth.kind === 'key' || auth.kind === 'app';
    setKey('');
    setClientId('');
    setClientSecret('');
    keyCheck.reset();
    setKeyed(null);
    setCleared(hadSecret);
    setBusy(true);
    setFailure(null);
    save
      .mutateAsync(request)
      .then((result) => {
        save.reset();
        patch({ job: result.job?.id ?? 'none', commit: result.revision });
      })
      .catch((error: unknown) => {
        if (errorStatus(error) === 409) void client.invalidateQueries(['tenant-settings']);
        setFailure(addFailureText(localize, error, personal));
        // A name taken is changed on the Address step; a key or an app's secret was cleared by the request and is asked again.
        if (personal && nameTaken(error)) patch({ step: 'address' });
        else if (hadSecret) patch({ step: 'access' });
      })
      .finally(() => setBusy(false));
  };

  // The Tools step of a server listed only after a sign-in: read the tools through the head, then ask the service what it would propose.
  const loadLater = useCallback(() => {
    setLaterFailure(null);
    setLater(null);
    toolsCheck.mutate(
      { server },
      {
        onSuccess: (answer) => {
          if (answer.state !== 'connected') {
            setLaterFailure(localize('com_tenant_settings_cw_tools_needs_sign_in'));
            return;
          }
          proposalCall.mutate(
            { tools: answer.tools.map((tool) => ({ name: tool.name, readOnly: tool.readOnly })) },
            {
              onSuccess: (result) => setLater({ tools: answer.tools, proposal: result.proposal }),
              onError: (error) =>
                setLaterFailure(problemText(error) || localize('com_tenant_settings_error')),
            },
          );
        },
        onError: () => setLaterFailure(localize('com_tenant_settings_cw_check_unreachable')),
      },
    );
    // The mutations are new objects each render; the load depends on the server.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server]);
  const laterStarted = useRef(false);
  useEffect(() => {
    if (
      step === 'tools' &&
      isLater &&
      applied &&
      jobDone &&
      job2 === null &&
      !laterStarted.current
    ) {
      laterStarted.current = true;
      loadLater();
    }
  }, [step, isLater, applied, jobDone, job2, loadLater]);

  const confirmLater = () => {
    if (!later) return;
    const free = later.tools
      .filter((tool) => gateOf(tool.name, later.proposal, moved) === 'free')
      .map((tool) => tool.name);
    setBusy(true);
    setFailure(null);
    classify
      .mutateAsync({ server, readTools: readToolsOf(free), expectedRevision: state.revision })
      .then((result) => patch({ job2: result.job?.id ?? 'none' }))
      .catch((error: unknown) => {
        const status = errorStatus(error);
        if (status === 409) void client.invalidateQueries(['tenant-settings']);
        setFailure(
          status === 409
            ? localize('com_tenant_settings_cw_conflict')
            : problemText(error) || localize('com_tenant_settings_error'),
        );
      })
      .finally(() => setBusy(false));
  };

  const hostName =
    current?.host ??
    (inConfig ? hostOfAddress(String(inConfig.transport?.url ?? '')) : hostOfAddress(address));
  const subjectTitle = tidyTitle(title) || (inConfig ? serverTitle(inConfig, lang) : hostName);
  const src = logoSrc(current?.logo ?? null);
  let logo: LogoRef | null = null;
  if (src) logo = { kind: 'image', src };
  else if (server && applied) logo = { kind: 'connector', name: server };
  const subject = (detail?: string) => (
    <Subject logo={logo} name={subjectTitle} hue={server || hostName} detail={detail ?? hostName} />
  );

  const refusal = (code: string | undefined, detail: string | undefined): string => {
    const key = codeKey(code);
    return key
      ? localize(key, { status: '' })
      : detail || localize('com_tenant_settings_cw_line_unknown');
  };

  const checklist = () => {
    if (probing) {
      return (
        <ul aria-live="polite" className="flex flex-col gap-1.5 text-sm">
          <Line state="busy" text={localize('com_tenant_settings_cw_probe_public')} />
          <Line state="wait" text={localize('com_tenant_settings_cw_probe_mcp')} />
          <Line state="wait" text={localize('com_tenant_settings_cw_probe_auth')} />
          <Line state="wait" text={localize('com_tenant_settings_cw_probe_tools')} />
        </ul>
      );
    }
    if (!current) return null;
    const line = (id: string) => current.checks.find((each) => each.id === id);
    const state = (id: string): LineState => {
      const each = line(id);
      if (!each || each.ok === null) return 'skip';
      return each.ok ? 'ok' : 'bad';
    };
    /** A line after one that failed was not reached: it is not skipped for what it found, it found nothing. */
    const probeOrder = ['public', 'mcp', 'auth', 'tools'];
    const earlier = (id: string) =>
      probeOrder.slice(0, probeOrder.indexOf(id)).some((before) => state(before) === 'bad');
    // A line that was never reached names what it would have looked at, never a result it does not have.
    let mcpLine = localize('com_tenant_settings_cw_probe_mcp_ok');
    if (earlier('mcp')) mcpLine = localize('com_tenant_settings_cw_probe_mcp');
    else if (state('mcp') === 'bad') mcpLine = localize('com_tenant_settings_cw_probe_mcp_bad');
    let authLine = localize(AUTH_LINE[current.auth.kind]);
    if (earlier('auth')) authLine = localize('com_tenant_settings_cw_probe_auth');
    else if (state('auth') === 'bad') authLine = localize('com_tenant_settings_cw_probe_auth_bad');
    const ask = tools ? changers(tools, proposal) : 0;
    let toolsLine = localize('com_tenant_settings_cw_probe_tools_later');
    if (earlier('tools')) {
      toolsLine = localize('com_tenant_settings_cw_probe_tools');
    } else if (tools) {
      toolsLine = localize('com_tenant_settings_cw_probe_tools_ok', {
        count: tools.length,
        asks: ask,
      });
    } else if (state('tools') === 'bad') {
      toolsLine = localize('com_tenant_settings_cw_probe_tools_bad');
    }
    return (
      <ul aria-live="polite" className="flex flex-col gap-1.5 text-sm" data-testid="cw-checklist">
        <Line
          state={state('public')}
          text={
            state('public') === 'bad'
              ? localize('com_tenant_settings_cw_probe_public_bad')
              : localize('com_tenant_settings_cw_probe_public_ok', { host: current.host })
          }
        >
          {state('public') === 'bad' ? refusal(line('public')?.code, line('public')?.detail) : null}
        </Line>
        <Line state={state('mcp')} text={mcpLine}>
          {state('mcp') === 'bad' ? refusal(line('mcp')?.code, line('mcp')?.detail) : null}
        </Line>
        <Line state={state('auth')} text={authLine}>
          {state('auth') === 'bad' ? refusal(line('auth')?.code, line('auth')?.detail) : null}
        </Line>
        <Line
          state={state('tools') === 'skip' && tools === null ? 'skip' : state('tools')}
          text={toolsLine}
        >
          {state('tools') === 'bad' ? refusal(line('tools')?.code, line('tools')?.detail) : null}
        </Line>
      </ul>
    );
  };

  const addressMessage =
    address !== '' && addressIssue !== null && addressIssue !== 'empty'
      ? localize(
          (
            {
              scheme: 'com_tenant_settings_connectors_addr_scheme',
              space: 'com_tenant_settings_connectors_addr_space',
              malformed: 'com_tenant_settings_connectors_addr_malformed',
              userinfo: 'com_tenant_settings_connectors_addr_userinfo',
            } as const
          )[addressIssue],
        )
      : null;

  const body = () => {
    if (step === 'address') {
      return (
        <>
          <p className="text-sm">{localize('com_tenant_settings_cw_address_sentence')}</p>
          <FormRow
            label={localize('com_tenant_settings_connectors_addr_label')}
            htmlFor="cw-address"
            help={localize('com_tenant_settings_connectors_addr_help')}
            problem={addressMessage}
          >
            <Input
              id="cw-address"
              className={CONTROL}
              type="url"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="https://"
              value={urlText}
              aria-invalid={addressMessage !== null}
              aria-describedby="cw-address-help"
              onChange={(event) => {
                setUrlText(event.target.value);
                setProbeFailure(null);
              }}
              onPaste={(event) => {
                const pasted = event.clipboardData?.getData('text') ?? '';
                if (pasted.trim() !== '') {
                  setUrlText(pasted.trim());
                  event.preventDefault();
                  void probe(pasted);
                }
              }}
              onBlur={() => {
                if (address !== '' && probed !== address && addressIssue === null)
                  void probe(urlText);
              }}
            />
          </FormRow>
          {probing || current || probeFailure ? subject() : null}
          {checklist()}
          {probeFailure ? (
            <Callout icon tone="error">
              {probeFailure}
            </Callout>
          ) : null}
          {current?.ok ? (
            <FormRow
              label={localize('com_tenant_settings_connectors_name_label')}
              htmlFor="cw-title"
              help={localize('com_tenant_settings_connectors_name_help')}
              problem={
                title !== '' && problem && problem !== 'empty'
                  ? localize(
                      problem === 'chars'
                        ? 'com_tenant_settings_connectors_name_chars'
                        : 'com_tenant_settings_connectors_name_short',
                    )
                  : null
              }
            >
              <Input
                id="cw-title"
                className={CONTROL}
                autoComplete="off"
                value={title}
                aria-describedby="cw-title-help"
                onChange={(event) => setTitle(event.target.value)}
              />
              {server !== '' && server !== tidyTitle(title) ? (
                <p className="text-text-secondary text-xs">
                  {localize('com_tenant_settings_connectors_name_hint', { name: server })}
                </p>
              ) : null}
            </FormRow>
          ) : null}
        </>
      );
    }
    if (!current && !applied) {
      return <Line state="busy" text={localize('com_tenant_settings_cw_probe_public')} />;
    }
    if (step === 'access' && current && access) {
      return (
        <>
          {subject()}
          {current.auth.kind === 'unknown' ? (
            <>
              <p className="text-sm">{localize('com_tenant_settings_cw_access_unknown')}</p>
              <Segmented
                label={localize('com_tenant_settings_cw_access_label')}
                value={access}
                onChange={(value) => {
                  setKey('');
                  keyCheck.reset();
                  patch({ access: value });
                }}
                options={[
                  { value: 'none', label: localize('com_tenant_settings_cw_access_none') },
                  {
                    value: 'key',
                    label: localize('com_tenant_settings_cw_access_key'),
                    disabled: !canKeys,
                  },
                ]}
              />
            </>
          ) : null}
          {needsKeys ? (
            <Callout icon tone="warn" role="status">
              {localize('com_tenant_settings_cw_needs_keys')}
            </Callout>
          ) : null}
          {access === 'none' ? (
            <p className="text-sm">{localize('com_tenant_settings_cw_access_none_text')}</p>
          ) : null}
          {access !== 'key' && !isLater && tools === null ? (
            <Callout icon tone="warn">
              {localize('com_tenant_settings_cw_tools_unavailable')}
            </Callout>
          ) : null}
          {access === 'key' && canKeys ? (
            <>
              <p className="text-sm">{localize('com_tenant_settings_cw_access_key_text')}</p>
              <KeyField
                label={localize('com_tenant_settings_connectors_key_label')}
                help={localize('com_tenant_settings_connectors_key_input_help')}
                value={key}
                onChange={setKey}
                verdict={keyCheck.verdict}
                onPaste={keyCheck.onPaste}
              />
              {cleared && key === '' ? (
                <p role="status" className="text-text-secondary text-xs">
                  {localize('com_tenant_settings_connectors_key_cleared')}
                </p>
              ) : null}
            </>
          ) : null}
          {access === 'oauth' ? (
            <p className="text-sm">{localize('com_tenant_settings_cw_access_dcr_text')}</p>
          ) : null}
          {access === 'app' && canKeys ? (
            <>
              <AppGuide
                server={server}
                steps={[
                  localize('com_tenant_settings_cw_app_generic_1'),
                  localize('com_tenant_settings_cw_app_generic_2'),
                  localize('com_tenant_settings_cw_app_generic_3'),
                ]}
                clientId={clientId}
                clientSecret={clientSecret}
                onClientId={setClientId}
                onClientSecret={setClientSecret}
                scope={{
                  value: params.get('scope') ?? current.auth.scopes?.join(' ') ?? '',
                  onChange: (next) => patch({ scope: next === '' ? null : next }),
                }}
              />
              {cleared && clientId === '' && clientSecret === '' ? (
                <p role="status" className="text-text-secondary text-xs">
                  {localize('com_tenant_settings_cw_app_cleared')}
                </p>
              ) : null}
              {!current.auth.authorizationUrl || !current.auth.tokenUrl ? (
                <Callout icon tone="warn">
                  {localize('com_tenant_settings_cw_app_no_urls')}
                </Callout>
              ) : null}
            </>
          ) : null}
        </>
      );
    }
    if (step === 'tools' && !isLater && tools) {
      return (
        <>
          {subject()}
          <ToolLedger
            tools={tools}
            proposal={proposal}
            moved={moved}
            onMove={(name, gate) => {
              const next = moveTool(name, gate, proposal, moved);
              patch(movedPatch(next));
            }}
          />
        </>
      );
    }
    if (step === 'tools' && isLater) {
      if (job2 !== null) {
        return (
          <>
            {subject()}
            <AddStep
              subject={null}
              sentences={[]}
              job={job2}
              onRetry={(next) => patch({ job2: next.id })}
              problem={failure}
              restart={false}
            />
            {job2Done ? (
              <CheckPanel
                server={server}
                title={subjectTitle}
                logo={logo}
                oauth={false}
                lang={lang}
                done={localize('com_tenant_settings_cw_done_custom')}
                onChecked={setChecked}
              />
            ) : null}
          </>
        );
      }
      return (
        <>
          {subject()}
          {!jobDone ? (
            <p className="text-text-secondary text-sm" aria-live="polite">
              {localize('com_tenant_settings_cw_add_comes_back')}
            </p>
          ) : null}
          {laterFailure ? (
            <Callout icon tone="warn" role="status">
              {laterFailure}
            </Callout>
          ) : null}
          {later ? (
            <ToolLedger
              tools={later.tools}
              proposal={later.proposal}
              moved={moved}
              onMove={(name, gate) => {
                const next = moveTool(name, gate, later.proposal, moved);
                patch(movedPatch(next));
              }}
            />
          ) : null}
          {!later && !laterFailure ? (
            <Line state="busy" text={localize('com_tenant_settings_cw_tools_loading')} />
          ) : null}
          {failure ? (
            <Callout icon tone="error">
              {failure}
            </Callout>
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
        />
      );
    }
    if (step === 'add') {
      const names = voices
        .filter((voice) => chosen.includes(String(voice.id)))
        .map((voice) => voiceLabel(voice, lang));
      const counts = tools ? countGates(tools, proposal, moved) : null;
      const sentences = [
        localize('com_tenant_settings_cw_add_adds', { name: subjectTitle, host: hostName }),
        ...(personal
          ? [localize('com_connections_add_mine')]
          : [
              localize('com_tenant_settings_connectors_review_voices', { names: names.join(', ') }),
              localize('com_tenant_settings_cw_add_roles'),
            ]),
        counts && !isLater
          ? localize('com_tenant_settings_cw_add_tools_counted', counts)
          : localize('com_tenant_settings_cw_add_tools_later'),
        localize(ADD_AUTH[access ?? 'none']),
      ];
      return (
        <AddStep
          subject={subject()}
          sentences={sentences}
          job={jobParam}
          onRetry={(next) => patch({ job: next.id })}
          onUndo={undoApply}
          problem={failure}
          restart
        />
      );
    }
    if (step === 'signin') {
      return (
        <>
          {subject()}
          <p className="text-sm">{localize('com_tenant_settings_cw_signin_sentence')}</p>
          <SignInBlock server={server} title={subjectTitle} onSignedIn={setSignedIn} />
        </>
      );
    }
    return (
      <CheckPanel
        server={server}
        title={subjectTitle}
        logo={logo}
        oauth={inConfig?.auth?.kind === 'oauth'}
        lang={lang}
        done={localize('com_tenant_settings_cw_done_custom')}
        onChecked={setChecked}
      />
    );
  };

  const primary = ((): Primary | undefined => {
    if (step === 'add') {
      if (applied) {
        return {
          label: localize('com_tenant_settings_next'),
          onClick: () => go(isLater ? 'signin' : 'check'),
          disabled: !jobDone,
        };
      }
      return {
        label: localize('com_tenant_settings_cw_add_do'),
        onClick: submit,
        disabled: !whoReady || !accessReady || !nameReady || !toolsReady,
        submit: true,
      };
    }
    if (step === 'signin') {
      return {
        label: localize('com_tenant_settings_next'),
        onClick: () => go('tools'),
        disabled: !signedIn,
      };
    }
    if (step === 'tools' && isLater) {
      if (job2 !== null) {
        return {
          label: localize('com_tenant_settings_cw_finish'),
          onClick: leave,
          disabled: !job2Done || !checked,
          submit: true,
        };
      }
      return {
        label: localize('com_tenant_settings_cw_confirm'),
        onClick: confirmLater,
        disabled: !later || !jobDone,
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

  const canNext: Partial<Record<StepId, boolean>> = {
    address: current?.ok === true && nameReady,
    access: accessReady && toolsReady,
    tools: toolsReady,
    who: whoReady,
  };

  return (
    <Wizard
      label={localize('com_tenant_settings_cw_custom_label')}
      steps={order.map((id) => ({ id, label: localize(LABELS[id]) }))}
      index={index}
      heading={localize(HEADINGS[step])}
      canNext={canNext[step] === true}
      busy={busy}
      primary={primary}
      canBack={!applied}
      cancelLabel={applied ? localize('com_tenant_settings_cw_close') : undefined}
      onBack={() => go(order[Math.max(index - 1, 0)])}
      onNext={() => go(order[Math.min(index + 1, order.length - 1)])}
      onCancel={leave}
    >
      {body()}
      {failure && step !== 'add' && step !== 'tools' ? (
        <Callout icon tone="error">
          {failure}
        </Callout>
      ) : null}
    </Wizard>
  );
}
