/**
 * TENANT-ONLY. The message card of a thread: the calls of one run of messages joined with the pause that asks about them, the
 * person's changes and the results as they land. `LooseSends` draws the ones no part holds yet (a delegated voice's, live).
 */
import { memo, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import type { ApprovalResumeFields } from '@librechat/chat/react';
import { useChatApprovalHost } from '~/components/Chat/Messages/Content/ApprovalContext';
import { parseArgs, sendCallsIn, statusOf } from './model';
import type { SendCall, SendItem } from './model';
import { sendRequests } from './pause';
import type { SendRequest } from './pause';
import { sendMemoryFamily } from './memory';
import type { SendMemory } from './memory';
import { useSendSubmit } from './useSendSubmit';
import { ChatContext } from '~/Providers/ChatContext';
import { Reveal } from '~/components/Chat/Reveal';
import SendCard from './SendCard';

/** The call a paused request stands for. */
export const callOf = (request: SendRequest): SendCall => ({
  id: request.tool_call_id,
  name: request.name,
  args: parseArgs(request.arguments),
  message: request.message,
  files: request.files,
});

/** One card's items: what each call shows now and whether it can still be answered. */
export function itemsOf(
  calls: SendCall[],
  pendingAction: Agents.PendingAction | null,
  memory: SendMemory,
  live: boolean,
): SendItem[] {
  const requests = new Map(
    sendRequests(pendingAction).map((request) => [request.tool_call_id, request]),
  );
  return calls.map((call) => {
    const request = requests.get(call.id);
    const asked = memory.asked[call.id];
    let merged = call;
    if (request != null) {
      merged = { ...call, ...callOf(request) };
    } else if (asked != null) {
      merged = { ...call, files: asked.files };
    }
    const status = statusOf({
      output: merged.output,
      pendingActionId: request == null ? undefined : pendingAction?.actionId,
      posted: memory.posted[call.id],
      asked: request != null || asked != null,
      live,
    });
    return {
      ...merged,
      status,
      answerable: status === 'waiting' && request != null,
      draft: memory.drafts[call.id],
    };
  });
}

function useConversationKey(): string {
  return useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
}

export interface MessageSendsProps {
  calls: SendCall[];
  messageId: string;
  /** The reply is still being written or waits on the person. */
  live: boolean;
}

/** One card over these calls, answered in this chat. */
function MessageSends({ calls, messageId, live }: MessageSendsProps) {
  const conversationId = useConversationKey();
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const [memory, setMemory] = useAtom(sendMemoryFamily(conversationId));
  const host = useChatApprovalHost();
  const items = itemsOf(calls, pendingAction, memory, live);
  return (
    <Reveal ids={[`send:${calls[0].id}`]}>
      <AnsweredCard
        items={items}
        conversationId={conversationId}
        pendingAction={pendingAction}
        setMemory={setMemory}
        readFields={host.readFields}
        messageId={messageId}
      />
    </Reveal>
  );
}

/** The card wired to the pause: what is written stays in the conversation's memory, what is pressed goes to the resume route. */
export function AnsweredCard({
  items,
  conversationId,
  pendingAction,
  setMemory,
  readFields,
  messageId,
}: {
  items: SendItem[];
  conversationId: string;
  pendingAction: Agents.PendingAction | null;
  setMemory: (update: (memory: SendMemory) => SendMemory) => void;
  readFields: () => ApprovalResumeFields | null;
  messageId?: string;
}) {
  const post = useSendSubmit(conversationId, readFields);
  const [problem, setProblem] = useProblem(pendingAction?.actionId);

  /** A call asked about is remembered: once its pause is answered it is still this card's, on a part or not. */
  useLayoutEffect(() => {
    const requests = sendRequests(pendingAction);
    if (requests.length === 0) {
      return;
    }
    setMemory((memory) => {
      if (requests.every((request) => memory.asked[request.tool_call_id] != null)) {
        return memory;
      }
      const asked = { ...memory.asked };
      for (const request of requests) {
        asked[request.tool_call_id] = {
          ...callOf(request),
          messageId: pendingAction?.responseMessageId ?? messageId,
        };
      }
      return { ...memory, asked };
    });
  }, [pendingAction, setMemory, messageId]);

  const change = useCallback(
    (item: SendItem, draft: { arg?: string; value?: string; removed?: boolean }) =>
      setMemory((memory) => {
        const held = memory.drafts[item.id] ?? { edits: {} };
        const edits =
          draft.arg == null ? held.edits : { ...held.edits, [draft.arg]: draft.value ?? '' };
        return {
          ...memory,
          drafts: {
            ...memory.drafts,
            [item.id]: { edits, removed: draft.removed ?? held.removed },
          },
        };
      }),
    [setMemory],
  );

  const answer = (answers: Array<{ item: SendItem; drop?: boolean }>) => {
    setProblem(false);
    post(pendingAction, answers, { onError: () => setProblem(true) });
  };

  return (
    <SendCard
      items={items}
      problem={problem}
      onEdit={(item, arg, value) => change(item, { arg, value })}
      onRemove={(item) => change(item, { removed: true })}
      onSend={(chosen) => {
        /* What was taken out leaves the pause with the first thing sent. */
        const removed = items.filter(
          (item) => item.answerable && item.draft?.removed === true && !chosen.includes(item),
        );
        answer(chosen.concat(removed).map((item) => ({ item })));
      }}
      onDiscard={(chosen) => answer(chosen.map((item) => ({ item, drop: true })))}
    />
  );
}

/** Whether the last post failed, for the pause it was about: a new pause starts clean. */
function useProblem(actionId: string | undefined): [boolean, (failed: boolean) => void] {
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const set = useCallback(
    (failed: boolean) => setFailedFor(failed ? (actionId ?? '') : null),
    [actionId],
  );
  return [failedFor != null && failedFor === actionId, set];
}

/**
 * The card for the messages a reply holds on no part: a delegated voice's calls are nested in its run, which is not on the
 * message while it is live, so the pause (and what it asked) is all there is.
 */
export const LooseSends = memo(function LooseSends({
  content,
  messageId,
  isLatest,
  live,
}: {
  content: ReadonlyArray<TMessageContentParts | undefined>;
  messageId: string;
  isLatest: boolean;
  live: boolean;
}) {
  const conversationId = useConversationKey();
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const [memory] = useAtom(sendMemoryFamily(conversationId));
  const calls = useMemo(() => {
    const here = (id: string | undefined) => (id == null ? isLatest : id === messageId);
    const requests = sendRequests(pendingAction);
    const paused = requests.length > 0 && here(pendingAction?.responseMessageId);
    const found = new Map<string, SendCall>();
    for (const asked of Object.values(memory.asked)) {
      if (here(asked.messageId)) {
        found.set(asked.id, asked);
      }
    }
    for (const request of paused ? requests : []) {
      found.set(request.tool_call_id, callOf(request));
    }
    if (found.size === 0) {
      return [];
    }
    for (const call of content.flatMap(sendCallsIn)) {
      found.delete(call.id);
    }
    return [...found.values()];
  }, [content, messageId, isLatest, pendingAction, memory.asked]);
  return calls.length === 0 ? null : (
    <MessageSends calls={calls} messageId={messageId} live={live} />
  );
});

export default memo(MessageSends);
