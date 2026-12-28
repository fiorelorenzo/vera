/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/projects.md.
 *
 * A project's pages, through the head's proxy to the projects service. A write names the version it was made from.
 */
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export type ProjectPageEntry = {
  path: string;
  version: string;
  size: number;
  updatedAt: string | null;
  author: string | null;
  actor: 'person' | 'voice' | 'machine' | null;
  voice: string | null;
  chat: string | null;
  commit: string | null;
  /** `frame` is the change that put the starting pages there, which is not undone. */
  op: string | null;
};

/** `text` is null for a document that is not text. */
export type ProjectPage = ProjectPageEntry & { text: string | null };

export type ProjectPageChange = {
  commit: string;
  at: string;
  author: string;
  actor: ProjectPageEntry['actor'];
  voice: string | null;
  chat: string | null;
  op: string | null;
};

export type ProjectProposal = {
  id: string;
  at: string;
  path: string;
  actor: { voice?: string; machine?: string; chat?: string };
} & (
  | { kind?: undefined; content: string; reason: string }
  /** A dated line to add to a page, with the sentence of a chat it comes from. */
  | { kind: 'entry'; entry: string; quote: string; date: string }
);

const KEY = 'tenantProjectPages';
const url = (id: string, what: string, path?: string) =>
  `${apiBaseUrl()}/api/tenant/project-pages/${id}/${what}${
    path === undefined ? '' : `?path=${encodeURIComponent(path)}`
  }`;

/** The owner sends an answer on the question's screen: the chat it starts may write the first brief unasked. */
export const useArmFirstBrief = (id: string) =>
  useMutation((words: string) => request.post(url(id, 'first-brief/arm'), { words }));

/** The owner will not be asked what this project is about again: gone at once, and back if the head did not take it. */
export const useSetFirstQuestionAside = () => {
  const queryClient = useQueryClient();
  return useMutation((id: string) => request.post(url(id, 'first-brief'), {}), {
    onMutate: async (id) => {
      const key = [KEY, id, 'pages'];
      await queryClient.cancelQueries(key);
      queryClient.setQueryData<{ firstBrief?: boolean }>(
        key,
        (listing) => listing && { ...listing, firstBrief: false },
      );
    },
    onSettled: (_answer, _error, id) => queryClient.invalidateQueries([KEY, id, 'pages']),
  });
};

export const useProjectPagesQuery = (id: string) =>
  useQuery([KEY, id, 'pages'], () =>
    request.get<{
      project: { access?: 'owner' | 'editor' | 'viewer' };
      pages: ProjectPageEntry[];
      /** Its first brief may still be written from the owner's answer, with no proposal. */
      firstBrief?: boolean;
    }>(url(id, 'pages')),
  );

export const useProjectPageQuery = (id: string, path: string | null) =>
  useQuery([KEY, id, 'page', path], () => request.get<ProjectPage>(url(id, 'page', path ?? '')), {
    enabled: path != null,
  });

export const useProjectPageHistoryQuery = (id: string, path: string, enabled: boolean) =>
  useQuery(
    [KEY, id, 'history', path],
    () => request.get<{ changes: ProjectPageChange[] }>(url(id, 'history', path)),
    { enabled },
  );

export const useProjectProposalsQuery = (id: string) =>
  useQuery([KEY, id, 'proposals'], () =>
    request.get<{ proposals: ProjectProposal[] }>(url(id, 'proposals')),
  );

/** Every write can move the list, a page, its history and what waits: all of the project's reads are read again. */
function useProjectWrite<T>(id: string, write: (input: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation(write, { onSettled: () => queryClient.invalidateQueries([KEY, id]) });
}

export const useSaveProjectPage = (id: string) =>
  useProjectWrite(id, (input: { path: string; content: string; base: string | null }) =>
    request.put(url(id, 'page'), input),
  );

export const useUndoProjectChange = (id: string) =>
  useProjectWrite(id, (commit: string) => request.post(url(id, 'undo'), { commit }));

export const useDecideProjectProposal = (id: string) =>
  useProjectWrite(id, (input: { proposal: string; accept: boolean }) =>
    request.post(url(id, `proposals/${input.proposal}`), { accept: input.accept }),
  );

/** A document's bytes, fetched with the session and handed to the browser as a download. */
export async function downloadProjectDocument(id: string, path: string): Promise<void> {
  const response = await request.getResponse<Blob>(url(id, 'file', path), { responseType: 'blob' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(response.data);
  link.download = path.split('/').pop() ?? path;
  link.click();
  URL.revokeObjectURL(link.href);
}
