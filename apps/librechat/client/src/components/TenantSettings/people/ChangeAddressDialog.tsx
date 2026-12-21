import { useEffect, useRef, useState } from 'react';
import { Button, Input } from '@librechat/client';
import { JobStatus } from '../JobStatus';
import { RESTART_TEXT, restartOfPaths } from '../reach';
import { Callout, FormRow, StepButtons, StepDialog } from '../ui';
import {
  addressPaths,
  changeAddressFailure,
  changeAddressProblemKey,
  newAddressProblem,
  useChangeAddress,
  useJudgeChangeAddress,
} from './address';
import type { NewAddressProblem } from './address';
import { normalizeEmail } from './ops';
import type { SchemaNode } from '../types';
import { useLocalize } from '~/hooks';

type Translate = ReturnType<typeof useLocalize>;

type Props = {
  open: boolean;
  onClose: () => void;
  /** The address the file holds for the person now. */
  email: string;
  /** The role the person is in, for the sentence that names who they are; none for the owner. */
  roleName: string | null;
  config: Record<string, any>;
  schema: SchemaNode;
  /** Tells the area a change is being applied, as the other People dialogs do. */
  onJob: (id: string) => void;
};

const STEPS = 2;
const CONFIRM_STEP = 1;

function problemWords(t: Translate, problem: NewAddressProblem | null, email: string) {
  if (!problem || problem.kind === 'empty') return null;
  if (problem.kind === 'invalid') return t('com_tenant_settings_people_person_email_invalid');
  if (problem.kind === 'same') return t('com_tenant_settings_people_address_problem_same');
  if (problem.kind === 'owner')
    return t('com_tenant_settings_people_person_email_owner', { email });
  return t('com_tenant_settings_people_address_problem_taken', { email });
}

/**
 * Changing one person's address in two steps: the new address, then what will change and what it does (a restart, no Undo). The service moves every
 * place the file keys the person by address in one change, and the head gives their account the new one. The parent mounts it with a new `key` per
 * opening, so a second opening never shows the first answer. Not a staged change: the last step applies it, and says so.
 */
