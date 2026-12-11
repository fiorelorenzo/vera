import { useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import ScreenView from '~/components/Chat/BrowserPanel/ScreenView';
import { useLocalize } from '~/hooks';
import { AuthContext } from '~/hooks/AuthContext';
import type { TranslationKeys } from '~/hooks';
import { AreaLoading, CONTROL, Callout, CopyLink, FormRow } from '../ui';
import { problemText } from '../useTenantSettings';
import { browserName } from '../browsers/browserName';
import { useBrowsers } from '../useBrowsers';
import { flowReason, profileSignedInTo } from './googleOps';
import { Line } from './wizard/common';
import {
  flowOpen,
  useCancelGoogleSignIn,
  useGoogleSignIn,
  useSendGoogleAddress,
  useStartGoogleSignIn,
} from './wizard/google';

/** What a sign-in that did not finish says, by the word `flowReason` gives. */
const REASONS: Record<string, TranslationKeys> = {
  not_ready: 'com_tenant_settings_gw_code_not_ready',
  wrong_account: 'com_tenant_settings_gw_code_wrong_account',
  denied: 'com_tenant_settings_gw_code_denied',
  bad_address: 'com_tenant_settings_gw_code_bad_address',
  failed: 'com_tenant_settings_gw_code_failed',
  timeout: 'com_tenant_settings_gw_code_timeout',
  expired: 'com_tenant_settings_gw_code_expired',
  cancelled: 'com_tenant_settings_gw_code_cancelled',
};

const LINK =
  'inline-flex min-h-11 items-center gap-1.5 self-start text-sm font-medium text-text-primary underline underline-offset-2';

/**
 * Signing in to a Google account (LOR-800), the fifth step of the Google wizard. Google's sign-in opens in one of the person's own browsers inside the
 * installation (`ScreenView`, the one the browser panel and the profile wizard use) only when that browser is already signed in to Google as exactly this
 * account (LOR-1123): the person confirms the account Google already shows, and the `localhost` address Google then sends the browser to lands inside the
 * installation, where the service reads it from the browser's tabs. Without such a browser, or when the person prefers their own, the step shows the link and a
 * box for the address their browser ended on. The step never makes a browser and never removes or ends one: the profile it opens on is the person's
 * and stays as it was. The flow's id is in the address, so a reload keeps the sign-in going. A sign-in is never required to finish the wizard.
 */
export function GoogleSignIn({
  server,
  email,
  flowId,
  canScreen,
  lang,
  onFlow,
  onSignedIn,
}: {
  server: string;
  email: string;
  /** The flow the address names, if any. */
  flowId: string | null;
  /** The browser harness is on: the person's own browsers inside the installation may be offered. */
  canScreen: boolean;
  lang: string;
  onFlow: (id: string | null) => void;
  onSignedIn: (signedIn: boolean) => void;
}) {
  const localize = useLocalize();
  const ids = { address: useId() };
  const read = useGoogleSignIn(flowId);
  const start = useStartGoogleSignIn();
  const send = useSendGoogleAddress();
  const cancel = useCancelGoogleSignIn();
  const browsers = useBrowsers(canScreen);
  /** Which start is pending: the one on the person's browser inside the installation, or the one on their own. */
  const [starting, setStarting] = useState<'vera' | 'own' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** The screen is shown while the person is on it; "I'm done" on the screen closes it and the page reads the flow once more. */
  const [screen, setScreen] = useState(true);
  /** The address the browser ended on, as typed: one-time and sensitive, so it is held here only and cleared once sent. */
  const [typed, setTyped] = useState('');
  const [sending, setSending] = useState(false);

  const flow = read.data;
  const open = flowOpen(flow);
  // A flow the service does not know any more (it lives ten minutes) reads as an error with nothing to show.
  const lost = flowId !== null && flow === undefined && read.isError;

  useEffect(() => onSignedIn(flow?.status === 'signed-in'), [flow?.status, onSignedIn]);

  // The browser a flow reads stays as it was: it is never removed. The handoff this step's screen opened on it is ended (the same call as the screen's own
  // "I'm done") once per flow: when the flow is over (also one a reload finds over, whose handoff the page before may have left open), when the person
  // closes the screen, switches to their own browser or leaves. A handoff left open makes every mutating call on the browser wait for a person, so the
  // assistant could not use the browser the person just signed in on.
  const token = useContext(AuthContext)?.token;
  const tokenRef = useRef(token);
  tokenRef.current = token;
  /** The flows whose handoff was ended. */
  const ended = useRef(new Set<string>());
  /** The flows started on a browser that somebody else was already in: their handoff is not this step's to end. After a reload the step cannot know, and takes it as its own. */
  const foreign = useRef(new Set<string>());
  const endScreen = useCallback((id: string, profile: string | null) => {
    if (profile === null || ended.current.has(id) || foreign.current.has(id)) return;
    ended.current.add(id);
    void fetch(`/api/tenant/screen/${encodeURIComponent(profile)}/done`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${tokenRef.current ?? ''}`,
      },
      body: '{}',
    }).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (flow && !open) endScreen(flow.id, flow.profile);
  }, [flow, open, endScreen]);

  // The flow is stopped when the person leaves while it is open.
  const latest = useRef(flow);
  latest.current = flow;
  const stop = cancel.mutate;
  useEffect(
    () => () => {
      const last = latest.current;
      if (!last) return;
      if (flowOpen(last)) stop(last.id);
      endScreen(last.id, last.profile);
    },
    [stop, endScreen],
  );

  const profiles = browsers.data?.enabled ? browsers.data.profiles : [];
  const via = canScreen ? profileSignedInTo(profiles, email) : undefined;
  const flowBrowser = profiles.find((each) => each.name === flow?.profile);

  /** Starts a flow on `profile` (the person's browser inside the installation), or with none a flow that waits for the address the person pastes. */
  const begin = async (profile?: string) => {
    setProblem(null);
    setStarting(profile ? 'vera' : 'own');
    try {
      // Whether somebody is already in the browser is read now, not from the list as it was up to 15 seconds ago: a handoff that was there before this
      // step's is theirs to end, not this step's.
      const held = profile
        ? (await browsers.refetch()).data?.profiles.find((each) => each.name === profile)?.state ===
          'signing-in'
        : false;
      const answer = await start.mutateAsync({ server, ...(profile ? { profile } : {}) });
      if (held) foreign.current.add(answer.flow.id);
      setScreen(true);
      onFlow(answer.flow.id);
    } catch (error) {
      setProblem(problemText(error) || localize('com_tenant_settings_error'));
    } finally {
      setStarting(null);
    }
  };

  /** Moves from the browser inside the installation to the person's own: the flow that reads it ends and a new one waits for the pasted address. */
  const ownBrowser = async () => {
    if (flow && open) {
      await cancel.mutateAsync(flow.id).catch(() => undefined);
    }
    if (flow) endScreen(flow.id, flow.profile);
    await begin();
  };

  const paste = async () => {
    if (!flow || typed.trim() === '') return;
    const address = typed.trim();
    setSending(true);
    setProblem(null);
    try {
      await send(flow.id, address);
    } catch (error) {
      setProblem(problemText(error) || localize('com_tenant_settings_error'));
    } finally {
      // Whatever the answer, the address is not kept: a wrong one is typed again, and the flow's own answer says so.
      setTyped('');
      setSending(false);
    }
  };

  const reason = flow ? flowReason(flow) : null;
  const badAddress = open && flow?.code === 'bad_address';

  let body;
  if (flow?.status === 'signed-in') {
    body = (
      <Callout icon tone="ok" role="status">
        {flow.as
          ? localize('com_tenant_settings_gw_signin_done', { as: flow.as })
          : localize('com_tenant_settings_gw_signin_done_plain')}
      </Callout>
    );
  } else if (flow && open) {
    const shown = flow.profile !== null && screen;
    body = (
      <>
        {/* The screen has its own loader while it starts and connects: a line of words beside it would be a second one for the same wait. */}
        {flow.status === 'linking' || !shown ? (
          <ul className="text-sm" aria-live="polite">
            <Line
              state="busy"
              text={
                flow.status === 'linking'
                  ? localize('com_tenant_settings_gw_signin_linking')
                  : localize('com_tenant_settings_gw_signin_waiting', { email })
              }
            />
          </ul>
        ) : null}
        {flow.profile && screen ? (
          <>
            <div
              className="border-border-light bg-surface-primary flex h-[28rem] min-h-0 flex-col overflow-hidden rounded-lg border md:h-[34rem]"
              data-testid="wizard-screen"
            >
              <ScreenView
                key={flow.id}
                profile={flow.profile}
                label={
                  flowBrowser
                    ? browserName(flowBrowser, lang)
                    : localize('com_tenant_settings_gw_screen_label')
                }
                page={flow.link ?? undefined}
                startsBrowser
                onRelease={() => {
                  // Its "I'm done" ends the handoff itself, but its "Close" while it is not live does not: ending it here is the same call, and once.
                  endScreen(flow.id, flow.profile);
                  setScreen(false);
                  void read.refetch();
                }}
              />
            </div>
            <p className="text-text-secondary text-xs">
              {localize('com_tenant_settings_gw_screen_hint', { email })}
            </p>
          </>
        ) : null}
        {flow.profile && !screen ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 self-start"
            onClick={() => {
              // Opening the screen again starts a new handoff, which this step ends in its turn.
              ended.current.delete(flow.id);
              setScreen(true);
            }}
          >
            {localize('com_tenant_settings_gw_screen_again')}
          </Button>
        ) : null}
        {!flow.profile ? (
          <div className="flex flex-col gap-3" data-testid="google-paste">
            <p className="text-sm">{localize('com_tenant_settings_gw_own_intro', { email })}</p>
            {flow.link ? (
              <div className="flex flex-wrap items-center gap-3">
                <a href={flow.link} target="_blank" rel="noopener noreferrer" className={LINK}>
                  {localize('com_tenant_settings_gw_own_open')}
                  <ExternalLink aria-hidden="true" className="h-4 w-4" />
                  <span className="sr-only">{localize('com_tenant_settings_cw_new_tab')}</span>
                </a>
                <CopyLink link={flow.link} />
              </div>
            ) : null}
            <FormRow
              label={localize('com_tenant_settings_gw_own_address')}
              help={localize('com_tenant_settings_gw_own_address_help')}
              problem={badAddress ? localize('com_tenant_settings_gw_code_bad_address') : null}
              htmlFor={ids.address}
            >
              <Input
                id={ids.address}
                className={CONTROL}
                type="url"
                inputMode="url"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={typed}
                aria-invalid={badAddress ? true : undefined}
                aria-describedby={
                  badAddress ? `${ids.address}-help ${ids.address}-problem` : `${ids.address}-help`
                }
                onChange={(event) => setTyped(event.target.value)}
              />
            </FormRow>
            <Button
              type="button"
              className="min-h-11 self-start"
              disabled={typed.trim() === '' || sending}
              onClick={() => void paste()}
            >
              {localize('com_tenant_settings_gw_own_send')}
            </Button>
          </div>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {flow.profile ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              loading={starting === 'own'}
              disabled={starting !== null}
              onClick={() => void ownBrowser()}
            >
              {localize('com_tenant_settings_gw_own_instead')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            className="text-text-secondary min-h-11"
            onClick={() => cancel.mutate(flow.id)}
          >
            {localize('com_tenant_settings_gw_signin_stop')}
          </Button>
        </div>
      </>
    );
  } else if (canScreen && browsers.isLoading) {
    body = <AreaLoading />;
  } else {
    const over = flow !== undefined || lost;
    const retry = localize('com_tenant_settings_retry');
    const ownLabel = via
      ? localize('com_tenant_settings_gw_own_instead')
      : localize(over ? 'com_tenant_settings_retry' : 'com_tenant_settings_gw_signin_start');
    // The pending button carries its own mark: no line of words beside it.
    body = (
      <>
        {starting === null && over ? (
          <Callout icon tone="warn" role="status">
            {lost
              ? localize('com_tenant_settings_gw_signin_lost')
              : localize(REASONS[reason ?? 'failed'] ?? REASONS.failed, { email })}
          </Callout>
        ) : null}
        <div className="flex flex-col gap-4">
          {via ? (
            <div className="flex flex-col items-start gap-2">
              <p className="text-sm">
                {localize('com_tenant_settings_gw_signin_vera_note', {
                  name: browserName(via, lang),
                  email,
                })}
              </p>
              <Button
                type="button"
                className="min-h-11"
                loading={starting === 'vera'}
                disabled={starting !== null}
                onClick={() => void begin(via.name)}
              >
                {over
                  ? retry
                  : localize('com_tenant_settings_gw_signin_vera', {
                      name: browserName(via, lang),
                    })}
              </Button>
            </div>
          ) : null}
          <div className="flex flex-col items-start gap-2">
            <p className="text-text-secondary text-sm">
              {localize('com_tenant_settings_gw_signin_own_note')}
            </p>
            <Button
              type="button"
              variant={via ? 'outline' : 'default'}
              className="min-h-11"
              loading={starting === 'own'}
              disabled={starting !== null}
              onClick={() => void begin()}
            >
              {ownLabel}
            </Button>
          </div>
        </div>
      </>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">{localize('com_tenant_settings_gw_signin_intro', { email })}</p>
      {problem ? (
        <Callout icon tone="error">
          {problem}
        </Callout>
      ) : null}
      {body}
      {flow?.status === 'signed-in' ? null : (
        <p className="text-text-secondary text-xs">
          {localize('com_tenant_settings_gw_signin_later')}
        </p>
      )}
    </div>
  );
}
