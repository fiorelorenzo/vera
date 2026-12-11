/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The header's toggle for the browser panel (LOR-678, LOR-969), at the right end of the header with every other way into
 * a right panel: a globe icon on every layout (it says what the panel shows, not where it opens), a label on a desktop,
 * the live state (a dot that is green while any profile runs, and the count of tabs those have open) and a tooltip.
 * The tab count needs the panel's own stream, which is open only while the panel is: with the panel closed the toggle
 * knows what the light activity feed says (LOR-983) and no more, so it says whether a browser runs and, from the activity
 * state (LOR-982), whether the assistant is using one ("In use") or waits for a browser answer the person has not been
 * brought to ("Needs you", amber: a person who closed the panel is never overruled by it reopening). It makes no claim
 * before it knows anything: the label alone, never "nothing running". It exists only where a live browser service does;
 * elsewhere it draws nothing.
 */
import { useContext } from 'react';
import { Constants } from 'librechat-data-provider';
import { Globe } from 'lucide-react';
import { TooltipAnchor } from '@librechat/client';
import { useOptionalRightPanel } from '~/components/RightPanel/RightPanelContext';
import { useLocalize } from '~/hooks';
import { useActivity } from '~/hooks/Activity';
import { ChatContext } from '~/Providers/ChatContext';
import { cn } from '~/utils';
import { BrowserLiveContext } from './BrowserLiveContext';
import type { BrowserLiveValue } from './BrowserLiveContext';
import { BROWSER_BUTTON_ID, BROWSER_PANEL_ID } from './ids';

function LiveToggle({ live, className }: { live: BrowserLiveValue; className?: string }) {
  const localize = useLocalize();
  const mode = useOptionalRightPanel()?.mode;
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const { driven, handoffs, approvals } = useActivity(conversationId);
  const tabs = live.summary.tabs;
  // The panel's stream has the tabs; without it (the panel is closed) the activity feed still says which profiles run.
  const running =
    live.state != null
      ? live.summary.running
      : (live.activity?.profiles.filter((profile) => profile.running).length ?? 0);
  // No state is no knowledge, which is not the same as "nothing is running".
  const known = live.state != null || live.activity != null;
  const attention = !live.open && (handoffs.length > 0 || approvals.length > 0);
  const driving = driven.length > 0;
  let label = localize('com_ui_browser_live_button_aria_unknown');
  if (attention) {
    label = localize('com_ui_browser_live_button_aria_attention');
  } else if (driving) {
    label = localize('com_ui_browser_live_button_aria_driving');
  } else if (known) {
    label =
      live.state != null && running > 0
        ? localize(
            tabs === 1
              ? 'com_ui_browser_live_button_aria_one'
              : 'com_ui_browser_live_button_aria_other',
            { count: tabs },
          )
        : localize('com_ui_browser_live_button_aria_idle');
  }
  let text = localize('com_ui_browser_live_button');
  if (attention) {
    text = localize('com_ui_browser_live_button_attention');
  } else if (driving) {
    text = localize('com_ui_browser_live_button_driving');
  } else if (live.state != null && running > 0) {
    text = localize('com_ui_browser_live_button_count', { 0: tabs });
  }
  return (
    <TooltipAnchor
      description={localize(
        live.open ? 'com_ui_browser_live_toggle_hide' : 'com_ui_browser_live_toggle_show',
      )}
      render={
        <button
          type="button"
          id={BROWSER_BUTTON_ID}
          onClick={(event) => {
            live.toggle();
            // A pointer click leaves no tooltip and no ring behind; a key press (detail 0) keeps the focus it is using.
            if (event.detail > 0) {
              event.currentTarget.blur();
            }
          }}
          aria-expanded={live.open}
          aria-controls={live.open ? BROWSER_PANEL_ID : undefined}
          aria-haspopup={mode === 'drawer' || mode === 'sheet' ? 'dialog' : undefined}
          aria-label={label}
          data-testid="browser-live-button"
          className={cn(
            'border-border-light bg-presentation text-text-primary flex size-9 shrink-0 items-center justify-center gap-1.5 rounded-xl border text-sm font-medium md:w-auto md:px-2.5',
            'hover:bg-surface-tertiary focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none motion-safe:transition-colors',
            live.open && 'bg-surface-tertiary',
            className,
          )}
        >
          <Globe className="icon-md shrink-0" aria-hidden="true" />
          {known && (
            <span
              aria-hidden="true"
              data-testid="browser-live-dot"
              data-live={running > 0 ? 'true' : 'false'}
              data-attention={attention ? 'true' : 'false'}
              data-driving={driving ? 'true' : 'false'}
              className={cn(
                'motion-safe:duration-motion-fast size-2 shrink-0 rounded-full motion-safe:transition-colors',
                running > 0 || driving ? 'bg-status-success' : 'bg-border-heavy',
                attention && 'bg-status-warning',
              )}
            />
          )}
          <span aria-hidden="true" className="hidden md:inline">
            {text}
          </span>
        </button>
      }
    />
  );
}

/** Draws nothing (and reads no translation) where there is no live browser. */
export default function BrowserPanelToggle({ className }: { className?: string }) {
  const live = useContext(BrowserLiveContext);
  return live == null ? null : <LiveToggle live={live} className={className} />;
}
