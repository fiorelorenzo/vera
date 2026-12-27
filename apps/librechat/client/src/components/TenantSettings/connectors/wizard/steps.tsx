import type { ReactNode } from 'react';
import { Logo } from '~/components/Logo';
import type { LogoRef } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import { JobStatus } from '../../JobStatus';
import { Callout } from '../../ui';
import { useJob } from '../../useTenantSettings';
import type { Job } from '../../types';

/** The connector a step is about: its mark and its name, at the top of the steps that name it. */
export function Subject({
  logo,
  name,
  hue,
  detail,
}: {
  logo: LogoRef | null;
  name: string;
  hue: string;
  /** Under the name: where it lives, or how it signs in. */
  detail?: string;
}) {
  return (
    <div className="flex items-center gap-3">
      <Logo logo={logo} name={name} hue={hue} />
      <div className="min-w-0">
        <p className="text-sm font-semibold break-words">{name}</p>
        {detail ? <p className="text-text-secondary text-xs break-all">{detail}</p> : null}
      </div>
    </div>
  );
}

/** A closed line that opens onto a list (what runs freely, what asks). */
export function Closed({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details className="border-border-light rounded-lg border px-3 text-sm">
      <summary className="flex min-h-11 cursor-pointer items-center font-medium">{summary}</summary>
      <div className="pb-3">{children}</div>
    </details>
  );
}

/**
 * The Add step: what will change, in sentences, and once it is sent the job's status, which survives the head's restart. A failed
 * apply says so and offers its Try again and its Undo (the change stays saved).
 */
export function AddStep({
  subject,
  sentences,
  job,
  onRetry,
  problem,
  restart,
  onUndo,
}: {
  subject: ReactNode;
  sentences: string[];
  /** The job once the change was sent: the line that reads "Applying, about three minutes". */
  job: string | null;
  onRetry: (job: Job) => void;
  problem: string | null;
  restart: boolean;
  /** Takes the change back, when a failed apply left one saved. */
  onUndo?: () => void;
}) {
  const localize = useLocalize();
  const status = useJob(job !== null && job !== 'none' ? job : null).data?.status;
  // "This page comes back by itself" is for a job still running: said under a failure or a finished one it is stale.
  const running = status === undefined || status === 'queued' || status === 'running';
  return (
    <>
      {subject}
      <p className="text-sm">{localize('com_tenant_settings_cw_add_sentence')}</p>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {sentences.map((line) => (
          <li key={line} className="break-words">
            {line}
          </li>
        ))}
      </ul>
      {job === null && restart ? (
        <Callout icon tone="warn">
          {localize('com_tenant_settings_cw_add_restart')}
        </Callout>
      ) : null}
      {job !== null && job !== 'none' ? (
        <div aria-live="polite">
          <JobStatus id={job} onRetry={onRetry} onUndo={onUndo} />
          {running ? (
            <p className="text-text-secondary mt-2 text-xs">
              {localize('com_tenant_settings_cw_add_comes_back')}
            </p>
          ) : null}
        </div>
      ) : null}
      {problem ? (
        <Callout icon tone="error">
          {problem}
        </Callout>
      ) : null}
    </>
  );
}
