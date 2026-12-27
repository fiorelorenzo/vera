import { useEffect, useRef, useState } from 'react';
import { Button, Input } from '@librechat/client';
import { JobStatus } from '../JobStatus';
import { capKey } from '../labels';
import { problemText, useJob, useSaveChange } from '../useTenantSettings';
import { Callout, CONTROL, FormRow, SAVE, StepButtons, StepDialog } from '../ui';
import { linkProblemKey, useMakeLink } from './invites';
import type { InviteState } from './invites';
import { LinkPanel } from './LinkPanel';
import { addPersonRequest, emailProblem, grantsOf, normalizeEmail } from './ops';
import type { EmailProblem } from './ops';
import { useLocalize } from '~/hooks';
type Translate = ReturnType<typeof useLocalize>;

type Props = {
  open: boolean;
  onClose: () => void;
  config: Record<string, any>;
  revision: string;
  /** The role the dialog starts on (its card's own button), or none. The parent mounts the dialog with a new `key` per opening. */
  initialRole?: number | null;
  onJob: (id: string) => void;
  /** With no role to put someone in yet: start the other dialog. */
  onAddRole: () => void;
  /** What the head says about links (`undefined` while unknown): with it the dialog ends on the person's link. */
  invites?: InviteState;
  language: string;
};

const STEP_TITLES = [
  'com_tenant_settings_people_person_step_email',
  'com_tenant_settings_people_person_step_role',
  'com_tenant_settings_people_person_step_summary',
  'com_tenant_settings_people_person_step_link',
] as const;
/** With company sign-in the last step is not a link but the wait for the first sign-in. */
const COMPANY_LAST_TITLE = 'com_tenant_settings_people_person_step_signin';
const STEPS = STEP_TITLES.length;
/** The step that saves; the one after it waits for the change to apply and shows the link. */
const SAVE_STEP = 2;
const LINK_STEP = 3;

/** The words for what is wrong with an email, or null when nothing is (and nothing has been typed is not wrong yet). */
function emailWords(t: Translate, problem: EmailProblem | null, email: string) {
  if (!problem || problem.kind === 'empty') return null;
  if (problem.kind === 'invalid') return t('com_tenant_settings_people_person_email_invalid');
  if (problem.kind === 'owner') {
    return t('com_tenant_settings_people_person_email_owner', { email });
  }
  return t('com_tenant_settings_people_person_email_taken', { email, role: problem.role });
}

/**
 * Add a person to a role in four steps: their email, their role, what will change, then their link. Saving puts them in the
 * role; once the change is applied (somebody who was in no role restarts nothing) Vera makes the one-time link they set their own
 * password from, and shows it once. Closing before that leaves them in the role: their row offers the link later.
 * With company sign-in there is no link: the last step says they sign in with their company account and that their row waits for it.
 */