export function ChangeAddressDialog({
  open,
  onClose,
  email,
  roleName,
  config,
  schema,
  onJob,
}: Props) {
  const t = useLocalize();
  const change = useChangeAddress();
  const judge = useJudgeChangeAddress();
  const [step, setStep] = useState(0);
  const [raw, setRaw] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const told = useRef<string | null>(null);
  const problem = newAddressProblem(raw, email, config);
  const next = normalizeEmail(raw);
  const restart = restartOfPaths(schema, addressPaths(config, email));
  const restarts = restart !== 'live';
  // The last step is drawn from the head's judgement of the change, asked when the person reaches it and again once they confirm an account: a refusal shows there, and
  // the button that applies the change exists only when the judgement let it through. An account that holds the address asks to be confirmed first.
  const [held, setHeld] = useState<{ id: string; name: string } | null>(null);
  const failure = change.error
    ? changeAddressFailure(change.error)
    : judge.error
      ? changeAddressFailure(judge.error)
      : null;
  const account = failure?.account ?? held;
  const judged = judge.data !== undefined;
  const judging = judge.isLoading;
  const askJudge = (confirmAccount?: string) =>
    judge.mutate(
      { email, newEmail: next, ...(confirmAccount ? { confirmAccount } : {}) },
      { onError: (error) => setHeld(changeAddressFailure(error).account ?? null) },
    );
  const job = change.data?.settings?.job;

  // The area follows the apply the change starts, once, however many times the answer is read.
  useEffect(() => {
    if (job && told.current !== job.id) {
      told.current = job.id;
      onJob(job.id);
    }
  }, [job, onJob]);

  const done = change.data !== undefined;
  return (
    <StepDialog
      open={open}
      onOpenChange={(value) => (value ? undefined : onClose())}
      title={t('com_tenant_settings_people_address_title')}
      stepTitle={t(
        step === 0
          ? 'com_tenant_settings_people_address_step_new'
          : 'com_tenant_settings_people_address_step_confirm',
      )}
      step={done ? CONFIRM_STEP : step}
      steps={STEPS}
      footer={
        done ? (
          <Button type="button" variant="approve" className="min-h-11" onClick={onClose}>
            {t('com_ui_done')}
          </Button>
        ) : (
          <StepButtons
            step={step}
            last={step === CONFIRM_STEP}
            canNext={problem === null}
            busy={change.isLoading || judging}
            saveLabel={t(
              restarts
                ? 'com_tenant_settings_people_address_confirm_restart'
                : 'com_tenant_settings_people_address_confirm',
            )}
            canSave={judged}
            onBack={() => {
              judge.reset();
              change.reset();
              setConfirmed(false);
              setHeld(null);
              setStep(step - 1);
            }}
            onNext={() => {
              setStep(step + 1);
              askJudge();
            }}
            onSave={() =>
              change.mutate({
                email,
                newEmail: next,
                ...(confirmed && account ? { confirmAccount: account.id } : {}),
              })
            }
            onCancel={onClose}
          />
        )
      }
    >
      {done ? (
        <>
          <Callout tone="ok" role="status">
            {t('com_tenant_settings_people_address_done', { email, newEmail: next })}
          </Callout>
          {job ? (
            <JobStatus
              id={job.id}
              onRetry={(retried) => {
                told.current = retried.id;
                onJob(retried.id);
              }}
            />
          ) : null}
        </>
      ) : null}
      {!done && step === 0 ? (
        <>
          <p className="text-sm break-words">
            {roleName
              ? t('com_tenant_settings_people_address_current', { email, role: roleName })
              : t('com_tenant_settings_people_address_current_owner', { email })}
          </p>
          {config.auth?.kind === 'oidc' ? (
            <Callout tone="info">{t('com_tenant_settings_people_address_oidc')}</Callout>
          ) : null}
          <FormRow
            label={t('com_tenant_settings_people_address_new_label')}
            help={t('com_tenant_settings_people_address_new_help')}
            problem={problemWords(t, problem, next)}
            htmlFor="people-address-new"
          >
            <Input
              id="people-address-new"
              type="email"
              inputMode="email"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className="h-11"
              value={raw}
              aria-invalid={problem !== null && problem.kind !== 'empty'}
              aria-describedby="people-address-new-help people-address-new-problem"
              onChange={(e) => setRaw(e.target.value)}
            />
          </FormRow>
        </>
      ) : null}
      {!done && step === CONFIRM_STEP && judging ? (
        <Callout tone="info" role="status">
          {t('com_tenant_settings_people_address_judging')}
        </Callout>
      ) : null}
      {!done && step === CONFIRM_STEP && !judging ? (
        <>
          {judged ? (
            <>
              <p className="text-sm break-words">
                {t('com_tenant_settings_people_address_summary', { email, newEmail: next })}
              </p>
              <ul className="text-text-secondary list-disc space-y-1 pl-5 text-sm">
                <li>{t('com_tenant_settings_people_address_effect_keeps')}</li>
                <li>{t('com_tenant_settings_people_address_effect_plans')}</li>
                <li>{t('com_tenant_settings_people_address_effect_signin')}</li>
                <li>{t('com_tenant_settings_people_address_effect_noundo')}</li>
              </ul>
              <Callout tone="info">{t(RESTART_TEXT[restart])}</Callout>
            </>
          ) : null}
          {account ? (
            <>
              <Callout tone="error" role="alert">
                {t('com_tenant_settings_people_address_account', {
                  email: next,
                  name: account.name || t('com_tenant_settings_people_address_account_unnamed'),
                  id: account.id,
                })}
              </Callout>
              <label className="flex min-h-11 cursor-pointer items-start gap-2.5 py-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 h-5 w-5 shrink-0"
                  checked={confirmed}
                  onChange={(e) => {
                    setConfirmed(e.target.checked);
                    askJudge(e.target.checked ? account.id : undefined);
                  }}
                />
                <span>{t('com_tenant_settings_people_address_account_confirm')}</span>
              </label>
            </>
          ) : null}
          {failure && !failure.account ? (
            <Callout tone="error" role="alert">
              {t(changeAddressProblemKey(failure.code))}
            </Callout>
          ) : null}
        </>
      ) : null}
    </StepDialog>
  );
}
