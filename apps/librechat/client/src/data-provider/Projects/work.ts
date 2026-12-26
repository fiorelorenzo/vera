/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/projects.md, "Open work".
 *
 * The tracker projects a project links and their open work, read live through the head: nothing of it is kept, so a reload shows
 * what the tracker holds then.
 */
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export type ProjectWorkLink = {
  server: string;
  kind: 'linear' | 'jira' | 'github';
  /** A shared project's link the person's connector does not answer for comes with neither. */
  id?: string;
  name?: string;
  url?: string;
  state: 'ok' | 'no_access' | 'needs_sign_in' | 'error';
  items?: Array<{ key: string; title: string; status: string; assignee?: string; url?: string }>;
  more?: boolean;
  total?: number;
  update?: { at?: string; author?: string; health?: string; body: string };
};

export type ProjectWork = {
  links: ProjectWorkLink[];
  connectors: Array<{ server: string; kind: 'linear' | 'jira' | 'github'; title: string }>;
};

const KEY = 'tenantProjectWork';
const url = (id: string, rest = '') => `${apiBaseUrl()}/api/tenant/project-work/${id}${rest}`;

export const useProjectWorkQuery = (id: string) =>
  useQuery([KEY, id], () => request.get<ProjectWork>(url(id)), {
    refetchOnMount: 'always',
    retry: false,
  });

export const useTrackerProjectsQuery = (id: string, server: string, enabled: boolean) =>
  useQuery(
    [KEY, id, 'choices', server],
    () =>
      request.get<{ projects: Array<{ id: string; name: string }> }>(
        url(id, `/choices?server=${encodeURIComponent(server)}`),
      ),
    { enabled, retry: false },
  );

export function useLinkTrackerProject(id: string) {
  const queryClient = useQueryClient();
  return useMutation(
    (link: { server: string; id: string }) => request.post(url(id, '/links'), link),
    { onSuccess: () => queryClient.invalidateQueries([KEY, id]) },
  );
}

export function useUnlinkTrackerProject(id: string) {
  const queryClient = useQueryClient();
  return useMutation(
    (link: { server: string; id: string }) =>
      request.delete(
        url(
          id,
          `/links?server=${encodeURIComponent(link.server)}&id=${encodeURIComponent(link.id)}`,
        ),
      ),
    { onSuccess: () => queryClient.invalidateQueries([KEY, id]) },
  );
}
