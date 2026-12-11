/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What a finished assignment changed, whole (LOR-1051): `GET /api/tenant/runs/:id/changes` answers the branch against where it started,
 * by file with each file's patch, and the state of the pull request the run opened. The head asks once when a finished run is opened and
 * again when the person opens "Rivedi le modifiche"; a branch git can no longer read is an answer (`ok: false`) that still carries the
 * pull request, and the panel then shows what the agent's own log recorded.
 */
import { useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AuthContext } from '~/hooks/AuthContext';

export interface RunChangeFile {
  path: string;
  /** git's letter: `A` added, `M` modified, `D` deleted. */
  status: string;
  added: number;
  removed: number;
  binary: boolean;
  /** The unified patch, or null when the file is binary or the patch is too large to carry. */
  patch: string | null;
}

export interface RunPullRequest {
  number: number | null;
  url: string;
  /** What the code host says now; null when it could not be asked. */
  state: 'open' | 'merged' | 'closed' | null;
  draft: boolean;
}

export interface RunChanges {
  ok: boolean;
  /** Why the branch could not be read: `gone`, `no-base`, `unreadable`. */
  code?: string;
  branch?: string | null;
  base?: string | null;
  files: RunChangeFile[];
  truncated?: boolean;
  pullRequest: RunPullRequest | null;
}

const CHANGES_KEY = 'tenantRunChanges';
/** A branch's changes do not move once the run ended; the pull request's state can, so it is read again after this long. */
const STALE_MS = 30_000;

export async function fetchRunChanges(token: string, identifier: string): Promise<RunChanges> {
  const response = await fetch(`/api/tenant/runs/${encodeURIComponent(identifier)}/changes`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 404) {
    return { ok: false, code: 'not-found', files: [], pullRequest: null };
  }
  if (!response.ok) {
    throw new Error(`run changes answered ${response.status}`);
  }
  const body = (await response.json()) as Partial<RunChanges>;
  return {
    ...body,
    ok: body.ok === true,
    files: body.files ?? [],
    pullRequest: body.pullRequest ?? null,
  };
}

export default function useRunChanges(identifier: string, enabled: boolean) {
  const token = useContext(AuthContext)?.token ?? '';
  return useQuery<RunChanges>([CHANGES_KEY, identifier], () => fetchRunChanges(token, identifier), {
    enabled: enabled && token !== '',
    staleTime: STALE_MS,
    refetchOnWindowFocus: false,
    retry: false,
  });
}
