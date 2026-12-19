import { Button } from '@librechat/client';
import { useRecoilValue } from 'recoil';
import { useLocalize } from '~/hooks';
import store from '~/store';
import { useMemoryCleanup } from './useMemoryBrowser';
import type { CleanupReport } from './types';
import { formatAgo } from '~/utils';

/**
 * The cleanup of the person's own memory: when it last ran and what it did, when it runs next, and a button to run it now.
 * Not drawn where the installation has no cleanup (the route answers 404 `MEMORY_CLEANUP_NOT_CONFIGURED`).
 */
export function CleanupPanel() {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const { query, start, notConfigured } = useMemoryCleanup();
  const status = query.data;
  if (notConfigured || (status == null && !query.isError)) {
    return null;
  }
  const startError = start.error as {
    response?: { status?: number; data?: { running?: boolean } };
  } | null;
  /** 409 while idle: the archive was cleaned a few minutes ago. 409 while running just follows the run. */
  const tooSoon =
    startError?.response?.status === 409 && startError.response.data?.running === false;
  const startFailed = start.isError && startError?.response?.status !== 409;
  const running = status?.running === true || start.isLoading;
  const last: CleanupReport | null = status?.last ?? null;
  let next = '';
  if (status != null) {
    next =
      status.schedule.every === 'off' || status.schedule.next == null
        ? localize('com_memory_cleanup_off')
        : formatAgo(status.schedule.next, lang);
  }
  const summary = last
    ? localize('com_memory_cleanup_summary', {
        duplicates: last.counts.duplicates,
        incomplete: last.counts.incomplete,
        stale: last.counts.stale,
        removed: last.counts.modelsRemoved,
      })
    : '';
  /** A report from before the merge step has no merge counts: nothing to say about it. */
  const merged =
    last && ((last.counts.mergedInto ?? 0) > 0 || (last.counts.narration ?? 0) > 0)
      ? localize('com_memory_cleanup_merged', {
          merged: last.counts.merged ?? 0,
          into: last.counts.mergedInto ?? 0,
          narration: last.counts.narration ?? 0,
        })
      : '';

  return (
    <section
      aria-label={localize('com_memory_cleanup_title')}
      data-testid="memory-cleanup"
      className="text-sm"
    >
      <h3 className="mb-2 text-base font-semibold">{localize('com_memory_cleanup_title')}</h3>
      <div className="border-border-light flex flex-col gap-2 rounded-lg border px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            data-testid="memory-cleanup-run"
            disabled={running || status == null}
            onClick={() => start.mutate()}
          >
            {localize(running ? 'com_memory_cleanup_running' : 'com_memory_cleanup_now')}
          </Button>
        </div>
        {startFailed ? (
          <p role="alert" data-testid="memory-cleanup-start-error" className="text-status-error">
            {localize('com_memory_cleanup_start_error')}
          </p>
        ) : null}
        {status == null ? (
          <p role="alert" className="text-status-error">
            {localize('com_memory_cleanup_error')}
          </p>
        ) : (
          <>
            <div role="status" aria-live="polite" className="flex flex-col gap-2">
              <p data-testid="memory-cleanup-last" className="text-text-secondary">
                {last == null
                  ? localize('com_memory_cleanup_never')
                  : localize(
                      last.trigger === 'manual'
                        ? 'com_memory_cleanup_last_manual'
                        : 'com_memory_cleanup_last_schedule',
                      { when: formatAgo(last.finishedAt ?? last.startedAt, lang) },
                    )}
                {last != null && last.outcome !== 'failed' ? ` ${summary}` : ''}
                {merged !== '' ? ` ${merged}` : ''}
              </p>
              {running ? (
                <span className="sr-only">{localize('com_memory_cleanup_running')}</span>
              ) : null}
              {tooSoon ? (
                <p data-testid="memory-cleanup-too-soon" className="text-text-secondary">
                  {localize('com_memory_cleanup_too_soon')}
                </p>
              ) : null}
            </div>
            {last != null && last.outcome !== 'done' ? (
              <div role="alert" data-testid="memory-cleanup-problem" className="text-status-error">
                <p>
                  {localize(
                    last.outcome === 'failed'
                      ? 'com_memory_cleanup_failed'
                      : 'com_memory_cleanup_partial',
                  )}
                </p>
                {last.errors.length > 0 ? (
                  <details className="text-xs">
                    <summary className="cursor-pointer">
                      {localize('com_memory_cleanup_details')}
                    </summary>
                    <ul className="list-disc pl-5">
                      {last.errors.map((error) => (
                        <li key={error}>{error}</li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </div>
            ) : null}
            {last != null && last.remaining > 0 ? (
              <p className="text-text-secondary text-xs">
                {localize('com_memory_cleanup_remaining', { count: last.remaining })}
              </p>
            ) : null}
            <p data-testid="memory-cleanup-next" className="text-text-secondary text-xs">
              {localize('com_memory_cleanup_next', { when: next })}
            </p>
            <p data-testid="memory-cleanup-schedule" className="text-text-secondary text-xs">
              {status.schedule.every === 'off'
                ? localize('com_memory_cleanup_schedule_off')
                : localize('com_memory_cleanup_schedule', {
                    every: localize(
                      status.schedule.every === 'daily'
                        ? 'com_memory_cleanup_every_daily'
                        : 'com_memory_cleanup_every_weekly',
                    ),
                    at: status.schedule.at,
                    zone: status.schedule.timezone,
                  })}
            </p>
          </>
        )}
      </div>
    </section>
  );
}