export function AddPersonDialog({
  open,
  onClose,
  config,
  revision,
  initialRole = null,
  onJob,
  onAddRole,
  invites,
  language,
}: Props) {
  const t = useLocalize();
  const save = useSaveChange();
  const make = useMakeLink();
  const [step, setStep] = useState(0);
  const [raw, setRaw] = useState('');
  const [picked, setPicked] = useState<number | null>(initialRole);
  const [jobId, setJobId] = useState<string | null>(null);
  const asked = useRef(false);
  const job = useJob(jobId);
  const roles: Array<Record<string, any>> = Array.isArray(config.roles) ? config.roles : [];
  const problem = emailProblem(raw, config);
  const email = normalizeEmail(raw);
  const role = picked === null ? undefined : roles[picked];
  const company = invites?.passwords === false;

  const close = onClose;

  // The link is made once, when the change has been applied (or at once when there was nothing to apply). Under company sign-in it is not shown,
  // but making it is what lifts the end of a person's access when they are added again (`tenantInvites.js`, `mint`).
  useEffect(() => {
    if (step !== LINK_STEP || asked.current) return;
    if (jobId === null || job.data?.status === 'done') {
      asked.current = true;
      make.mutate({ email, kind: 'invite' });
    }
  }, [step, jobId, job.data?.status, email, make]);

  const canNext = ((): boolean => {
    if (step === 0) {
      return problem === null;
    }
    return step === 1 ? role !== undefined : true;
  })();
  const send = () => {
    if (picked === null) return;
    save.mutate(addPersonRequest(config, picked, email, revision), {
      onSuccess: (result) => {
        if (result.job) {
          setJobId(result.job.id);
          onJob(result.job.id);
        }
        setStep(LINK_STEP);
      },
    });
  };

  const can = ((): string => {
    if (!role) {
      return '';
    }
    if (role.admin === true) {
      return t('com_tenant_settings_people_person_summary_all');
    }
    return grantsOf(role.grants)
      .map((capability) => t(capKey(capability)).toLowerCase())
      .join(', ');
  })();

  return (
    <StepDialog
      open={open}
      onOpenChange={(next) => (next ? undefined : close())}
      title={t('com_tenant_settings_people_person_title')}
      stepTitle={t(company && step === LINK_STEP ? COMPANY_LAST_TITLE : STEP_TITLES[step])}
      step={step}
      steps={STEPS}
      footer={
        step === LINK_STEP ? (
          <Button type="button" className={SAVE} onClick={close}>
            {t('com_ui_done')}
          </Button>
        ) : (
          <StepButtons
            step={step}
            last={step === SAVE_STEP}
            canNext={canNext}
            busy={save.isLoading}
            saveLabel={t(
              company
                ? 'com_tenant_settings_people_person_save_company'
                : 'com_tenant_settings_people_person_save_link',
            )}
            onBack={() => setStep(step - 1)}
            onNext={() => setStep(step + 1)}
            onSave={send}
            onCancel={close}
          />
        )
      }
    >
      {step === 0 ? (
        <FormRow
          label={t('com_tenant_settings_people_person_email_label')}
          help={t('com_tenant_settings_people_person_email_help')}
          problem={emailWords(t, problem, email)}
          htmlFor="people-person-email"
        >
          <Input
            id="people-person-email"
            type="email"
            inputMode="email"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className={CONTROL}
            value={raw}
            aria-invalid={problem !== null && problem.kind !== 'empty'}
            aria-describedby="people-person-email-help people-person-email-problem"
            onChange={(e) => setRaw(e.target.value)}
          />
        </FormRow>
      ) : null}
      {step === 1 && roles.length === 0 ? (
        <>
          <p className="text-sm">{t('com_tenant_settings_people_person_no_roles')}</p>
          <button
            type="button"
            className="min-h-11 self-start rounded-lg px-1 text-sm font-medium underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            onClick={() => {
              close();
              onAddRole();
            }}
          >
            {t('com_tenant_settings_people_add_role')}
          </button>
        </>
      ) : null}
      {step === 1 && roles.length > 0 ? (
        <fieldset>
          <legend className="text-sm font-medium">
            {t('com_tenant_settings_people_person_role_legend')}
          </legend>
          <p className="text-text-secondary mt-0.5 text-xs">
            {t('com_tenant_settings_people_person_role_help')}
          </p>
          <ul className="mt-2">
            {roles.map((candidate, i) => (
              <li key={String(candidate.name)}>
                <label className="flex min-h-11 cursor-pointer items-start gap-2.5 py-2 text-sm">
                  <input
                    type="radio"
                    name="people-person-role"
                    className="mt-0.5 h-5 w-5 shrink-0"
                    checked={picked === i}
                    onChange={() => setPicked(i)}
                  />
                  <span className="min-w-0">
                    <span className="break-words">{String(candidate.name)}</span>
                    {candidate.admin === true ? (
                      <span className="text-text-secondary block text-xs">
                        {t('com_tenant_settings_people_everything_chip')}
                      </span>
                    ) : null}
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <p className="text-text-secondary mt-2 text-xs">
            {t('com_tenant_settings_people_person_role_none_hint')}
          </p>
        </fieldset>
      ) : null}
      {step === SAVE_STEP && role ? (
        <>
          <p className="text-sm">
            {t('com_tenant_settings_people_person_summary', { email, role: String(role.name) })}
          </p>
          <p className="text-text-secondary text-sm">
            {role.admin === true || grantsOf(role.grants).length > 0
              ? t('com_tenant_settings_people_person_summary_can', { list: can })
              : t('com_tenant_settings_people_person_summary_none')}
          </p>
          <p className="text-sm">
            {t(
              company
                ? 'com_tenant_settings_people_person_after_company'
                : 'com_tenant_settings_people_person_link_after',
            )}
          </p>
          <Callout tone="info">{t('com_tenant_settings_people_apply_time')}</Callout>
          {save.error ? (
            <Callout tone="error">
              {problemText(save.error) || t('com_tenant_settings_error')}
            </Callout>
          ) : null}
        </>
      ) : null}
      {step === LINK_STEP && company ? (
        <>
          {jobId ? (
            <JobStatus
              id={jobId}
              onRetry={(retried) => {
                setJobId(retried.id);
                onJob(retried.id);
              }}
            />
          ) : null}
          <p className="text-sm" role="status">
            {t('com_tenant_settings_people_person_signin_waiting', { email })}
          </p>
        </>
      ) : null}
      {step === LINK_STEP && !company ? (
        <>
          {make.data ? (
            <LinkPanel made={make.data} language={language} />
          ) : (
            <>
              {jobId ? (
                <JobStatus
                  id={jobId}
                  onRetry={(retried) => {
                    setJobId(retried.id);
                    onJob(retried.id);
                  }}
                />
              ) : null}
              {make.error ? (
                <>
                  <Callout tone="error" role="alert">
                    {t(linkProblemKey(make.error))}
                  </Callout>
                  <p className="text-text-secondary text-sm">
                    {t('com_tenant_settings_people_person_link_saved', { email })}
                  </p>
                </>
              ) : (
                <p className="text-text-secondary text-sm" role="status">
                  {job.data?.status === 'done' || jobId === null
                    ? t('com_tenant_settings_people_person_link_making')
                    : t('com_tenant_settings_people_person_link_waiting', { email })}
                </p>
              )}
            </>
          )}
        </>
      ) : null}
    </StepDialog>
  );
}
