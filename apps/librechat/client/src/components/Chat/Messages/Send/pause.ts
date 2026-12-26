/**
 * TENANT-ONLY. A pause of messages. The head puts the messages of a step in a pause of their own, so a pause is either all
 * messages, which the message card answers, or none, which the other questions' card does.
 */
import type { Agents, ApprovalMessage } from 'librechat-data-provider';

export type SendRequest = Agents.ToolApprovalRequest & { message: ApprovalMessage };

export function sendRequests(
  pendingAction: Agents.PendingAction | null | undefined,
): SendRequest[] {
  const payload = pendingAction?.payload;
  if (payload?.type !== 'tool_approval' || payload.action_requests.length === 0) {
    return [];
  }
  return payload.action_requests.every((request) => request.message != null)
    ? (payload.action_requests as SendRequest[])
    : [];
}

/** Whether every paused call is a message: those are answered on the message card. */
export const isSendPause = (pendingAction: Agents.PendingAction | null | undefined): boolean =>
  sendRequests(pendingAction).length > 0;
