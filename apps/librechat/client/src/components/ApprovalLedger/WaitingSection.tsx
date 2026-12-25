/**
 * TENANT-ONLY. The top of the Approvals page: everything that waits for the person, each opening where it is answered. A question
 * is answered here; a paused chat and an artifact open where theirs is.
 */
import { MessagesSquare, Shapes } from 'lucide-react';
import { useEffect, useId } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { InitiativeRow } from '../Chat/Initiative/types';
import { rowOfPassword, useGateRows } from '../Chat/Asks/questionRows';
import { useBrowserPanelEnabled } from '~/hooks/useBrowserLive';
import { useWaiting, useWaitingChats } from './useWaiting';
import useTenantSections from '~/hooks/Nav/useTenantSections';
import { useGetStartupConfig } from '~/data-provider';
import RowList from '../Chat/Initiative/RowList';
import { useLocalize } from '~/hooks';
import { LEDGER_QUERY_KEY } from './useApprovalLedger';
import { toolTitle } from './summary';

export default function WaitingSection() {
  const localize = useLocalize();
  const headingId = useId();
  const { sees } = useTenantSections();
  const { data: startupConfig } = useGetStartupConfig();
  const artifactsEnabled = startupConfig?.artifactsEnabled === true && sees('artifacts');
  const { asks, answerGate, chatIds, artifacts, count } = useWaiting(artifactsEnabled);
  const { data: waiting } = useWaitingChats(chatIds);
  const questions = useGateRows(asks, answerGate);
  const browserPanel = useBrowserPanelEnabled();
  const passwords = asks.flatMap((ask) =>
    ask.kind === 'password' && ask.status === 'pending'
      ? [rowOfPassword(ask, localize, browserPanel)]
      : [],
  );
  const queryClient = useQueryClient();
  /** What stops waiting has joined the record below. */
  useEffect(() => {
    void queryClient.invalidateQueries(LEDGER_QUERY_KEY);
  }, [count, queryClient]);

  const chats: InitiativeRow[] = chatIds.map((conversationId) => {
    const chat = waiting?.chats.find((each) => each.conversationId === conversationId);
    let note: string | undefined;
    if (chat != null) {
      note =
        chat.tools.length === 0
          ? localize('com_ui_waiting_chat_question')
          : localize('com_ui_waiting_chat_approval', {
              0: chat.tools.map(toolTitle).join(', '),
            });
    }
    return {
      id: `chat:${conversationId}`,
      kind: 'question',
      icon: MessagesSquare,
      voice: localize('com_ui_waiting_chat'),
      title: chat?.title ?? localize('com_ui_waiting_chat_untitled'),
      note,
      state: 'waiting',
      facts: [],
      links: [],
      actions: [],
      opens: { to: `/c/${conversationId}` },
    };
  });
  const pages: InitiativeRow[] = artifacts.map((artifact) => ({
    id: `artifact:${artifact.slug}`,
    kind: 'question',
    icon: Shapes,
    voice: localize('com_ui_waiting_artifact'),
    title: artifact.title,
    note: localize('com_ui_waiting_artifact_left', { count: artifact.total - artifact.answered }),
    state: 'waiting',
    facts: [],
    links: [],
    actions: [],
    opens: { to: `/artifacts/${artifact.slug}` },
  }));

  return (
    <section aria-labelledby={headingId} className="mb-8" data-testid="waiting">
      <h2 id={headingId} className="text-base font-semibold">
        {localize('com_ui_waiting_title')}
      </h2>
      <p className="text-text-secondary mt-1 text-sm" role="status">
        {count === 0
          ? localize('com_ui_waiting_none')
          : localize('com_ui_waiting_count', { count })}
      </p>
      <RowList
        rows={[...questions, ...passwords, ...chats, ...pages]}
        label={localize('com_ui_waiting_title')}
        className="mt-3"
      />
    </section>
  );
}
