import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { CircleCheck } from 'lucide-react';
import { Button } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { SERVICES } from '../models/kinds';
import type { Service } from '../models/kinds';
import { SERVICE_HELP, SERVICE_NAME } from '../models/kindUi';
import { Callout, SAVE, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { KeyMark, KeyPaste } from './OwnKeys';
import { ServiceMark } from './ServiceMark';
import { DoneFooter, PasteFooter, SignInDone, SignInPaste } from './SignInSteps';
import { useAddKey } from './useAccounts';
import { useSignIn } from './useSignIn';
import type { KeyProvider } from './types';

const STEPS = ['pick', 'sign', 'done'] as const;
const KEY_STEPS = ['pick', 'key', 'done'] as const;

const FOCUS =
  'peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:-outline-offset-2 peer-focus-visible:outline-text-primary';

/** One card of the pick: a radio with its mark, its name and one line of what it is. */
function PickCard({
  name,
  checked,
  blocked,
  mark,
  title,
  help,
  note,
  onChange,
}: {
  name: string;
  checked: boolean;
  blocked: boolean;
  mark: ReactNode;
  title: string;
  help: string;
  note?: string;
  onChange: () => void;
}) {
  return (
    <label
      className={cn('relative flex', blocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer')}
    >
      <input
        type="radio"
        name={name}
        className="peer sr-only"
        checked={checked}
        disabled={blocked}
        onChange={onChange}
      />
      <span
        className={cn(
          'border-border-light flex min-h-11 w-full items-start gap-3 rounded-lg border p-3 text-sm',
          'hover:bg-surface-hover peer-checked:border-text-primary peer-checked:bg-surface-tertiary',
          'motion-safe:transition-colors motion-safe:duration-150',
          FOCUS,
        )}
      >
        {mark}
        <span className="min-w-0">
          <span className="block font-medium">{title}</span>
          <span className="text-text-secondary block text-xs">{help}</span>
          {note ? <span className="mt-1 block text-xs font-medium">{note}</span> : null}
        </span>
      </span>
    </label>
  );
}

/** What is being connected: a plan to sign in to, or a provider to paste one's own API key of. */
type Pick = { service: Service } | { provider: KeyProvider };

/** The plans and the keys, as cards (never a drop-down). */
function PickCards({
  value,
  offered,
  keys,
  onChange,
}: {
  value: Pick | null;
  offered: readonly Service[];
  keys: readonly KeyProvider[];
  onChange: (pick: Pick) => void;
}) {
  const t = useLocalize();
  const name = useId();
  /* Where nothing but keys is on offer, the two plans are not drawn as two dead cards. */
  const plans = offered.length > 0 || keys.length === 0 ? SERVICES : [];
  return (
    <div
      role="radiogroup"
      aria-label={t('com_ui_accounts_pick_legend')}
      className="grid gap-2 sm:grid-cols-2"
    >
      {plans.map((service) => (
        <PickCard
          key={service}
          name={name}
          checked={value !== null && 'service' in value && value.service === service}
          blocked={!offered.includes(service)}
          mark={<ServiceMark service={service} />}
          title={t(SERVICE_NAME[service])}
          help={t(SERVICE_HELP[service])}
          note={offered.includes(service) ? undefined : t('com_ui_accounts_pick_unavailable')}
          onChange={() => onChange({ service })}
        />
      ))}
      {keys.map((provider) => (
        <PickCard
          key={provider.provider}
          name={name}
          checked={
            value !== null && 'provider' in value && value.provider.provider === provider.provider
          }
          blocked={false}
          mark={<KeyMark />}
          title={t('com_ui_accounts_key_name', { provider: provider.label })}
          help={t('com_ui_accounts_key_pick_help')}
          onChange={() => onChange({ provider })}
        />
      ))}
    </div>
  );
}

/**
 * A member's own account or key, in three short steps: which (cards), then for a plan its sign-in page and the address of the page that
 * follows it (which does not load, by design, and is pasted back) and for a key the field it is pasted in, then done. A plan's answer is
 * polled until the proxy has one; its sign-in lives five minutes and is cancelled when the dialog is left unfinished. A key is tried with
 * one small call before it is saved. A member cannot give an account, so there is no "Give it to" here: the administrators' add dialog
 * (`models/AddDialog`) walks the same sign-in and ends with it.
 */
export function AddAccountDialog({
  offered,
  keys = [],
  initialService,
  onClose,
}: {
  /** The plans this person may sign in to (a provider of that plan is set up for their role). */
  offered: readonly Service[];
  /** The providers this person may bring their own API key for. */
  keys?: readonly KeyProvider[];
  initialService?: Service;
  onClose: () => void;
}) {
  const t = useLocalize();
  const signIn = useSignIn();
  const addKey = useAddKey();
  const [step, setStep] = useState(0);
  const [pick, setPick] = useState<Pick | null>(
    initialService && offered.includes(initialService) ? { service: initialService } : null,
  );
  const [key, setKey] = useState('');
  const service = pick !== null && 'service' in pick ? pick.service : null;
  const provider = pick !== null && 'provider' in pick ? pick.provider : null;

  const close = () => {
    signIn.leave();
    onClose();
  };
  const toPaste = () => setStep(1);
  const toDone = () => setStep(2);
  const save = () => {
    if (provider === null || key.trim() === '' || addKey.isLoading) return;
    addKey.mutate(
      { provider: provider.provider, key },
      {
        onSuccess: () => {
          setKey('');
          toDone();
        },
      },
    );
  };

  let pickHelp: TranslationKeys = 'com_ui_accounts_pick_help';
  if (keys.length > 0) {
    pickHelp =
      offered.length > 0 ? 'com_ui_accounts_pick_help_keys' : 'com_ui_accounts_pick_help_key_only';
  }

  let content = (
    <div className="flex flex-col gap-3">
      <p className="text-text-secondary text-sm">{t(pickHelp)}</p>
      <PickCards value={pick} offered={offered} keys={keys} onChange={setPick} />
      {signIn.startError ? (
        <Callout tone="error">
          {problemText(signIn.startError) || t('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </div>
  );
  let footer = (
    <>
      <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={close}>
        {t('com_ui_cancel')}
      </Button>
      <Button
        type="button"
        className="min-h-11"
        disabled={pick === null || signIn.starting}
        onClick={() => (service ? signIn.begin(service, toPaste) : toPaste())}
      >
        {signIn.starting ? t('com_ui_accounts_starting') : t('com_tenant_settings_next')}
      </Button>
    </>
  );
  if (step === 1 && provider) {
    content = (
      <KeyPaste
        provider={provider}
        value={key}
        onChange={setKey}
        onSubmit={save}
        error={addKey.error}
      />
    );
    footer = (
      <>
        <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={close}>
          {t('com_ui_cancel')}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={() => {
            addKey.reset();
            setKey('');
            setStep(0);
          }}
        >
          {t('com_ui_back')}
        </Button>
        <Button
          type="button"
          variant="submit"
          className="min-h-11"
          disabled={key.trim() === '' || addKey.isLoading}
          onClick={save}
        >
          {addKey.isLoading ? t('com_ui_accounts_key_checking') : t('com_ui_accounts_key_check')}
        </Button>
      </>
    );
  }
  if (step === 2 && provider) {
    content = (
      <Callout tone="ok" role="status">
        <span className="flex items-start gap-2">
          <CircleCheck aria-hidden="true" className="text-status-success mt-0.5 h-4 w-4 shrink-0" />
          <span>{t('com_ui_accounts_key_done', { provider: provider.label })}</span>
        </span>
      </Callout>
    );
    footer = (
      <Button type="button" variant="submit" className="min-h-11" onClick={close}>
        {t('com_ui_accounts_finish')}
      </Button>
    );
  }
  if (step === 1 && service) {
    content = <SignInPaste signIn={signIn} service={service} />;
    footer = (
      <PasteFooter
        signIn={signIn}
        onCancel={close}
        onBack={() => {
          signIn.leave();
          setStep(0);
        }}
        onSent={toDone}
      />
    );
  }
  if (step === 2 && service) {
    content = (
      <SignInDone
        signIn={signIn}
        service={service}
        ok={
          <Callout tone="ok" role="status">
            <span className="flex items-start gap-2">
              <CircleCheck
                aria-hidden="true"
                className="text-status-success mt-0.5 h-4 w-4 shrink-0"
              />
              <span>{t('com_ui_accounts_done', { plan: t(SERVICE_NAME[service]) })}</span>
            </span>
          </Callout>
        }
      />
    );
    footer = (
      <DoneFooter
        signIn={signIn}
        service={service}
        onCancel={close}
        onKept={close}
        onRestarted={toPaste}
        finish={
          <Button type="button" className={SAVE} onClick={close}>
            {t('com_ui_accounts_finish')}
          </Button>
        }
      />
    );
  }

  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={t('com_ui_accounts_add')}
      stepTitle={t(`com_tenant_settings_adddialog_step_${(provider ? KEY_STEPS : STEPS)[step]}`)}
      step={step}
      steps={STEPS.length}
      footer={footer}
    >
      {content}
    </StepDialog>
  );
}
