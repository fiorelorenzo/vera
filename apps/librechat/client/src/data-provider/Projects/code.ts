/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/code-access.md.
 *
 * The GitHub repositories a project links and the person's sign-in to the installation's GitHub App. The head holds nothing of it:
 * every read asks the Settings service, which checks who may.
 */
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

export type ProjectRepository = {
  id: string;
  repositoryId: number;
  fullName: string;
  branch: string;
  folder: string | null;
  linkedByLogin: string | null;
  state: 'ok' | 'paused';
  reason?: 'lost-access' | 'gone' | 'archived' | 'not-installed';
  /** GitHub did not answer, so the state is what was known before. */
  checked?: false;
  lastCommit?: { sha: string; at: string } | null;
};

export type ProjectRepositories = { repositories: ProjectRepository[]; canLink: boolean };

export type GithubStatus = {
  app: { signIn: boolean; installUrl: string | null } | null;
  account: { login: string } | null;
  canSetUp: boolean;
};

export type GithubChoices = {
  repositories: Array<{
    repositoryId: number;
    fullName: string;
    private: boolean;
    defaultBranch: string;
  }>;
  more: boolean;
};

const KEY = 'tenantGithub';
/** The open work's key (`work.ts`): a project with code offers its GitHub issues there, one without does not. */
const WORK = 'tenantProjectWork';
const url = (rest = '') => `${apiBaseUrl()}/api/tenant/github${rest}`;

const refresh = (queryClient: QueryClient, id: string) =>
  Promise.all([
    queryClient.invalidateQueries([KEY, 'project', id]),
    queryClient.invalidateQueries([WORK, id]),
  ]);

/** Fails where the installation has no Settings service: whoever asks then shows nothing of GitHub. */
export const useGithubStatusQuery = (enabled: boolean) =>
  useQuery([KEY], () => request.get<GithubStatus>(url()), { enabled, retry: false });

export const useProjectRepositoriesQuery = (id: string, enabled: boolean) =>
  useQuery([KEY, 'project', id], () => request.get<ProjectRepositories>(url(`/projects/${id}`)), {
    enabled,
    retry: false,
  });

export const useGithubChoicesQuery = (enabled: boolean) =>
  useQuery([KEY, 'choices'], () => request.get<GithubChoices>(url('/choices')), {
    enabled,
    retry: false,
  });

/** Leaves for GitHub's sign-in page, which comes back to `returnTo`. */
export function useGithubSignIn() {
  return useMutation(async (returnTo: string) => {
    const { url: target } = (await request.post(url('/sign-in'), { returnTo })) as { url: string };
    window.location.assign(target);
  });
}

export function useGithubSignOut() {
  const queryClient = useQueryClient();
  return useMutation(() => request.delete(url('/sign-in')), {
    onSuccess: () => queryClient.invalidateQueries([KEY]),
  });
}

export function useLinkRepository(id: string) {
  const queryClient = useQueryClient();
  return useMutation(
    (link: { repositoryId: number; branch: string; folder: string }) =>
      request.post(url(`/projects/${id}`), link),
    { onSuccess: () => refresh(queryClient, id) },
  );
}

export function useUnlinkRepository(id: string) {
  const queryClient = useQueryClient();
  return useMutation((linkId: string) => request.delete(url(`/projects/${id}/${linkId}`)), {
    onSuccess: () => refresh(queryClient, id),
  });
}
