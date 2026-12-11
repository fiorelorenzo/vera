import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  TConversation,
  TConversationModelOverrideRequest,
  TConversationModelOverrideResponse,
} from 'librechat-data-provider';
import type { UseMutationResult } from '@tanstack/react-query';

/**
 * Sets or clears the model a saved conversation runs on (LOR-703). The detail cache is written with the answer so the
 * composer's chip, which reads it, refreshes; the caller updates the live conversation state.
 */
export const useSetConversationModelOverrideMutation = (): UseMutationResult<
  TConversationModelOverrideResponse,
  unknown,
  TConversationModelOverrideRequest,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation(
    (payload: TConversationModelOverrideRequest) =>
      dataService.setConversationModelOverride(payload),
    {
      mutationKey: [MutationKeys.setConversationModelOverride],
      onSuccess: ({ conversationId, modelOverride }) => {
        queryClient.setQueryData<TConversation | undefined>(
          [QueryKeys.conversation, conversationId],
          (cached) => (cached ? { ...cached, modelOverride } : cached),
        );
      },
    },
  );
};
