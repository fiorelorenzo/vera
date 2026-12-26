import { useEffect, useRef } from 'react';
import { Button } from '@librechat/client';
import { JobStatus } from '../JobStatus';
import { Callout, StepDialog } from '../ui';
import {
  END_ACCESS_RESTART,
  endAccessFailure,
  endAccessProblemKey,
  useEndAccess,
} from './endAccess';
import { RESTART_TEXT } from '../reach';
import { useLocalize } from '~/hooks';

type Props = {
  open: boolean;
  onClose: () => void;
  email: string;
  /** The role the person is in, for the sentence that names what they lose. */
  roleName: string;
  /** Tells the area a change is being applied, as the other People dialogs do. */
  onJob: (id: string) => void;
  /** Goes on to erasing the person instead, where the installation can. */
  onErase?: (email: string) => void;
};

/**
 * Ending one person's access: one question that says exactly what happens, and what does not. The parent mounts it with a new `key` per
 * opening, so a second opening never shows the first answer. Not a staged change: the button does it now, and the answer says so.
 */
export function EndAccessDialog({ open, onClose, email, roleName, onJob, onErase }: Props) {
  const t = useLocalize();
  const end = useEndAccess();
  const told = useRef<string | null>(null);
  const failure = end.error ? endAccessFailure(end.error) : null;
  // The roster change may have been applied even when a clean-up step failed: the area follows its job either way.
  const job = end.data?.settings?.job ?? failure?.job;

  // The area follows the render the roster change starts, once, however many times the answer is read.
  useEffect(() => {
    if (job && told.current !== job.id) {
      told.current = job.id;
      onJob(job.id);
    }
  }, [job, onJob]);

  const done = end.data !== undefined;
  return (
    <StepDialog
      open={open}
      onOpenChange={(next) => (next ? undefined : onClose())}
      title={t('com_tenant_settings_people_end_title')}
      stepTitle={email}
      step={0}
      steps={1}
      footer={
        done ? (
          <Button type="button" variant="approve" className="min-h-11" onClick={onClose}>
            {t('com_ui_done')}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
              {t('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              loading={end.isLoading}
              onClick={() => end.mutate({ email })}
            >
              {failure?.ended
                ? t('com_tenant_settings_people_end_finish')
                : t('com_tenant_settings_people_end_confirm')}
            </Button>
          </>
        )
      }
    >
      {done ? (
        <>
          <Callout tone="ok" role="status">
            {t('com_tenant_settings_people_end_done', { email })}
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
      ) : (
        <>
          <p className="text-sm">
            {t('com_tenant_settings_people_end_ask', { email, role: roleName })}
          </p>
          <ul className="text-text-secondary list-disc space-y-1 pl-5 text-sm">
            <li>{t('com_tenant_settings_people_end_effect_now')}</li>
            <li>{t('com_tenant_settings_people_end_effect_signin')}</li>
            <li>{t('com_tenant_settings_people_end_effect_projects')}</li>
            <li>{t('com_tenant_settings_people_end_effect_records')}</li>
          </ul>
          <p className="text-text-secondary text-sm">{t('com_tenant_settings_people_end_again')}</p>
          {onErase ? (
            <Button
              type="button"
              variant="reject"
              className="min-h-11"
              onClick={() => onErase(email)}
            >
              {t('com_erase_instead')}
            </Button>
          ) : null}
          <Callout tone="info">
            {t(RESTART_TEXT[END_ACCESS_RESTART])} {t('com_tenant_settings_bar_who_everyone')}
          </Callout>
          {failure ? (
            <Callout tone="error" role="alert">
              {t(endAccessProblemKey(failure.code, failure.ended))}
            </Callout>
          ) : null}
        </>
      )}
    </StepDialog>
  );
}
