import { Switch } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { useMemoryPause } from './useMaintenance';

/**
 * The person's own memory switch, at the head of the Memory page whatever tab is on show: off, every voice and tool of theirs is answered "memory is
 * paused" and reads and saves nothing, at once; on, it carries on. No restart and no administrator page (the installation's own switch under Features is
 * the administrator's). Not drawn where the installation has no gate, or until the state is known: a switch that guessed would say the wrong thing.
 */
export function MemoryPause() {
  const localize = useLocalize();
  const { query, change, notConfigured } = useMemoryPause();
  const status = query.data;
  if (notConfigured || status == null) {
    return null;
  }
  const on = !status.paused;
  return (
    <section
      aria-label={localize('com_memory_pause_title')}
      data-testid="memory-pause"
      data-paused={status.paused}
      className="border-border-light mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border px-4 py-3 text-sm"
    >
      <Switch
        checked={on}
        disabled={change.isLoading}
        onCheckedChange={(next) => change.mutate(!next)}
        aria-label={localize('com_memory_pause_title')}
        data-testid="memory-pause-switch"
      />
      <p className="text-text-primary min-w-0 flex-1 basis-60" role="status">
        <span className="font-semibold">{localize('com_memory_pause_title')}</span>{' '}
        <span className="text-text-secondary" data-testid="memory-pause-state">
          {localize(on ? 'com_memory_pause_on' : 'com_memory_pause_off')}
        </span>
      </p>
      {change.isError ? (
        <p role="alert" data-testid="memory-pause-error" className="text-status-error w-full">
          {localize('com_memory_pause_error')}
        </p>
      ) : null}
    </section>
  );
}
