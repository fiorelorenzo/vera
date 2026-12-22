import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { Button } from '@librechat/client';
import { Logo } from '~/components/Logo';
import type { LogoRef } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import { Callout, CopyLink } from '../../ui';
import { errorStatus, problemText } from '../../useTenantSettings';
import { useCheckConnector } from './api';
import type { CatalogEntry, CheckAnswer } from './api';
import { Line, codeKey, pick } from './common';
import { useSignIn } from './useSignIn';

/**
 * The words of what the one real call found, from the template and never from the tool's own output: "It works: your Linear has 3
 * projects." with a count, "It works: Linear answered." without one. One result is not worded with the plural noun the catalog gives.
 */
export function useCheckSentence() {
  const localize = useLocalize();
  return (name: string, noun: string | undefined, count: number | undefined): string => {
    if (count === undefined || !noun)
      return localize('com_tenant_settings_cw_check_plain', { name });
    if (count === 1) return localize('com_tenant_settings_cw_check_single', { name });
    return localize('com_tenant_settings_cw_check_ok_count', { name, count, noun });
  };
}

/** The sign-in of an OAuth connector: the head's own MCP sign-in in a new tab, and the page waits for it by itself. */
export function SignInBlock({
  server,
  title,
  onSignedIn,
}: {
  server: string;
  title: string;
  onSignedIn: (done: boolean) => void;
}) {
  const localize = useLocalize();
  const { phase, url, start, cancel } = useSignIn(server);
  useEffect(() => onSignedIn(phase === 'done'), [phase, onSignedIn]);
  const unfinished = phase === 'cancelled' || phase === 'expired' || phase === 'failed';
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      {phase === 'checking' ? (
        <ul className="text-sm">
          <Line state="busy" text={localize('com_tenant_settings_cw_signin_looking')} />
        </ul>
      ) : null}
      {phase === 'done' ? (
        <ul className="text-sm">
          <Line state="ok" text={localize('com_tenant_settings_cw_signin_done')} />
        </ul>
      ) : null}
      {phase === 'waiting' ? (
        <>
          <ul className="text-sm">
            <Line state="busy" text={localize('com_tenant_settings_cw_signin_waiting')} />
          </ul>
          <div className="flex flex-wrap items-center gap-3">
            {url ? (
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium underline underline-offset-2"
              >
                {localize('com_tenant_settings_cw_signin_again')}
                <ExternalLink aria-hidden="true" className="h-4 w-4" />
                <span className="sr-only">{localize('com_tenant_settings_cw_new_tab')}</span>
              </a>
            ) : null}
            {url ? <CopyLink link={url} /> : null}
            <Button type="button" variant="outline" className="min-h-11" onClick={cancel}>
              {localize('com_tenant_settings_cw_signin_stop')}
            </Button>
          </div>
        </>
      ) : null}
      {unfinished ? (
        <Callout icon tone="warn" role="status">
          {localize('com_tenant_settings_cw_signin_unfinished')}
        </Callout>
      ) : null}
      {phase === 'idle' || phase === 'starting' || unfinished ? (
        <Button
          type="button"
          className="min-h-11 self-start"
          disabled={phase === 'starting'}
          onClick={() => void start()}
        >
          {phase === 'starting'
            ? localize('com_tenant_settings_cw_signin_opening')
            : localize('com_tenant_settings_cw_signin_button', { name: title })}
        </Button>
      ) : null}
    </div>
  );
}

type Run =
  | { state: 'idle' }
  | { state: 'busy' }
  | { state: 'ok'; answer: CheckAnswer }
  | { state: 'bad'; message: string; needsSignIn: boolean };

/**
 * The Check step, the same for both wizards: the sign-in of an OAuth connector (the page waits for the head's own connection state),
 * then the head's one real read as the person (the catalog's call, worded from its template) or, for a connector by address, the
 * list of tools it answers with. It starts by itself when there is nothing left to wait for, and says why in words when it fails.
 */
