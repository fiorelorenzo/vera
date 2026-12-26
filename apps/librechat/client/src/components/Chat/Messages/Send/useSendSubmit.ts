/**
 * TENANT-ONLY. Posting a message card's answer: the decisions for some or all of the pause's messages to the resume route, the
 * same one every approval takes. What is left out goes on waiting and comes back in a new pause.
 */
import { useCallback } from 'react';
import { useStore } from 'jotai';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import type { ApprovalResumeFields } from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import { useSubmitToolApprovalMutation } from '~/data-provider';
import { decisionFor } from './model';
import { sendMemoryFamily } from './memory';
import { sendRequests } from './pause';
import type { SendItem } from './model';

export interface SendAnswer {
  item: SendItem;
  /** Takes the message out: never sent. Else the answer is what the card shows of it. */
  drop?: boolean;
  /** The person pressed the button that says it may arrive twice: the only way one that may have left goes again. */
  twice?: boolean;
}

export function useSendSubmit(
  conversationId: string,
  readFields: () => ApprovalResumeFields | null,
) {
  const store = useStore();
  const { mutate } = useSubmitToolApprovalMutation();

  /**
   * Returns false when nothing was posted: no pause, no conversation to resume, or the same pause already answered. `typed` is
   * what the person wrote while the card waited: the head alone judges whether it is a go-ahead.
   */
  return useCallback(
    (
      pendingAction: Agents.PendingAction | null,
      answers: SendAnswer[],
      { typed, onError }: { typed?: string; onError?: () => void } = {},
    ): boolean => {
      const fields = readFields();
      if (fields == null || pendingAction == null || answers.length === 0) {
        return false;
      }
      const { actionId } = pendingAction;
      const memoryAtom = sendMemoryFamily(conversationId);
      const before = store.get(memoryAtom);
      if (answers.some(({ item }) => before.posted[item.id] === actionId)) {
        return false;
      }
      const posted = { ...before.posted };
      for (const { item } of answers) {
        posted[item.id] = actionId;
      }
      store.set(memoryAtom, { ...before, posted });
      mutate(
        {
          ...fields,
          actionId,
          decisions: answers.map(({ item, drop, twice }) => {
            if (drop === true) {
              return { tool_call_id: item.id, decision: 'reject' };
            }
            const decision = decisionFor(item);
            return twice === true && decision.decision !== 'reject'
              ? { ...decision, twice: true }
              : decision;
          }),
          ...(answers.length < sendRequests(pendingAction).length && { partial: true }),
          ...(typed != null && { typed }),
        },
        {
          onSuccess: () => {
            const pendingAtom = pendingApprovalActionFamily(conversationId);
            if (store.get(pendingAtom)?.actionId === actionId) {
              store.set(pendingAtom, null);
            }
          },
          onError: (error: unknown) => {
            const current = store.get(memoryAtom);
            /* Already answered or expired, maybe elsewhere: nothing here can say it did not leave. */
            if ((error as { response?: { status?: number } }).response?.status === 409) {
              const closed = { ...current.closed };
              for (const request of sendRequests(pendingAction)) {
                closed[request.tool_call_id] = true;
              }
              store.set(memoryAtom, { ...current, closed });
              const pendingAtom = pendingApprovalActionFamily(conversationId);
              if (store.get(pendingAtom)?.actionId === actionId) {
                store.set(pendingAtom, null);
              }
              return;
            }
            const rest = { ...current.posted };
            for (const { item } of answers) {
              delete rest[item.id];
            }
            store.set(memoryAtom, { ...current, posted: rest });
            onError?.();
          },
        },
      );
      return true;
    },
    [conversationId, mutate, readFields, store],
  );
}
