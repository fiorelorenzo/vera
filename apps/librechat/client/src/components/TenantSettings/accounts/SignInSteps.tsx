import { useId } from 'react';
import type { ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { InlineMark } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import type { Service } from '../models/kinds';
import { SERVICE_NAME } from '../models/kindUi';
import { useHolderName } from '../models/uses';
import { CONTROL, Callout, CopyLink, FormRow, SAVE } from '../ui';
import { problemText } from '../useTenantSettings';
import type { RedirectProblem } from './ops';
import type { SignIn } from './useSignIn';

/**
 * The two steps every plan sign-in shares, whoever signs in: the one step that opens the plan's sign-in page and takes back the address
 * it ends on, and the step that says how it ended (waiting, an error with a retry, the question a repeated sign-in asks, or the success
 * the caller words). Each comes with its footer, so the member's own dialog and the administrators' add dialog are the same walk.
 */

const PROBLEM_TEXT = {
  malformed: 'com_ui_accounts_paste_malformed',
  nocode: 'com_ui_accounts_paste_nocode',
  state: 'com_tenant_settings_adddialog_paste_state',
} as const satisfies Record<RedirectProblem, string>;

/** "1. Open the sign-in page" and "2. Paste the address it ends on", both on the one step. */
export function SignInPaste({ signIn, service }: { signIn: SignIn; service: Service }) {
  const t = useLocalize();
  const field = useId();
  const plan = t(SERVICE_NAME[service]);
  const message = signIn.problem ? t(PROBLEM_TEXT[signIn.problem]) : null;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium">{t('com_tenant_settings_adddialog_sign_open')}</p>
        <p className="text-text-secondary text-sm">{t('com_ui_accounts_open_help', { plan })}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" className="min-h-11" onClick={signIn.open}>
            <ExternalLink aria-hidden="true" className="mr-2 h-4 w-4" />
            {t('com_ui_accounts_open_button')}
          </Button>
          {signIn.session ? <CopyLink link={signIn.session.url} /> : null}
        </div>
        <Callout tone="info">{t('com_ui_accounts_open_warning', { plan })}</Callout>
      </div>
      <FormRow
        htmlFor={field}
        label={t('com_tenant_settings_adddialog_sign_paste')}
        help={t('com_ui_accounts_paste_help')}
        problem={message}
      >
        <Input
          id={field}
          className={CONTROL}
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="http://localhost:..."
          value={signIn.address}
          aria-invalid={message !== null}
          aria-describedby={`${field}-help${message ? ` ${field}-problem` : ''}`}
          onChange={(e) => {
            signIn.setAddress(e.target.value);
            signIn.clearConnectError();
          }}
        />
      </FormRow>
      {signIn.connectError ? (
        <Callout tone="error">
          {problemText(signIn.connectError) || t('com_ui_accounts_connect_error')}
        </Callout>
      ) : null}
    </div>
  );
}

/** Cancel, Back and Connect: the footer of the step above. */
export function PasteFooter({
  signIn,
  onCancel,
  onBack,
  onSent,
}: {
  signIn: SignIn;
  onCancel: () => void;
  onBack: () => void;
  /** The proxy answered the pasted address: the caller goes to the next step. */
  onSent: () => void;
}) {
  const t = useLocalize();
  return (
    <>
      <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onCancel}>
        {t('com_ui_cancel')}
      </Button>
      <Button type="button" variant="outline" className="min-h-11" onClick={onBack}>
        {t('com_tenant_settings_back')}
      </Button>
      <Button
        type="button"
        className={SAVE}
        disabled={!signIn.ready || signIn.connecting}
        onClick={() => signIn.connect(onSent)}
      >
        {signIn.connecting ? t('com_ui_accounts_connecting') : t('com_ui_accounts_connect')}
      </Button>
    </>
  );
}

/**
 * How the sign-in ended. `ok` is what the caller shows when it worked; the rest is the same everywhere: the proxy's own words when it
 * failed, the wait, and the question a repeated sign-in asks (this account is already here and someone holds it).
 */
