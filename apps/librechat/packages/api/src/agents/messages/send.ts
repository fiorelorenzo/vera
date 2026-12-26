/**
 * TENANT-ONLY. The messages of one batch leave one after the other, in the order the model wrote them, each after the one
 * before arrived. One that fails stops the rest, a stopped turn sends nothing more, and each result says which left
 * (docs/develop/head/approvals.md, "Messages leave first"). What else the batch holds runs beside them.
 */
import { MESSAGE_FAILED_MARK, MESSAGE_NOT_SENT_MARK } from 'librechat-data-provider';
import type {
  EventHandler,
  ToolCallRequest,
  ToolExecuteBatchRequest,
  ToolExecuteResult,
} from '@librechat/agents';
import type { TurnMessages } from './order';

export function sendInOrder(
  handler: EventHandler,
  turn: TurnMessages,
  {
    signal,
    onSettled,
  }: {
    /** The turn's Stop. */
    signal?: AbortSignal;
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
        for (const call of messages) {
          const stopped = batch.signal?.aborted === true || signal?.aborted === true;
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
              const left = messages.length - results.length - 1;
              result = {
                ...result,
                errorMessage: `${MESSAGE_FAILED_MARK} ${result.errorMessage} (${sent} of the ${messages.length} left before it; the ${left} after it were not sent.)`,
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
