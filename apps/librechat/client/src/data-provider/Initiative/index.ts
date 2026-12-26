/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The signed-in person's switch for Vera's own rounds, and whether the installation has them on. Own cache key: nothing else
 * invalidates it.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

export type InitiativeAnswer = { available: boolean; enabled: boolean };

export const INITIATIVE_KEY = ['tenant', 'initiative'] as const;

const url = () => `${apiBaseUrl()}/api/tenant/initiative`;

export function useInitiativeQuery() {
  return useQuery<InitiativeAnswer>(INITIATIVE_KEY, () => request.get<InitiativeAnswer>(url()), {
    /** Asked again each time the settings open: an administrator's switch shows at once. */
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useInitiativeMutation() {
  const queryClient = useQueryClient();
  return useMutation(
    (enabled: boolean) => request.put(url(), { enabled }) as Promise<{ enabled: boolean }>,
    {
      onSuccess: ({ enabled }) => {
        queryClient.setQueryData<InitiativeAnswer>(INITIATIVE_KEY, (old) => ({
          available: old?.available ?? true,
          enabled,
        }));
      },
    },
  );
}
