import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/** The Updates area's calls (`docs/develop/servers/settings.md`): the service owns every rule and answers 403 to anyone but an administrator; the head draws what it answers. */
const KEY = ['tenant-settings', 'updates'] as const;
const url = (path: string) => `${apiBaseUrl()}/api/tenant/settings${path}`;

export type UpdatePhase =
  | 'starting'
  | 'pulling'
  | 'preparing'
  | 'services'
  | 'head'
  | 'checking'
  | 'switching'
  | 'draining'
  | 'agents'
  | 'done';

export type UpdateRun = {
  id: string;
  kind: 'update' | 'rollback';
  to: string;
  startedAt: string;
  finishedAt: string | null;
  /** An id this page does not know is said as plain "working". */
  phase: UpdatePhase | string;
  outcome: 'running' | 'done' | 'rolled-back' | 'failed' | 'waiting';
  message: string | null;
  /** What the running step is doing now, in the updater's own words. */
  detail?: string | null;
  /** Coding-agent runs the update waits for before it replaces the agent service. */
  agentsRunning: number;
};

export type UpdatesAnswer = {
  ok: boolean;
  /** False on an installation not made by the installer: `reason` says why, and nothing else is drawn. */
  supported: boolean;
  reason: string | null;
  running: { version: string; installedAt: string | null } | null;
  newest: { version: string } | null;
  newer: boolean;
  checkedAt: string | null;
  checkError: string | null;
  previous: { version: string } | null;
  update: UpdateRun | null;
};

/** How often the page asks again while an update runs, to follow its step. */
export const RUNNING_POLL_MS = 3_000;

/** True while an update or a rollback is in flight (or waiting for coding agents). */
export const isActive = (data: UpdatesAnswer | undefined) =>
  data?.update?.outcome === 'running' || data?.update?.outcome === 'waiting';

/**
 * The shell asks too: the area is listed only when this answers 200, so a 403 hides it.
 * While an update runs the page asks every few seconds. The Settings service restarts during an update, so a failed poll keeps
 * the last answer in `data` and the interval keeps going.
 */
export const useUpdates = (enabled: boolean) =>
  useQuery<UpdatesAnswer>(KEY, () => request.get(url('/updates')), {
    enabled,
    staleTime: 10_000,
    retry: false,
    refetchInterval: (data) => (isActive(data) ? RUNNING_POLL_MS : false),
  });

/** A fresh look at the registry: the answer replaces the cached one. */
export function useCheckUpdates() {
  const client = useQueryClient();
  return useMutation<UpdatesAnswer, unknown, void>(() => request.post(url('/updates/check'), {}), {
    onSuccess: (answer) => client.setQueryData(KEY, answer),
  });
}

export function useRunUpdate() {
  const client = useQueryClient();
  return useMutation<{ ok: boolean; id: string }, unknown, string | undefined>(
    (to) => request.post(url('/updates/run'), to ? { to } : {}),
    { onSuccess: () => client.invalidateQueries(KEY) },
  );
}

export function useRollback() {
  const client = useQueryClient();
  return useMutation<{ ok: boolean; id: string }, unknown, void>(
    () => request.post(url('/updates/rollback'), {}),
    { onSuccess: () => client.invalidateQueries(KEY) },
  );
}
