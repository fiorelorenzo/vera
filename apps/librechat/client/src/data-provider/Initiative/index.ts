/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The signed-in person's switch for Vera's own rounds, and whether the installation has them on. Own cache key: nothing else
 * invalidates it.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

export type InitiativeAnswer = { available: boolean; enabled: boolean; push?: boolean };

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

/** Whether what cannot wait is pushed to the person's devices: theirs, on every device. */
export function useInitiativePushMutation() {
  const queryClient = useQueryClient();
  return useMutation(
    (push: boolean) => request.put(url(), { push }) as Promise<{ push: boolean }>,
    {
      onSuccess: ({ push }) => {
        queryClient.setQueryData<InitiativeAnswer>(INITIATIVE_KEY, (old) =>
          old ? { ...old, push } : old,
        );
      },
    },
  );
}

/** One page Vera looks at once a day, and how her last visit went. */
export type PageVisit = {
  key: string;
  name: string;
  profile: string;
  at?: string;
  outcome?: 'read' | 'failed' | 'signed_out';
  truncated?: boolean;
};

export function usePageVisitsQuery() {
  return useQuery<{ visits: PageVisit[] }>(
    [...INITIATIVE_KEY, 'visits'],
    () => request.get<{ visits: PageVisit[] }>(`${url()}/visits`),
    { staleTime: 0, refetchOnWindowFocus: false, retry: false },
  );
}