export function SignInDone({
  signIn,
  service,
  ok,
}: {
  signIn: SignIn;
  service: Service;
  ok: ReactNode;
}) {
  const t = useLocalize();
  const nameOfHolder = useHolderName();
  const { outcome } = signIn;
  const plan = t(SERVICE_NAME[service]);
  const held = outcome?.status === 'confirm' ? outcome : null;
  const names =
    held?.account && held.account.holders.length > 0
      ? held.account.holders.map(nameOfHolder).join(', ')
      : '';
  const share = held?.canShare === true;
  const question = names
    ? t(
        share
          ? 'com_tenant_settings_adddialog_held_ask_share'
          : 'com_tenant_settings_adddialog_held_ask',
        { names },
      )
    : t(
        share
          ? 'com_tenant_settings_adddialog_held_ask_share_unknown'
          : 'com_tenant_settings_adddialog_held_ask_unknown',
      );
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      {outcome?.status === 'ok' ? ok : null}
      {held ? (
        <Callout tone="warn" role="alert">
          <span className="block font-medium">
            {t('com_ui_accounts_held_title', { name: held.account?.label ?? '' })}
          </span>
          <span className="mt-1 block">{question}</span>
          <span className="text-text-secondary mt-1 block">
            {t('com_tenant_settings_adddialog_held_note')}
          </span>
        </Callout>
      ) : null}
      {signIn.confirmError ? (
        <Callout tone="error">
          {problemText(signIn.confirmError) || t('com_tenant_settings_error')}
        </Callout>
      ) : null}
      {outcome?.status === 'error' ? (
        <Callout tone="error">
          {outcome.code === 'expired' && t('com_ui_accounts_expired')}
          {outcome.code !== 'expired' &&
            outcome.error &&
            t('com_ui_accounts_failed_with', { reason: outcome.error })}
          {outcome.code !== 'expired' && !outcome.error && t('com_ui_accounts_failed')}
        </Callout>
      ) : null}
      {signIn.startError ? (
        <Callout tone="error">
          {problemText(signIn.startError) || t('com_tenant_settings_error')}
        </Callout>
      ) : null}
      {outcome === null || outcome.status === 'wait' ? (
        <p role="status" className="flex items-center gap-2 text-sm">
          <InlineMark />
          {t('com_ui_accounts_waiting', { plan })}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The footer of the last step of a plan: the three answers to the repeated sign-in (each named for what it does), a retry after an error,
 * and, once it worked, whatever the caller finishes with (`finish`).
 */
export function DoneFooter({
  signIn,
  service,
  onCancel,
  onKept,
  onRestarted,
  finish,
}: {
  signIn: SignIn;
  service: Service;
  onCancel: () => void;
  /** Keep it as it was: nothing changed, the caller closes. */
  onKept: () => void;
  /** A retry started a fresh sign-in: the caller goes back to its paste step. */
  onRestarted: () => void;
  finish: ReactNode;
}) {
  const t = useLocalize();
  const { outcome } = signIn;
  if (outcome?.status === 'ok') return <>{finish}</>;
  if (outcome?.status === 'confirm') {
    return (
      <>
        <Button
          type="button"
          variant="outline"
          className="mr-auto min-h-11"
          disabled={signIn.deciding}
          onClick={() => signIn.decide('keep', onKept)}
        >
          {t('com_tenant_settings_adddialog_held_keep')}
        </Button>
        {outcome.canShare ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={signIn.deciding}
            onClick={() => signIn.decide('share', onKept)}
          >
            {t('com_tenant_settings_adddialog_held_share')}
          </Button>
        ) : null}
        <Button
          type="button"
          className={SAVE}
          disabled={signIn.deciding}
          onClick={() => signIn.decide('move', onKept)}
        >
          {t('com_tenant_settings_adddialog_held_move')}
        </Button>
      </>
    );
  }
  return (
    <>
      <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onCancel}>
        {t('com_ui_cancel')}
      </Button>
      {outcome?.status === 'error' ? (
        <Button
          type="button"
          className="min-h-11"
          disabled={signIn.starting}
          onClick={() => signIn.retry(service, onRestarted)}
        >
          {t('com_ui_retry')}
        </Button>
      ) : null}
    </>
  );
}
