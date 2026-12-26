import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/** The Backup area's calls (`docs/develop/servers/settings.md`): the service owns every rule and answers 403 to anyone but the owner; the head draws what it answers. */
const KEY = ['tenant-settings', 'backups'] as const;
const url = (path: string) => `${apiBaseUrl()}/api/tenant/settings${path}`;

export type BackupSchedule = {
  every: 'off' | 'day' | 'week';
  /** `HH:MM`, the box's own time. */
  at: string;
  /** 0 is Sunday. */
  weekday: number;
  keep: number;
};

export type BackupCopy = { name: string; bytes: number; modifiedAt: string };

export type BackupsAnswer = {
  ok: boolean;
  /** False on a box that is not a compose install: `reason` says why, and nothing else is drawn. */
  supported: boolean;
  reason: string | null;
  dir: string;
  defaultDir: string;
  key: { present: boolean; fingerprint: string | null };
  schedule: BackupSchedule;
  running: { id: string; startedAt: string; phase: string } | null;
  last: {
    id: string;
    startedAt: string;
    finishedAt: string;
    ok: boolean;
    name: string | null;
    bytes: number | null;
    error: string | null;
  } | null;
  copies: BackupCopy[];
};

export type BackupRun = { ok: boolean; id: string; newKey: string | null };

export type BackupSettingsBody = {
  /** `null` goes back to `defaultDir`. */
  dir?: string | null;
  schedule?: Partial<BackupSchedule>;
};

/** How often the page asks again while a backup runs, to follow its phase. */
export const RUNNING_POLL_MS = 3_000;

/**
 * The shell asks too: the area is listed only when this answers 200, so a 403 (anyone but the owner) hides it.
 * While a backup runs the page follows it; otherwise it asks once.
 */
export const useBackups = (enabled: boolean) =>
  useQuery<BackupsAnswer>(KEY, () => request.get(url('/backups')), {
    enabled,
    staleTime: 10_000,
    retry: false,
    refetchInterval: (data) => (data?.running ? RUNNING_POLL_MS : false),
  });

/** Starts a copy. `newKey` is set only on the call that just made the key: the page shows it once and keeps it nowhere. */
export function useRunBackup() {
  const client = useQueryClient();
  return useMutation<BackupRun, unknown, void>(() => request.post(url('/backups/run'), {}), {
    onSuccess: () => client.invalidateQueries(KEY),
  });
}

export function useSaveBackupSettings() {
  const client = useQueryClient();
  return useMutation<BackupsAnswer, unknown, BackupSettingsBody>(
    (body) => request.put(url('/backups/settings'), body),
    { onSuccess: (answer) => client.setQueryData(KEY, answer) },
  );
}

/** For an owner who lost the note: asked on demand, never cached. */
export const useShowBackupKey = () =>
  useMutation<{ ok: boolean; key: string; fingerprint: string }, unknown, void>(() =>
    request.get<{ ok: boolean; key: string; fingerprint: string }>(url('/backups/key')),
  );
