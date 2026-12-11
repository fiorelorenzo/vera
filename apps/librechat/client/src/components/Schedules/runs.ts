import type { TScheduleRun } from 'librechat-data-provider';
import type { useLocalize } from '~/hooks';
import { scheduleMCPStatusLabel } from './errors';

type Localize = ReturnType<typeof useLocalize>;

/**
 * Why a run did not give a result, in the person's words, from its status and the structured connector outcomes it carries. The operator's own
 * error text never reaches the page (it is English, and the chat says the rest); a plain failure points at the chat. A run that gave a
 * result, or is still going, has no reason.
 */
export function runReason(
  run: Pick<TScheduleRun, 'status' | 'mcp'>,
  localize: Localize,
): string | null {
  switch (run.status) {
    case 'error': {
      const broken = (run.mcp ?? []).filter((outcome) => outcome.status !== 'ready');
      return broken.length > 0
        ? broken
            .map((outcome) => `${outcome.server}: ${localize(scheduleMCPStatusLabel(outcome))}`)
            .join('; ')
        : localize('com_ui_schedule_reason_error');
    }
    case 'interrupted':
      return localize('com_ui_schedule_reason_interrupted');
    case 'requires_action':
      return localize('com_ui_schedule_reason_approval');
    case 'skipped_balance':
      return localize('com_ui_schedule_reason_balance');
    case 'skipped_overlap':
      return localize('com_ui_schedule_reason_overlap');
    default:
      return null;
  }
}

/** How long a run took: seconds under a minute, then minutes and seconds. Nothing for a run that has no end yet. */
export function runDuration(durationMs: number | undefined): string | null {
  if (durationMs == null) {
    return null;
  }
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const rest = seconds % 60;
  return rest === 0
    ? `${Math.floor(seconds / 60)} min`
    : `${Math.floor(seconds / 60)} min ${rest} s`;
}

/** The moment a run's result landed: when it settled, or, for one waiting on an approval, when it started. */
export function runResultAt(
  run: Pick<TScheduleRun, 'status' | 'settledAt' | 'firedAt'>,
): number | null {
  const at = run.status === 'requires_action' ? run.firedAt : run.settledAt;
  return at != null ? new Date(at).getTime() : null;
}

/** A result is unseen when it landed after the baseline and left a chat to open (a skipped occurrence leaves none). */
export function isUnseenRun(
  run: Pick<TScheduleRun, 'status' | 'settledAt' | 'firedAt' | 'conversationId'>,
  seenAt: number,
): boolean {
  if (run.status === 'started' || run.status.startsWith('skipped')) {
    return false;
  }
  const at = runResultAt(run);
  return at != null && at > seenAt;
}