export function CheckPanel({
  server,
  title,
  logo,
  oauth,
  entry,
  lang,
  done,
  onChecked,
}: {
  server: string;
  title: string;
  logo: LogoRef | null;
  /** The connector needs the person's own sign-in before anything can be asked of it. */
  oauth: boolean;
  /** The catalog entry, when there is one: its read call is the real call. A connector by address has no call of its own. */
  entry?: CatalogEntry;
  lang: string;
  /** The closing line of the card of the wizard this is the end of. */
  done: string;
  onChecked: (ok: boolean) => void;
}) {
  const localize = useLocalize();
  const sentence = useCheckSentence();
  const check = useCheckConnector();
  const [signedIn, setSignedIn] = useState(!oauth);
  const [run, setRun] = useState<Run>({ state: 'idle' });
  const started = useRef(false);
  const onSigned = useCallback((value: boolean) => setSignedIn(value), []);

  const go = useCallback(() => {
    setRun({ state: 'busy' });
    check.mutate(
      {
        server,
        ...(entry
          ? {
              tool: entry.check.tool,
              arguments: entry.check.arguments ?? {},
              otherwise: entry.check.otherwise,
            }
          : {}),
      },
      {
        onSuccess: (answer) => {
          if (answer.state === 'needs_sign_in') {
            setRun({
              state: 'bad',
              needsSignIn: true,
              message: localize('com_tenant_settings_cw_check_needs_sign_in'),
            });
          } else if (answer.ok && answer.state === 'connected' && answer.call?.ok !== false) {
            setRun({ state: 'ok', answer });
          } else {
            const key = codeKey(answer.code);
            // The sentence that holds the reason ends in its own full stop: a reason that brings one is not said with two.
            const reason = (
              (key ? localize(key, { status: '' }) : answer.reason) ||
              localize('com_tenant_settings_cw_check_unknown')
            ).replace(/[.\s]+$/, '');
            setRun({
              state: 'bad',
              needsSignIn: false,
              message: localize(
                oauth
                  ? 'com_tenant_settings_cw_check_failed_signed_in'
                  : 'com_tenant_settings_cw_check_failed',
                { reason },
              ),
            });
          }
        },
        onError: (error) => {
          const status = errorStatus(error);
          setRun({
            state: 'bad',
            needsSignIn: false,
            message:
              status === undefined || status >= 500 || status === 404
                ? localize('com_tenant_settings_cw_check_unreachable')
                : problemText(error) || localize('com_tenant_settings_cw_check_unknown'),
          });
        },
      },
    );
    // `check` and `localize` are new objects each render; what the call depends on is the server and the entry's call.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server, entry, oauth]);

  useEffect(() => {
    if (signedIn && !started.current) {
      started.current = true;
      go();
    }
  }, [signedIn, go]);
  // Signing out again (a new attempt) lets the check run once more when the sign-in is done.
  useEffect(() => {
    if (!signedIn) started.current = false;
  }, [signedIn]);
  useEffect(() => onChecked(run.state === 'ok'), [run.state, onChecked]);

  const noun = entry ? pick(entry.check.noun, lang) : undefined;
  let okText = '';
  if (run.state === 'ok') {
    okText = entry
      ? sentence(title, noun, run.answer.call?.count)
      : localize('com_tenant_settings_cw_check_ok_tools', { count: run.answer.tools.length });
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <Logo logo={logo} name={title} hue={server} />
        <p className="text-sm font-medium break-words">{title}</p>
      </div>
      {oauth ? <SignInBlock server={server} title={title} onSignedIn={onSigned} /> : null}
      <div aria-live="polite" className="flex flex-col gap-3">
        {run.state === 'busy' ? (
          <ul className="text-sm">
            <Line state="busy" text={localize('com_tenant_settings_cw_check_running')} />
          </ul>
        ) : null}
        {run.state === 'ok' ? (
          <>
            <Callout icon tone="ok" role="status">
              {okText}
            </Callout>
            <div className="text-sm">
              <p className="font-medium">{localize('com_tenant_settings_cw_try_title')}</p>
              <p className="border-border-light bg-surface-secondary mt-0.5 rounded-lg border px-3 py-2 break-words">
                {localize('com_tenant_settings_cw_try_sentence', { name: title })}
              </p>
            </div>
            <p className="text-text-secondary text-sm">{done}</p>
          </>
        ) : null}
        {run.state === 'bad' ? (
          <Callout icon tone="warn" role="status">
            <p>{run.message}</p>
            {!run.needsSignIn || signedIn ? (
              <Button type="button" variant="outline" className="mt-2 min-h-11" onClick={go}>
                {localize('com_tenant_settings_retry')}
              </Button>
            ) : null}
          </Callout>
        ) : null}
      </div>
    </div>
  );
}
