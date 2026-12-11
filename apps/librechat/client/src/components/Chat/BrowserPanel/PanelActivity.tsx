/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The one line under the profile chips that says the assistant waits for the person on this profile (an approval or a
 * handoff, LOR-989). Driving is drawn by the picture's moving edge, not here, and the head closes the panel it opened
 * the moment the work is over, so there is nothing to count down. It draws nothing when there is nothing to say.
 */
import { MarkGlyph } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import { useActivity } from '~/hooks/Activity';

export default function PanelActivity({
  conversationId,
  profile,
}: {
  conversationId: string;
  profile: string;
}) {
  const localize = useLocalize();
  const { approvals, handoffs } = useActivity(conversationId);
  if (!approvals.includes(profile) && !handoffs.includes(profile)) {
    return null;
  }
  return (
    <div
      data-testid="browser-live-activity"
      data-state="waiting"
      className="border-border-light motion-safe:duration-motion-enter motion-safe:animate-in motion-safe:fade-in flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1.5 text-xs"
    >
      <span
        data-testid="browser-live-state"
        role="status"
        className="border-status-warning-border bg-status-warning-subtle text-status-warning flex items-center gap-1.5 rounded-full border px-2 py-px text-[11px] leading-snug"
      >
        <MarkGlyph className="size-3" still />
        {localize('com_ui_browser_live_state_waiting')}
      </span>
    </div>
  );
}
