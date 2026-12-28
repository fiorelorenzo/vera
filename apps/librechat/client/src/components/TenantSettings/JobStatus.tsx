import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, DANGER } from './ui';
import { useJob, useRetryJob } from './useTenantSettings';
import { usePersonalScope } from './personalScope';
import type { Job } from './types';

const RESTARTING = ['render', 'service', 'rebuild'];

function jobText(status: string, { restart, desktopOn, reason }: Partial<Job>) {
  if (status === 'done') return 'com_tenant_settings_job_done' as const;
  if (status === 'needs-rebuild') return 'com_tenant_settings_job_rebuild' as const;
  if (status === 'failed') {
    if (reason === 'desktop-image-room') return 'com_tenant_settings_job_desktop_room' as const;
    return reason === 'desktop-image'
      ? ('com_tenant_settings_job_desktop_failed' as const)
      : ('com_tenant_settings_job_failed' as const);
  }
  if (desktopOn) return 'com_tenant_settings_job_desktop_on' as const;
  return restart && RESTARTING.includes(restart)
    ? ('com_tenant_settings_job_restarting' as const)
    : ('com_tenant_settings_job_applying' as const);
}

/** What a job's status says, in words the administrator reads: never a step name or an exit code. */
function jobTone(status: string): 'error' | 'ok' | 'info' {
  if (status === 'failed') {
    return 'error';
  }
  return status === 'done' ? 'ok' : 'info';
}

/** One job's status line, polled until it ends, with a Try again when it failed (a retry is a new job: `onRetry` hands it to whoever follows the job) and, when `onUndo` is given, an Undo the change. The shell's foot and an area that starts a job itself share it. */
export function JobStatus({
  id,
  onRetry,
  onUndo,
}: {
  id: string;
  onRetry?: (job: Job) => void;
  /** Offered next to Try again when the job failed and the change that started it is known: the change is taken back. */
  onUndo?: () => void;
}) {
  const localize = useLocalize();
  const job = useJob(id);
  const retry = useRetryJob();
  const status = job.data?.status ?? 'running';
  const failed = status === 'failed';
  // A change of how people sign in that was put back has nothing to run again.
  const putBack = job.data?.guard?.reverted === true;
  // People added with nothing to restart: what failed is giving them their role, which the sentence says.
  const notAdded = job.data?.steps?.some(
    (s) => s.label === 'apply:access' && s.status === 'failed',
  );
  // The Connections page has no route that runs a job again: a person's failed change is undone.
  const personal = usePersonalScope();
  const mayRetry = !personal && !putBack;
  return (
    <Callout icon role="status" tone={jobTone(status)} className="flex flex-col gap-2">
      <span data-testid="settings-job">
        {localize(
          (putBack && 'com_tenant_settings_login_reverted_title') ||
            (notAdded && 'com_tenant_settings_job_access_failed') ||
            jobText(status, job.data ?? {}),
        )}
      </span>
      {failed && (mayRetry || onUndo) ? (
        <div className="flex flex-wrap gap-2">
          {mayRetry ? (
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => retry.mutate(id, { onSuccess: (result) => onRetry?.(result.job) })}
            >
              {localize('com_tenant_settings_retry')}
            </Button>
          ) : null}
          {onUndo ? (
            <Button variant="outline" className={DANGER} onClick={onUndo}>
              {localize('com_tenant_settings_cw_undo')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </Callout>
  );
}
