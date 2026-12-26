/**
 * TENANT-ONLY. A turn that ends while its messages wait for the person sent none of them, and the answer's record says so. A card
 * reads a message with no result as one that may have left, so this mark is written only here, where nothing was on its way.
 */
import { MESSAGE_NOT_SENT_MARK } from 'librechat-data-provider';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import type { ApprovalExpiredHandler } from '~/stream/GenerationJobManager';

interface Call {
  id?: string;
  output?: string;
  message?: unknown;
  subagent_content?: TMessageContentParts[];
}

/**
 * The answer with every message that has no result marked as not sent, or the same array when there is none. A call is a
 * message by what its part says of it, or by the pause that holds it: a part rebuilt from a stored stream says nothing.
 */
export function markUnsent<T>(
  content: T[],
  why: string,
  pause?: Agents.HumanInterruptPayload,
): T[] {
  const waiting = new Set(
    pause?.type === 'tool_approval'
      ? pause.action_requests.flatMap((request) =>
          request.message == null ? [] : [request.tool_call_id],
        )
      : [],
  );
  const mark = <P>(parts: P[]): P[] => {
    let changed = false;
    const marked = parts.map((part) => {
      const call = (part as { tool_call?: Call } | null | undefined)?.tool_call;
      if (call == null) {
        return part;
      }
      const nested = call.subagent_content && mark(call.subagent_content);
      const unsent =
        !call.output && (call.message != null || (call.id != null && waiting.has(call.id)));
      if (!unsent && nested === call.subagent_content) {
        return part;
      }
      changed = true;
      return {
        ...part,
        tool_call: {
          ...call,
          ...(nested != null && { subagent_content: nested }),
          ...(unsent && { output: `${MESSAGE_NOT_SENT_MARK} Not sent: ${why}.`, progress: 1 }),
        },
      };
    });
    return changed ? marked : parts;
  };
  return mark(content);
}

interface SavedAnswers {
  getMessages: (
    filter: { user: string; messageId: string },
    select: string,
  ) => Promise<Array<{ content?: unknown }>>;
  updateMessage: (
    userId: string,
    message: { messageId: string; content: unknown[] },
    metadata: { context: string },
  ) => Promise<unknown>;
}

/** The expired-question hook: marks the paused answer's messages, then does what `then` owes the same pause. */
export function unsentOnExpiry(
  { getMessages, updateMessage }: SavedAnswers,
  then?: ApprovalExpiredHandler,
): ApprovalExpiredHandler {
  return async (streamId, job) => {
    const { userId, responseMessageId: messageId } = job;
    if (userId && messageId) {
      const [saved] = await getMessages({ user: userId, messageId }, 'content');
      const content = saved?.content;
      if (Array.isArray(content)) {
        const marked = markUnsent(content, 'the question expired before it was answered');
        if (marked !== content) {
          await updateMessage(
            userId,
            { messageId, content: marked },
            { context: 'agents/messages/unsent.ts - question expired' },
          );
        }
      }
    }
    await then?.(streamId, job);
  };
}
