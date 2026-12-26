/**
 * TENANT-ONLY. The top of the Approvals page: everything that waits for the person, each opening where it is answered. A question
 * is answered here; a paused chat and an artifact open where theirs is.
 */
import { MessagesSquare, Shapes } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { InitiativeRow } from '../Chat/Initiative/types';
import { isProposal, planOf, rowOfPassword, useQuestionRows } from '../Chat/Asks/questionRows';
import { useBrowserPanelEnabled } from '~/hooks/useBrowserLive';
import { useWaiting, useWaitingChats } from './useWaiting';
import useTenantSections from '~/hooks/Nav/useTenantSections';
import { useGetStartupConfig } from '~/data-provider';
import RowList from '../Chat/Initiative/RowList';
import PlanApproval from '../Plans/PlanApproval';
import { useLocalize } from '~/hooks';
import { LEDGER_QUERY_KEY } from './useApprovalLedger';
import { toolTitle } from './summary';

export default function WaitingSection() {
  const localize = useLocalize();
  const headingId = useId();
  const { sees } = useTenantSections();
  const { data: startupConfig } = useGetStartupConfig();
  const artifactsEnabled = startupConfig?.artifactsEnabled === true && sees('artifacts');
  const { asks, answerGate, chatIds, artifacts, count, known, failed } =
    useWaiting(artifactsEnabled);
  const { data: waiting, isError: titlesFailed } = useWaitingChats(chatIds);
  /* A plan's proposal is drawn as its tree, where it is approved. */
  const questions = useQuestionRows(
    asks.filter((ask) => !isProposal(ask)),
    answerGate,
  );
  const proposals = asks.flatMap((ask) =>
    ask.status === 'pending' && isProposal(ask) ? [planOf(ask)!.id] : [],
  );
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

  /** The list is first drawn whole, so no row arrives under the person while the sources are read; from then on it stays. */
  const drawn = useRef(false);
  drawn.current ||=
    startupConfig != null &&
    known &&
    (chatIds.length === 0 || waiting !== undefined || titlesFailed);
  let said = localize('com_ui_waiting_checking');
  if (drawn.current) {
    said = count === 0 ? '' : localize('com_ui_waiting_count', { count });
    if (count === 0 && !failed) {
      said = localize('com_ui_waiting_none');
    }
  }

  return (
    <section aria-labelledby={headingId} className="mb-8" data-testid="waiting">
      <h2 id={headingId} className="text-base font-semibold">
        {localize('com_ui_waiting_title')}
      </h2>
      <p className="text-text-secondary mt-1 text-sm" role="status">
        {said}
      </p>
      {drawn.current && failed && (
        <p className="text-status-error mt-1 text-sm" role="alert">
          {localize('com_ui_waiting_failed')}
        </p>
      )}
      {proposals.map((planId) => (
        <div key={planId} className="mt-3">
          <PlanApproval planId={planId} />
        </div>
      ))}
      <RowList
        rows={drawn.current ? [...questions, ...passwords, ...chats, ...pages] : []}
        label={localize('com_ui_waiting_title')}
        className="mt-3"
      />
    </section>
  );
}
