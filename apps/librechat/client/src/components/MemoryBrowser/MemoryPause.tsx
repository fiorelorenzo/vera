import { Pause } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger, Switch } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { useMemoryPause } from './useMaintenance';

/**
 * The person's own memory switch, in the page's header: a state that reads at a glance (a dot and "Active", or "Paused" on the warning ground)
 * and opens the choice with its sentence. Off, every voice and tool of theirs is answered "memory is paused" and reads and saves nothing, at
 * once; on, it carries on. No restart and no administrator page (the installation's own switch under Features is the administrator's). Not
 * drawn where the installation has no gate, or until the state is known: a switch that guessed would say the wrong thing.
 */
export function MemoryPause({ bank }: { bank?: string | null }) {
  const localize = useLocalize();
  const { query, change, notConfigured } = useMemoryPause();
  const status = query.data;
  if (notConfigured || status == null) {
    return null;
  }
  const on = !status.paused;
  const state = localize(on ? 'com_memory_state_active' : 'com_memory_state_paused');
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="memory-pause"
          data-paused={status.paused}
          aria-label={`${localize('com_memory_pause_title')}: ${state}`}
          className={cn(
            'duration-motion-fast focus-visible:ring-text-primary inline-flex h-11 items-center gap-2 rounded-lg px-3 text-sm font-semibold whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:outline-none md:h-10',
            on
              ? 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
              : 'bg-status-warning-subtle text-status-warning border-status-warning-border border',
          )}
        >
          {on ? (
            <span aria-hidden="true" className="bg-status-success size-2 rounded-full" />
          ) : (
            <Pause aria-hidden="true" className="size-4" />
          )}
          {/* On a phone the header has no room for the word beside a healthy dot; "Paused" is always written out. */}
          <span className={cn(on && 'max-md:sr-only')}>{state}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80">
        <div className="flex flex-col gap-3 p-4 text-sm">
          <div className="flex items-start gap-3">
            <p className="min-w-0 flex-1" role="status">
              <span className="block font-semibold">{localize('com_memory_pause_title')}</span>
              <span className="text-text-secondary" data-testid="memory-pause-state">
                {localize(on ? 'com_memory_pause_on' : 'com_memory_pause_off')}
              </span>
            </p>
            <Switch
              checked={on}
              disabled={change.isLoading}
              onCheckedChange={(next) => change.mutate(!next)}
              aria-label={localize('com_memory_pause_title')}
              data-testid="memory-pause-switch"
            />
          </div>
          {change.isError ? (
            <p role="alert" data-testid="memory-pause-error" className="text-status-error">
              {localize('com_memory_pause_error')}
            </p>
          ) : null}
          {bank ? (
            <p className="text-text-secondary text-xs">
              {localize('com_memory_bank')} <code className="font-mono">{bank}</code>
            </p>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
