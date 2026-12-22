import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { nameOf } from './paths';
import type { TrashListing, WorkspaceCode, WorkspaceListing } from './types';

/** Own cache key, not `QueryKeys`: nothing else changes the person's workspace. Every list, the trash and the bytes of a preview are under it. */
export const FILES_QUERY_KEY = ['workspace-files'] as const;

const route = (name: string, path?: string): string =>
  `${apiBaseUrl()}/api/workspace/${name}${path === undefined ? '' : `?path=${encodeURIComponent(path)}`}`;

type FailedResponse = { status?: number; data?: { code?: WorkspaceCode } };

/** What a failed request carried back: the status and the body of the head's answer, or nothing for a failure that never got one (the network). */
function responseOf(error: unknown): FailedResponse | undefined {
  if (typeof error !== 'object' || error === null || !('response' in error)) {
    return undefined;
  }
  const { response } = error;
  /** The request client's own error shape: an object whose `response` is the head's answer. */
  return typeof response === 'object' && response !== null
    ? (response as FailedResponse)
    : undefined;
}

/** The code a route answered (`WORKSPACE_TAKEN`...), or undefined for a failure that came with none (the network). */
export const errorCode = (error: unknown): WorkspaceCode | undefined =>
  responseOf(error)?.data?.code;

/** A server that failed may answer next time; a 400, a 404 or a 409 will not. */
const retryServerErrors = (count: number, error: unknown) => {
  const status = responseOf(error)?.status;
  return count < 1 && (status === undefined || status >= 500);
};

/** A folder's entries; an empty path is the top, one folder per voice. */
export function useFolder(path: string, enabled = true) {
  return useQuery<WorkspaceListing>({
    queryKey: [...FILES_QUERY_KEY, 'list', path],
    queryFn: () => request.get<WorkspaceListing>(route('list', path)),
    enabled,
    staleTime: 10_000,
    retry: retryServerErrors,
  });
}

/** The trashed items of every folder, newest first. */
export function useTrash(enabled = true) {
  return useQuery<TrashListing>({
    queryKey: [...FILES_QUERY_KEY, 'trash'],
    queryFn: () => request.get<TrashListing>(route('trash')),
    enabled,
    staleTime: 10_000,
    retry: retryServerErrors,
  });
}

/** One file's bytes, for a preview. Read again when its modification time changes, never kept for long. */
export function useFileBytes(path: string, modifiedAt: string | null, enabled: boolean) {
  return useQuery<ArrayBuffer>({
    queryKey: [...FILES_QUERY_KEY, 'file', path, modifiedAt],
    queryFn: async () => {
      const response = await request.getResponse<ArrayBuffer>(route('file', path), {
        responseType: 'arraybuffer',
      });
      return response.data;
    },
    enabled,
    staleTime: 30_000,
    cacheTime: 60_000,
    retry: retryServerErrors,
  });
}

/** Saves a file through the browser: its bytes are asked with the session, then handed over as a blob. */
export async function downloadFile(path: string): Promise<void> {
  const response = await request.getResponse<ArrayBuffer>(route('file', path), {
    responseType: 'arraybuffer',
  });
  const href = URL.createObjectURL(new Blob([response.data], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = href;
  link.download = nameOf(path);
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

function useChange<Result, Input>(name: string, body: (input: Input) => Record<string, string>) {
  const queryClient = useQueryClient();
  return useMutation<Result, unknown, Input>({
    mutationFn: (input) => request.post(route(name), body(input)) as Promise<Result>,
    /** A move, a delete and a restore each change a folder and the trash: every list is read again. */
    onSettled: () => queryClient.invalidateQueries(FILES_QUERY_KEY),
  });
}

export const useMoveEntry = () =>
  useChange<{ from: string; to: string }, { from: string; to: string }>('move', (input) => input);

/** A delete answers the trash item it made, so an undo can ask for it back. */
export const useDeleteEntry = () =>
  useChange<{ path: string; trashId: string }, { path: string }>('delete', (input) => input);

/** A new file into a folder: its bytes as they are, under its own name; a taken name is refused. */
export function useUploadFile() {
  const queryClient = useQueryClient();
  return useMutation<unknown, unknown, { folder: string; file: File }>({
    /* The request client's `post` sends JSON; these are the file's own bytes, never read as one by the head. */
    mutationFn: async ({ folder, file }) => {
      const response = await request.authenticatedFetch(route('upload', `${folder}/${file.name}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      if (!response.ok) {
        /* The shape `errorCode` reads, as the request client's own failures have it. */
        throw {
          response: { status: response.status, data: await response.json().catch(() => ({})) },
        };
      }
    },
    onSettled: () => queryClient.invalidateQueries(FILES_QUERY_KEY),
  });
}

export const useRestoreItem = () =>
  useChange<{ path: string }, { id: string; voice: string }>('restore', (input) => input);
