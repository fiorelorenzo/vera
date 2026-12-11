import { useContext, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import { ChatContext } from '~/Providers/ChatContext';
import { cardForToolCall } from './model';

/**
 * The composed card of one paused call (LOR-994). The pending action leaves the store as soon as the answer is accepted, a moment
 * before the call's own result arrives, so the card is kept once seen: it stays drawn, folded to its outcome, until the part that holds
 * it unmounts, instead of vanishing and leaving the thread without a record of what was chosen. A pause that is still live and
 * carries no card for this call is the other case: the composer failed or ran out of time and the head took the card back, so
 * nothing is retained and today's card is drawn.
 */
export function useComposedCard(toolCallId: string): Agents.ApprovalCard | undefined {
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const retained = useRef<Agents.ApprovalCard | undefined>(undefined);
  const live = cardForToolCall(pendingAction, toolCallId);
  if (live != null) {
    retained.current = live;
  } else if (pendingAction != null) {
    retained.current = undefined;
  }
  return live ?? retained.current;
}
