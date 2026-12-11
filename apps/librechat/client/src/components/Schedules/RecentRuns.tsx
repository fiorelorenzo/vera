import { useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Play } from 'lucide-react';
import { Button, StatusBadge } from '@librechat/client';
import type { TSchedule } from 'librechat-data-provider';
import { Loading } from '~/components/Loading';
import { useMarkScheduleSeenMutation, useScheduleRunsQuery } from '~/data-provider';
import { useClockFormat, useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { formatRunInstant } from './cadence';
import { isUnseenRun, runDuration, runReason } from './runs';
import { RUN_LOOK } from './status';
import useScheduleActions from './useScheduleActions';

const CHIP =
  'inline-flex h-11 items-center gap-2 rounded-lg border px-3 text-sm text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-primary md:h-9';

/** The blue dot of a result nobody has opened, with the words for a screen reader. */
function UnseenDot({ label }: { label: string }) {
  return (
    <span className="inline-flex shrink-0 items-center" data-testid="run-unseen">
      <span aria-hidden="true" className="bg-status-info size-2 rounded-full" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/**
 * The last ten runs of the schedule on show (2026-12-01, scheduled chats): when it ran, the outcome as a badge, how long it took, the reason in one
 * line when it did not give a result, and the chat it left. A result that landed after the person last opened this schedule carries a blue dot; the
 * schedule is marked seen once the list is on screen, and the dots stay until the person leaves, so what is new is still visible after the count
 * on the rail icon has dropped.
 */
function RunsOf({ schedule }: { schedule: TSchedule }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const actions = useScheduleActions(schedule);
  const runs = useScheduleRunsQuery(schedule.id);
  const markSeen = useMarkScheduleSeenMutation();
  /** What counted as seen when this list first arrived for this schedule: the dots of this visit are measured against it, not against the poll that follows. */
  const baseline = useRef(new Map<string, number>());
  if (runs.data != null && !baseline.current.has(schedule.id)) {
    baseline.current.set(schedule.id, new Date(runs.data.seenAt ?? schedule.createdAt).getTime());
  }
  const seenAt = baseline.current.get(schedule.id) ?? Number.POSITIVE_INFINITY;

  const unseenCount = schedule.unseenRuns ?? 0;
  const { mutate } = markSeen;
  useEffect(() => {
    if (runs.data != null && unseenCount > 0 && document.visibilityState === 'visible') {
      mutate(schedule.id);
    }
  }, [runs.data, unseenCount, schedule.id, mutate]);

  return (
    <section aria-labelledby="schedule-runs-title" data-testid="schedule-runs">
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="schedule-runs-title" className="min-w-0 flex-1 text-base font-semibold">
          {schedule.name}
          <span className="text-text-secondary ml-2 text-sm font-normal">
            {localize('com_ui_schedule_runs_title')}
          </span>
        </h2>
        {actions.canWrite ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={actions.running}
            onClick={actions.runNow}
          >
            <Play className="size-4" aria-hidden="true" />
            {localize('com_ui_schedule_run_now')}
          </Button>
        ) : null}
      </div>
      {runs.isLoading ? <Loading label={localize('com_ui_schedule_runs_loading')} /> : null}
      {runs.isError ? (
        <div role="alert" className="text-status-error flex items-center gap-3 text-sm">
          <p>{localize('com_ui_schedule_runs_error')}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => runs.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      ) : null}
      {runs.data != null && runs.data.runs.length === 0 ? (
        <p className="text-text-secondary text-sm">{localize('com_ui_schedule_runs_none')}</p>
      ) : null}
      {runs.data != null && runs.data.runs.length > 0 ? (
        <ul
          className="divide-border-light border-border-light divide-y rounded-lg border"
          aria-label={localize('com_ui_schedule_runs_title')}
        >
          {runs.data.runs.map((run) => {
            const look = RUN_LOOK[run.status];
            const reason = runReason(run, localize);
            const duration = runDuration(run.durationMs);
            const unseen = isUnseenRun(run, seenAt);
            return (
              <li
                key={run.scheduledFor}
                data-testid="schedule-run"
                data-status={run.status}
                className={cn(
                  'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1 px-4 py-3',
                  'md:grid-cols-[1rem_minmax(8rem,12rem)_9rem_4.5rem_minmax(0,1fr)_7rem]',
                )}
              >
                <span className="hidden md:block">
                  {unseen ? <UnseenDot label={localize('com_ui_schedule_run_unseen')} /> : null}
                </span>
                <time
                  dateTime={run.scheduledFor}
                  className="text-text-primary flex items-center gap-2 text-sm font-medium tabular-nums"
                >
                  <span className="md:hidden">
                    {unseen ? <UnseenDot label={localize('com_ui_schedule_run_unseen')} /> : null}
                  </span>
                  {formatRunInstant(
                    new Date(run.scheduledFor),
                    schedule.timezone,
                    i18n.language,
                    hour12,
                  )}
                </time>
                <span className="justify-self-end md:justify-self-start">
                  <StatusBadge
                    tone={look.tone}
                    icon={look.icon}
                    busy={look.busy}
                    label={localize(look.label)}
                  />
                </span>
                <span className="text-text-secondary text-sm tabular-nums md:text-right">
                  {duration}
                </span>
                <span className="text-text-secondary col-span-2 min-w-0 text-sm break-words md:col-span-1">
                  {reason}
                </span>
                {run.conversationId ? (
                  <Link
                    to={`/c/${run.conversationId}`}
                    data-testid="schedule-run-open"
                    className="text-text-primary hover:text-text-secondary focus-visible:ring-text-primary col-span-2 inline-flex min-h-11 items-center rounded-sm text-sm font-medium underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none md:col-span-1 md:justify-self-end"
                  >
                    {localize('com_ui_schedule_run_open_chat')}
                  </Link>
                ) : (
                  <span className="hidden md:block" />
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      <p className="text-text-secondary mt-3 text-xs">
        {localize('com_ui_schedule_runs_unseen_note')}
      </p>
    </section>
  );
}

/**
 * The runs tab: one chip per schedule, the one on show chosen by the person (the first with unseen results when they have not chosen), then that
 * schedule's last ten runs. Chips, not a drop-down: a person has at most ten schedules and sees which ones have news.
 */
export default function RecentRuns({
  schedules,
  selectedId,
  onSelect,
}: {
  schedules: TSchedule[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const localize = useLocalize();
  const selected =
    schedules.find((schedule) => schedule.id === selectedId) ??
    schedules.find((schedule) => (schedule.unseenRuns ?? 0) > 0) ??
    schedules[0];
  return (
    <div>
      <div
        role="group"
        aria-label={localize('com_ui_schedule_runs_pick')}
        className="mb-5 flex flex-wrap gap-2"
      >
        {schedules.map((schedule) => {
          const on = schedule.id === selected?.id;
          const unseen = schedule.unseenRuns ?? 0;
          return (
            <button
              key={schedule.id}
              type="button"
              aria-pressed={on}
              data-testid={`schedule-runs-chip-${schedule.id}`}
              onClick={() => onSelect(schedule.id)}
              className={cn(
                CHIP,
                on
                  ? 'border-border-heavy bg-surface-active-alt'
                  : 'border-border-medium bg-presentation hover:bg-surface-hover',
              )}
            >
              {schedule.name}
              {unseen > 0 ? (
                <span className="text-status-info inline-flex items-center gap-1 text-xs font-semibold tabular-nums">
                  <span aria-hidden="true" className="bg-status-info size-2 rounded-full" />
                  {unseen}
                  <span className="sr-only">{localize('com_ui_schedule_run_unseen')}</span>
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {selected != null ? <RunsOf key={selected.id} schedule={selected} /> : null}
    </div>
  );
}
