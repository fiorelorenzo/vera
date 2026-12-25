import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useSecretCall } from '../useSecretCall';
import type { ChangeResult } from '../types';

/** What the code service finds that the tenant file does not say (`GET /api/tenant/code/checks`), for an administrator. */
export type CodeChecks = {
  redirectUri: string;
  linear: { id: string; connected: boolean }[];
  webhookRefusedAt: string | null;
  github: {
    app: { ok: boolean; problem?: 'app_refused' | 'unreachable' } | null;
    repositories: {
      project: string;
      repo: string;
      installed: boolean | null;
      protected: boolean | null;
      token: string | null;
    }[];
  };
};

export type LinearAnswer =
  | { connected: true; workspace: string }
  | { connected: false; problem: 'denied' | 'keys' | 'unreachable' };

export const useCodeChecks = (enabled: boolean) =>
  useQuery<CodeChecks>(
    ['tenant-code-checks'],
    () => request.get(`${apiBaseUrl()}/api/tenant/code/checks`),
    { enabled, retry: 2, staleTime: 30_000, refetchInterval: 60_000 },
  );

export const startLinear = (installation: string): Promise<{ url: string }> =>
  request.post(`${apiBaseUrl()}/api/tenant/code/linear/start`, { installation });

export const finishLinear = (answer: Record<string, string>): Promise<LinearAnswer> =>
  request.post(`${apiBaseUrl()}/api/tenant/code/linear/finish`, answer);

/**
 * One of the writes of `POST /api/tenant/settings/code/*`. They carry keys, so they go through `useSecretCall`; `onJob` gets the job
 * that applies the change.
 */
export function useCodeWrite<Body>(path: string, onJob: (id: string) => void) {
  const client = useQueryClient();
  return useSecretCall<Body, ChangeResult>(
    (body) => request.post(`${apiBaseUrl()}/api/tenant/settings/code/${path}`, body),
    {
      onSuccess: (result) => {
        if (result.job) onJob(result.job.id);
        void client.invalidateQueries(['tenant-settings']);
        void client.invalidateQueries(['tenant-code-checks']);
      },
    },
  );
}
