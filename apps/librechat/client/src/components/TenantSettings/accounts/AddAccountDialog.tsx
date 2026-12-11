import { useId, useState } from 'react';
import { CircleCheck } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { SERVICES } from '../models/kinds';
import type { Service } from '../models/kinds';
import { SERVICE_HELP, SERVICE_NAME } from '../models/kindUi';
import { Callout, SAVE, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { ServiceMark } from './ServiceMark';
import { DoneFooter, PasteFooter, SignInDone, SignInPaste } from './SignInSteps';
import { useSignIn } from './useSignIn';

const STEPS = ['pick', 'sign', 'done'] as const;

const FOCUS =
  'peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:-outline-offset-2 peer-focus-visible:outline-text-primary';

/** Which plan to sign in to, as cards (never a drop-down): its mark, its name and one line of what it is. */
function ServiceCards({
  value,
  offered,
  onChange,
}: {
  value: Service | null;
  offered: readonly Service[];
  onChange: (service: Service) => void;
}) {
  const t = useLocalize();
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label={t('com_ui_accounts_pick_legend')}
      className="grid gap-2 sm:grid-cols-2"
    >
      {SERVICES.map((service) => {
        const blocked = !offered.includes(service);
        return (
          <label
            key={service}
            className={cn(
              'relative flex',
              blocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
            )}
          >
            <input
              type="radio"
              name={name}
              value={service}
              className="peer sr-only"
              checked={value === service}
              disabled={blocked}
              onChange={() => onChange(service)}
            />
            <span
              className={cn(
                'border-border-light flex min-h-11 w-full items-start gap-3 rounded-lg border p-3 text-sm',
                'hover:bg-surface-hover peer-checked:border-text-primary peer-checked:bg-surface-tertiary',
                'motion-safe:transition-colors motion-safe:duration-150',
                FOCUS,
              )}
            >
              <ServiceMark service={service} />
              <span className="min-w-0">
                <span className="block font-medium">{t(SERVICE_NAME[service])}</span>
                <span className="text-text-secondary block text-xs">
                  {t(SERVICE_HELP[service])}
                </span>
                {blocked ? (
                  <span className="mt-1 block text-xs font-medium">
                    {t('com_ui_accounts_pick_unavailable')}
                  </span>
                ) : null}
              </span>
            </span>
          </label>
        );
      })}
    </div>
  );
}

/**
 * A member's own account, in three short steps: which plan (cards), the plan's sign-in page and the address of the page that follows it
 * (which does not load, by design, and is pasted back) on the one step, and the answer the proxy gives, polled until it has one. The
 * sign-in lives five minutes at the proxy and is cancelled when the dialog is left unfinished. A member cannot give an account, so
 * there is no "Give it to" here: the administrators' add dialog (`models/AddDialog`) walks the same sign-in and ends with it.
 */
export function AddAccountDialog({
  offered,
  initialService,
  onClose,
}: {
  /** The plans this person may sign in to (a provider of that plan is set up for their role). */
  offered: readonly Service[];
  initialService?: Service;
  onClose: () => void;
}) {
  const t = useLocalize();
  const signIn = useSignIn();
  const [step, setStep] = useState(0);
  const [service, setService] = useState<Service | null>(
    initialService && offered.includes(initialService) ? initialService : null,
  );

  const close = () => {
    signIn.leave();
    onClose();
  };
  const toPaste = () => setStep(1);
  const toDone = () => setStep(2);

  let content = (
    <div className="flex flex-col gap-3">
      <p className="text-text-secondary text-sm">{t('com_ui_accounts_pick_help')}</p>
      <ServiceCards value={service} offered={offered} onChange={setService} />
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
        disabled={service === null || signIn.starting}
        onClick={() => service && signIn.begin(service, toPaste)}
      >
        {signIn.starting ? t('com_ui_accounts_starting') : t('com_tenant_settings_next')}
      </Button>
    </>
  );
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
      stepTitle={t(`com_tenant_settings_adddialog_step_${STEPS[step]}`)}
      step={step}
      steps={STEPS.length}
      footer={footer}
    >
      {content}
    </StepDialog>
  );
}
