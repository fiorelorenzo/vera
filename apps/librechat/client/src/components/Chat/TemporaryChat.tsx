import { HatGlasses } from 'lucide-react';
import { TooltipAnchor } from '@librechat/client';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import useTemporaryChat from '~/hooks/Conversations/useTemporaryChat';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export function TemporaryChat() {
  const localize = useLocalize();
  const { show, isTemporary, isEnforced, toggle } = useTemporaryChat();
  const tooltipDescription = useShortcutHint('toggleTemporaryChat', localize('com_ui_temporary'));
  const ariaKey = useShortcutAriaKey('toggleTemporaryChat');

  if (!show) {
    return null;
  }

  const label = isEnforced ? localize('com_ui_temporary_enforced') : localize('com_ui_temporary');

  return (
    <div className="relative flex flex-wrap items-center gap-2">
      <TooltipAnchor
        description={isEnforced ? label : tooltipDescription}
        render={
          <button
            onClick={toggle}
            aria-label={label}
            aria-pressed={isTemporary}
            aria-disabled={isEnforced}
            aria-keyshortcuts={isEnforced ? undefined : ariaKey}
            className={cn(
              'rounded-theme-control text-text-primary duration-motion-fast touch:size-11 inline-flex size-9 shrink-0 items-center justify-center border transition-colors ease-in-out',
              'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
              isTemporary
                ? 'border-status-warning-border bg-status-warning-subtle text-status-warning'
                : 'border-border-light bg-presentation hover:bg-surface-active-alt shadow-xs',
              isEnforced && 'cursor-not-allowed',
            )}
          >
            <HatGlasses className="icon-md" aria-hidden="true" />
          </button>
        }
      />
    </div>
  );
}

/**
 * The amber bar under the header while a chat is temporary (LOR-1057): what the mode means, always in view, with the same switch
 * in words while it can still be changed. Once the first message is sent the toggle retires and the bar stays as a read-only
 * cue. `role="status"` carries the mode change to assistive technology.
 */
export function TemporaryChatBar() {
  const localize = useLocalize();
  const { show, isTemporary, isEnforced, toggle } = useTemporaryChat();

  if (!isTemporary) {
    return null;
  }

  return (
    <div
      role="status"
      data-testid="temporary-chat-bar"
      className="border-status-warning-border bg-status-warning-subtle text-text-primary touch:min-h-11 flex min-h-9 items-center justify-center gap-2 border-y px-3 py-1 text-sm font-normal"
    >
      <HatGlasses className="text-status-warning size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0">{localize('com_ui_temporary_bar')}</span>
      {show && !isEnforced && (
        <button
          type="button"
          onClick={toggle}
          className="hover:bg-surface-hover focus-visible:ring-text-primary shrink-0 rounded px-2 py-1 font-medium underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
        >
          {localize('com_ui_temporary_turn_off')}
        </button>
      )}
    </div>
  );
}
