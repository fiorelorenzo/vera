/**
 * TENANT-ONLY. The message card of a thread: the calls of one run of messages joined with the pause that asks about them, the
 * person's changes and the results as they land. `LooseSends` draws the ones no part holds yet (a delegated voice's, live).
 */
import { memo, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { selectAtom } from 'jotai/utils';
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
import type { SendAnswer } from './useSendSubmit';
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
  const reviews =
    pendingAction?.payload.type === 'tool_approval' ? pendingAction.payload.review_configs : [];
  return calls.map((call) => {
    const request = requests.get(call.id);
    const asked = memory.asked[call.id];
    let merged = call;
    if (request != null) {
      merged = { ...call, ...callOf(request) };
    } else if (asked != null) {
      merged = { ...call, files: asked.files };
    }
    let status = statusOf({
      output: merged.output,
      pendingActionId: request == null ? undefined : pendingAction?.actionId,
      posted: memory.posted[call.id],
      asked: request != null || asked != null,
      live,
    });
    const closed = memory.closed[call.id] === true && request == null;
    if (closed && status !== 'sent' && status !== 'dropped') {
      status = 'unknown';
    }
    return {
      ...merged,
      status,
      answerable: status === 'waiting' && request != null,
      draft: memory.drafts[call.id],
      /* A pause closed elsewhere was answered there: the draft here is not what left. */
      mine: memory.posted[call.id] != null && !memory.closed[call.id],
      closed,
      allowed:
        request == null
          ? undefined
          : reviews.find((review) => review.tool_call_id === call.id)?.allowed_decisions,
    };
  });
}

const SLICES = ['drafts', 'posted', 'asked', 'closed'] as const;

/** Whether two states of the memory say the same of these calls: a card then has nothing to redraw. */
const sameFor = (ids: readonly string[]) => (a: SendMemory, b: SendMemory) =>
  a === b || ids.every((id) => SLICES.every((slice) => a[slice][id] === b[slice][id]));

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
  /* Only what concerns its own calls: typing in one card redraws no other. */
  const ids = calls.map((call) => call.id).join('\n');
  const own = useMemo(
    () =>
      selectAtom(
        sendMemoryFamily(conversationId),
        (memory: SendMemory) => memory,
        sameFor(ids.split('\n')),
      ),
    [conversationId, ids],
  );
  const memory = useAtomValue(own);
  const setMemory = useSetAtom(sendMemoryFamily(conversationId));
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

  /**
   * A call asked about is remembered: once its pause is answered it is still this card's, on a part or not. One that comes back
   * after being answered holds the arguments as answered, so what was written before is no longer laid over them.
   */
  useLayoutEffect(() => {
    const requests = sendRequests(pendingAction);
    if (requests.length === 0) {
      return;
    }
    setMemory((memory) => {
      const actionId = pendingAction?.actionId;
      if (requests.every((each) => memory.asked[each.tool_call_id]?.message === each.message)) {
        return memory;
      }
      const asked = { ...memory.asked };
      const drafts = { ...memory.drafts };
      const posted = { ...memory.posted };
      const closed = { ...memory.closed };
      for (const request of requests) {
        const id = request.tool_call_id;
        delete closed[id];
        asked[id] = {
          ...callOf(request),
          messageId: pendingAction?.responseMessageId ?? messageId,
        };
        if (posted[id] != null && posted[id] !== actionId) {
          delete drafts[id];
          delete posted[id];
        }
      }
      return { asked, drafts, posted, closed };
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

  const answer = (answers: SendAnswer[]) => {
    setProblem(false);
    post(pendingAction, answers, { onError: () => setProblem(true) });
  };

  /* What was taken out leaves the pause with the first thing sent. */
  const sendWith = (chosen: SendAnswer[]) =>
    answer(
      chosen.concat(
        items
          .filter(
            (item) =>
              item.answerable &&
              item.draft?.removed === true &&
              !chosen.some((each) => each.item === item),
          )
          .map((item) => ({ item })),
      ),
    );

  return (
    <SendCard
      items={items}
      problem={problem}
      onEdit={(item, arg, value) => change(item, { arg, value })}
      onRemove={(item) => change(item, { removed: true })}
      onSend={(chosen) => sendWith(chosen.map((item) => ({ item })))}
      onSendAgain={(item) => sendWith([{ item, twice: true }])}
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
  const askedAtom = useMemo(
    () => selectAtom(sendMemoryFamily(conversationId), (memory: SendMemory) => memory.asked),
    [conversationId],
  );
  const asked = useAtomValue(askedAtom);
  const calls = useMemo(() => {
    const here = (id: string | undefined) => (id == null ? isLatest : id === messageId);
    const requests = sendRequests(pendingAction);
    const paused = requests.length > 0 && here(pendingAction?.responseMessageId);
    const found = new Map<string, SendCall>();
    for (const each of Object.values(asked)) {
      if (here(each.messageId)) {
        found.set(each.id, each);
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
  }, [content, messageId, isLatest, pendingAction, asked]);
  return calls.length === 0 ? null : (
    <MessageSends calls={calls} messageId={messageId} live={live} />
  );
});

export default memo(MessageSends);
