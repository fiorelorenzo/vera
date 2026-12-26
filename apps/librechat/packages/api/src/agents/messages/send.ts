/**
 * TENANT-ONLY. The messages of one batch leave one after the other, in the order the model wrote them, each after the one
 * before arrived. One that fails stops the rest, a stopped turn sends nothing more, and each result says which left
 * (docs/develop/head/approvals.md, "Messages leave first"). What else the batch holds runs beside them.
 */
import { logger } from '@librechat/data-schemas';
import {
  MESSAGE_FAILED_MARK,
  MESSAGE_NOT_SENT_MARK,
  MESSAGE_UNKNOWN_MARK,
} from 'librechat-data-provider';
import type {
  EventHandler,
  ToolCallRequest,
  ToolExecuteBatchRequest,
  ToolExecuteResult,
} from '@librechat/agents';
import type { TurnMessages } from './order';

/** An error that does not prove nothing left: the answer was lost, not refused. */
const UNPROVEN =
  /-3200[01]\b|tim(?:ed ?)?out|connection closed|ECONNRESET|ECONNABORTED|EPIPE|socket hang up|fetch failed|other side closed|PARTIALLY_SENT/i;

/** What the answer's record says of a batch the server stops in: the one on its way, and the ones behind it. */
export function interruptedOutputs(
  leaving: string,
  queued: ReadonlyArray<{ id: string }>,
): Map<string, string> {
  return new Map([
    [
      leaving,
      `${MESSAGE_UNKNOWN_MARK} The server stopped while this was being sent: check the chat before sending it again.`,
    ],
    ...queued.map(
      (call) =>
        [
          call.id,
          `${MESSAGE_NOT_SENT_MARK} Not sent: the server stopped before this one was tried.`,
        ] as const,
    ),
  ]);
}

export function sendInOrder(
  handler: EventHandler,
  turn: TurnMessages,
  {
    signal,
    onSettled,
    onLeaving,
  }: {
    /** The turn's Stop. */
    signal?: AbortSignal;
    /** Told before each message leaves, with the ones that wait for it: what a restart in the middle leaves behind. */
    onLeaving?: (call: ToolCallRequest, queued: ToolCallRequest[]) => Promise<void>;
    /** Told of each message as it leaves or does not, ahead of the batch's end. */
    onSettled?: (call: ToolCallRequest, result: ToolExecuteResult) => Promise<void>;
  } = {},
): EventHandler {
  return {
    handle: async (event, data, metadata, graph) => {
      const batch = data as ToolExecuteBatchRequest;
      const messages = batch.toolCalls.filter((call) => turn.describe(call.name) != null);
      if (messages.length === 0) {
        return handler.handle(event, data, metadata, graph);
      }
      const run = (toolCalls: ToolCallRequest[]) =>
        new Promise<ToolExecuteResult[]>((resolve, reject) => {
          const part = { ...batch, toolCalls, resolve, reject };
          Promise.resolve(handler.handle(event, part as typeof data, metadata, graph)).catch(
            reject,
          );
        });

      const send = async () => {
        const results: ToolExecuteResult[] = [];
        let sent = 0;
        let failed = false;
        const stoppedNow = () => batch.signal?.aborted === true || signal?.aborted === true;
        for (const [index, call] of messages.entries()) {
          const stopped = stoppedNow();
          let result: ToolExecuteResult;
          if (failed || stopped) {
            const why = failed ? 'the one before it failed' : 'the turn was stopped';
            result = {
              toolCallId: call.id,
              status: 'error',
              content: '',
              errorMessage: `${MESSAGE_NOT_SENT_MARK} Not sent: ${why}. ${sent} of the ${messages.length} left.`,
            };
          } else {
            try {
              await onLeaving?.(call, messages.slice(index + 1));
            } catch (error) {
              logger.warn('[messages] What is about to leave could not be written down', error);
            }
            try {
              [result] = await run([call]);
            } catch (error) {
              result = {
                toolCallId: call.id,
                status: 'error',
                content: '',
                errorMessage: (error as Error)?.message ?? String(error),
              };
            }
            if (result.status === 'error') {
              failed = true;
              const said = String(result.errorMessage ?? '');
              /** A stop while it was on its way leaves it on its way. */
              const unproven =
                said.includes(MESSAGE_UNKNOWN_MARK) || UNPROVEN.test(said) || stoppedNow();
              const counted = `(${sent} of the ${messages.length} left before it; the ${messages.length - index - 1} after it were not sent.)`;
              result = {
                ...result,
                errorMessage: unproven
                  ? `${MESSAGE_UNKNOWN_MARK} ${said.replaceAll(MESSAGE_UNKNOWN_MARK, '').trim()} It may have left: check the chat before anything else, and do not send it again. ${counted}`
                  : `${MESSAGE_FAILED_MARK} ${said} ${counted}`,
              };
            } else {
              sent++;
            }
          }
          results.push(result);
          await onSettled?.(call, result);
        }
        return results;
      };

      const others = batch.toolCalls.filter((call) => !messages.includes(call));
      try {
        const [sent, rest] = await Promise.all([send(), others.length ? run(others) : []]);
        const byId = new Map([...sent, ...rest].map((result) => [result.toolCallId, result]));
        batch.resolve(batch.toolCalls.map((call) => byId.get(call.id) as ToolExecuteResult));
      } catch (error) {
        batch.reject(error as Error);
      }
    },
  };
}
