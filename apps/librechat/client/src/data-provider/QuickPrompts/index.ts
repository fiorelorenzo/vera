/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Quick prompts").
 *
 * The signed-in person's quick prompts (LOR-762): one read the new chat screen makes (an indexed document, never a model call) and
 * the one write, "Clear suggestions". Own cache key, not `QueryKeys`: nothing else invalidates them.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/** `followup`, `related` or `waiting` for a prompt written from the person's data (LOR-973); `null` for a fixed prompt of the tenant. */
export type QuickPromptSource = 'followup' | 'related' | 'waiting';

/** `origin` names the conversation, run or schedule a prompt comes from; `conversationId` is the conversation a follow-up continues. */
export type QuickPrompt = {
  text: string;
  source: QuickPromptSource | null;
  origin?: string;
  conversationId?: string;
};

export type QuickPromptsAnswer = { prompts: QuickPrompt[]; origin: 'person' | 'tenant' };

export const QUICK_PROMPTS_KEY = ['tenant', 'quick-prompts'] as const;

const url = () => `${apiBaseUrl()}/api/tenant/quick-prompts`;

/** The set to draw. Off (`enabled: false`) where the tenant has the feature off, so nothing is requested. */
export function useQuickPromptsQuery(enabled: boolean) {
  return useQuery<QuickPromptsAnswer>(
    QUICK_PROMPTS_KEY,
    () => request.get<QuickPromptsAnswer>(url()),
    {
      enabled,
      // The screen never waits for it: whatever was read last is drawn, and a failed read draws nothing.
      staleTime: 60_000,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );
}

/** Deletes the person's set and stops the job for them. The cache is emptied at once: the screen then draws nothing. */
export function useClearQuickPromptsMutation() {
  const queryClient = useQueryClient();
  return useMutation(() => request.delete(url()), {
    onSuccess: () => {
      queryClient.setQueryData<QuickPromptsAnswer>(QUICK_PROMPTS_KEY, {
        prompts: [],
        origin: 'person',
      });
    },
  });
}
