/**
 * TENANT-ONLY. A tool call that runs for minutes says how far it is (MCP `notifications/progress`), and the chat shows it under the
 * call's row. Asked only of the code reader, whose `repo_research` sends who reads what: its message is a small JSON document the
 * client words in the reader's language.
 */
import { CODE_READER_SERVER, StepEvents } from 'librechat-data-provider';
import type { ToolProgressEvent } from 'librechat-data-provider';

/** A message longer than this is not one the code reader writes, and is dropped. */
export const TOOL_PROGRESS_CHARS = 4000;

/**
 * The `onprogress` of one call, or `undefined` for a server that is not asked: without it the call carries no progress token.
 * `emit` sends the event to the run's stream and must not throw.
 */
export function createToolProgress({
  serverName,
  toolCallId,
  runId,
  emit,
}: {
  serverName: string;
  toolCallId?: string;
  runId?: string;
  emit: (payload: { event: StepEvents.ON_TOOL_PROGRESS; data: ToolProgressEvent }) => void;
}): ((progress: { message?: string }) => void) | undefined {
  if (serverName !== CODE_READER_SERVER || !toolCallId) {
    return undefined;
  }
  return ({ message }) => {
    if (typeof message !== 'string' || message === '' || message.length > TOOL_PROGRESS_CHARS) {
      return;
    }
    emit({
      event: StepEvents.ON_TOOL_PROGRESS,
      data: { tool_call_id: toolCallId, message, runId },
    });
  };
}
