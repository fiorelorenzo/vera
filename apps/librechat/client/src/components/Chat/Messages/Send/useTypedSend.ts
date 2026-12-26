/**
 * TENANT-ONLY. What is written in the composer while a message card waits goes to the pause with what the card shows: the head
 * alone judges whether it is a go-ahead ("manda"), which sends, or a message to the voice, which it then reads.
 */
import { useCallback } from 'react';
import { useStore } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import { useChatApprovalHost } from '~/components/Chat/Messages/Content/ApprovalContext';
import { sendMemoryFamily } from './memory';
import { useSendSubmit } from './useSendSubmit';
import { itemsOf } from './MessageSends';
import { sendRequests } from './pause';

/** Returns a function that takes the composer's words when a message card waits; false when they are an ordinary message. */
export function useTypedSend(
  conversationId: string | null | undefined,
): (text: string, onError: () => void) => boolean {
  const key = conversationId ?? Constants.NEW_CONVO;
  const store = useStore();
  const post = useSendSubmit(key, useChatApprovalHost().readFields);
  return useCallback(
    (text, onError) => {
      const pendingAction = store.get(pendingApprovalActionFamily(key));
      const requests = sendRequests(pendingAction);
      if (requests.length === 0 || text.trim() === '') {
        return false;
      }
      const calls = requests.map((request) => ({
        id: request.tool_call_id,
        name: request.name,
        args: {},
        message: request.message,
      }));
      /* What is written never sends one that may have left: it is left out, and goes on waiting. */
      const items = itemsOf(calls, pendingAction, store.get(sendMemoryFamily(key)), true).filter(
        (item) => item.message.unknown == null || item.draft?.removed === true,
      );
      return post(
        pendingAction,
        items.map((item) => ({ item })),
        { typed: text, onError },
      );
    },
    [key, post, store],
  );
}
