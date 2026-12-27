/**
 * TENANT-ONLY. The top of the Approvals page: everything that waits for the person, each opening where it is answered. A question
 * is answered here; a paused chat and an artifact open where theirs is.
 */
import { MessagesSquare, Shapes } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import type { InitiativeRow } from '../Chat/Initiative/types';
import { isProposal, planOf, rowOfPassword, useQuestionRows } from '../Chat/Asks/questionRows';
import { useWaiting, useWaitingChats } from './useWaiting';
import useTenantSections from '~/hooks/Nav/useTenantSections';
import { fetchStreamStatus, streamStatusQueryKey } from '~/data-provider/SSE/queries';
import { sendRequests } from '../Chat/Messages/Send/pause';
import { useGetStartupConfig } from '~/data-provider';
import WaitingSends from './WaitingSends';
import RowList from '../Chat/Initiative/RowList';
import PlanApproval from '../Plans/PlanApproval';
import { useLocalize } from '~/hooks';
import { LEDGER_QUERY_KEY } from './useApprovalLedger';
import { messageWords, toolTitle } from './summary';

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
  const passwords = asks.flatMap((ask) =>
    ask.kind === 'password' && ask.status === 'pending' ? [rowOfPassword(ask, localize)] : [],
  );
  const queryClient = useQueryClient();
  /** What stops waiting has joined the record below. */
  useEffect(() => {
    void queryClient.invalidateQueries(LEDGER_QUERY_KEY);
  }, [count, queryClient]);

  /** A chat paused on messages is answered here, on their card; it stays once answered, to show them leaving. */
  const [answered, setAnswered] = useState<readonly string[]>([]);
  const watched = [...new Set([...chatIds, ...answered])];
  const statuses = useQueries({
    queries: watched.map((conversationId) => ({
      queryKey: streamStatusQueryKey(conversationId),
      queryFn: () => fetchStreamStatus(conversationId),
      retry: false,
      refetchInterval: answered.includes(conversationId) ? 1500 : (false as const),
    })),
  });
  const sending = new Set(answered);
  watched.forEach((conversationId, index) => {
    if (sendRequests(statuses[index].data?.pendingAction).length > 0) {
      sending.add(conversationId);
    }
  });
  const fresh = [...sending].filter((conversationId) => !answered.includes(conversationId));
  useEffect(() => {
    if (fresh.length > 0) {
      setAnswered((held) => [...new Set([...held, ...fresh])]);
    }
  }, [fresh]);
  const titleOf = (conversationId: string) =>
    waiting?.chats.find((each) => each.conversationId === conversationId)?.title ??
    localize('com_ui_waiting_chat_untitled');

  const chats: InitiativeRow[] = chatIds
    .filter((id) => !sending.has(id))
    .map((conversationId) => {
      const chat = waiting?.chats.find((each) => each.conversationId === conversationId);
      let note: string | undefined;
      if (chat != null) {
        if (chat.tools.length === 0) {
          note = localize('com_ui_waiting_chat_question');
        } else if (chat.message != null) {
          note = localize('com_ui_waiting_chat_approval', {
            0: messageWords(chat.message, localize),
          });
        } else {
          note =
            chat.asks != null && chat.asks.length > 0
              ? chat.asks.join(' ')
              : localize('com_ui_waiting_chat_approval', {
                  0: chat.tools.map(toolTitle).join(', '),
                });
        }
      }
      return {
        id: `chat:${conversationId}`,
        kind: 'question',
        icon: MessagesSquare,
        voice:
          chat?.app != null
            ? localize('com_ui_waiting_from_app', { 0: chat.app })
            : localize('com_ui_waiting_chat'),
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
    (chatIds.length === 0 || waiting !== undefined || titlesFailed) &&
    statuses.every((status) => !status.isInitialLoading);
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
      {drawn.current &&
        [...sending].map((conversationId) => (
          <WaitingSends
            key={conversationId}
            conversationId={conversationId}
            title={titleOf(conversationId)}
            app={waiting?.chats.find((each) => each.conversationId === conversationId)?.app}
            status={statuses[watched.indexOf(conversationId)]?.data}
          />
        ))}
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
