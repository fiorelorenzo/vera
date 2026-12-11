import { Button, EmptyState } from '@librechat/client';
import { TriangleAlert } from 'lucide-react';
import { useLocalize } from '~/hooks';

interface ScheduleEmptyStateProps {
  /** Only offered where the person can create: a USE-only role has no create path, so the sentence and the button would be a dead end. */
  onCreate?: () => void;
  isError?: boolean;
  onRetry?: () => void;
}

/**
 * Nothing scheduled yet, or the list did not load. The empty state is one sentence that says what to do and one named action
 * (2026-12-01, the guided empty states), with the word voice, which stays the word for who answers (agent is for coding agents).
 */
export default function ScheduleEmptyState({
  onCreate,
  isError = false,
  onRetry,
}: ScheduleEmptyStateProps) {
  const localize = useLocalize();

  if (isError) {
    return (
      <EmptyState
        icon={TriangleAlert}
        title={localize('com_ui_schedules_error')}
        action={
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {localize('com_ui_retry')}
          </Button>
        }
      />
    );
  }

  return (
    <div
      data-testid="schedule-empty"
      className="border-border-medium flex flex-col items-center rounded-lg border px-6 py-10 text-center"
    >
      <h2 className="text-text-primary text-base font-semibold">
        {localize('com_ui_no_schedules_title')}
      </h2>
      {onCreate != null && (
        <>
          <p className="text-text-secondary mt-1 max-w-sm text-sm text-pretty">
            {localize('com_ui_no_schedules')}
          </p>
          <Button type="button" className="mt-4 min-h-11" onClick={onCreate}>
            {localize('com_ui_schedule_create_first')}
          </Button>
        </>
      )}
    </div>
  );
}
