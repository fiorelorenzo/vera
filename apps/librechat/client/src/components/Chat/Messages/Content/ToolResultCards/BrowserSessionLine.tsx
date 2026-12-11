/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What a chat message keeps of one Chrome profile when the live browser panel exists: one line ("Browser · Personal, 4
 * steps · show"), where the per-profile card used to be. "Show" opens the panel (or the phone sheet) on that profile and,
 * when the profile's last site is open in one of its tabs, on that tab. A confirmation the profile is waiting on stays in
 * the chat as the same band the card draws, answered by the same handlers: the panel draws it too, and one answer
 * resolves both.
 */
import { memo, useContext } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Constants, normalizeServerName } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { useMCPServerTitles } from '~/hooks/MCP';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import { BrowserLiveContext } from '~/components/Chat/BrowserPanel/BrowserLiveContext';
import { profileLabel, shortProfileName } from '~/components/Chat/BrowserPanel/liveModel';
import { ChatContext } from '~/Providers/ChatContext';
import { cn } from '~/utils';
import { QuestionBand, useBrowserBandOwnership } from './BrowserSessionCard';
import { isAllBrowserAction } from './browserSessions';
import type { BrowserSession } from './browserSessions';

/** The profile's name while the stream is closed: the mount's title cut the way the stream's label is, else the mount name. */
const titleName = (title: string | undefined, server: string) =>
  title == null ? server : shortProfileName(title);

export const BrowserSessionLine = memo(function BrowserSessionLine({
  session,
}: {
  session: BrowserSession;
}) {
  const live = useContext(BrowserLiveContext);
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const titles = useMCPServerTitles();
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const payload = pendingAction?.payload.type === 'tool_approval' ? pendingAction.payload : null;
  const answerable = payload != null && isAllBrowserAction(payload);
  useBrowserBandOwnership(session.asks, answerable, conversationId);

  if (live == null) {
    return null;
  }
  const profile = live.state?.profiles.find((candidate) => candidate.name === session.server);
  const label =
    profile != null
      ? profileLabel(profile, i18n.language)
      : titleName(titles.get(normalizeServerName(session.server)), session.server);
  /** The site the profile was last on: the tab to show is the one that has it open. */
  const host = [...session.steps].reverse().find((step) => step.host != null)?.host;
  const steps = session.steps.length;
  const running = profile?.running === true;

  return (
    <>
      <div
        data-testid="browser-line"
        data-server={session.server}
        className="not-prose border-border-light bg-surface-primary text-text-primary my-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border px-3 py-1.5 text-sm"
      >
        <span
          aria-hidden="true"
          className={cn(
            'size-2 shrink-0 rounded-full',
            running ? 'bg-status-success' : 'bg-border-heavy',
          )}
        />
        <span className="min-w-0 [overflow-wrap:anywhere]" data-testid="browser-line-text">
          {localize(
            steps === 1 ? 'com_ui_browser_live_line_one' : 'com_ui_browser_live_line_other',
            { 0: label, count: steps },
          )}
        </span>
        <button
          type="button"
          onClick={() =>
            live.reveal({ profile: session.server, ...(host == null ? {} : { host }) })
          }
          aria-label={localize('com_ui_browser_live_show_aria', { 0: label })}
          data-testid="browser-line-show"
          className="text-text-secondary hover:text-text-primary focus-visible:ring-ring-primary -my-1 rounded px-1.5 py-1.5 text-sm underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
        >
          {localize('com_ui_browser_live_show')}
        </button>
      </div>
      {payload != null &&
        session.asks.map((ask) => (
          <div key={ask.id} className="[&>div]:mx-0">
            <QuestionBand
              ask={ask}
              actionId={pendingAction?.actionId ?? ''}
              answerable={answerable}
              conversationId={conversationId}
            />
          </div>
        ))}
    </>
  );
});
