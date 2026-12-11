import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';

/** The Repositories area's calls (`docs/servers/settings.md`): the service owns every rule; the head draws what it answers. */
export const REPOS_KEY = ['tenant-settings', 'repos'] as const;
const KEY = REPOS_KEY;
const url = (path: string) => `${apiBaseUrl()}/api/tenant/settings${path}`;

export type RepoState = 'pending' | 'cloning' | 'ready' | 'failed' | 'removing' | 'unknown';
/** Why a repository is not as it should be, as a code the page words in the person's language; `message` is English, for a log. */
export type RepoErrorCode =
  | 'auth'
  | 'not_found'
  | 'network'
  | 'app'
  | 'conflict'
  | 'busy'
  | 'failed';

/** What the signed-in person could do with a repository right now, as the service decides it (`message` is the reason, addressed to them). */
export type RepoUseCode =
  | 'ok'
  | 'no_app'
  | 'not_connected'
  | 'expired'
  | 'not_installed'
  | 'no_push'
  | 'read_only'
  | 'unreachable';
export type RepoUse = { allowed: boolean; code: RepoUseCode; message: string };

export type Repo = {
  name: string;
  url: string;
  state: RepoState;
  error?: { code: RepoErrorCode; message: string };
  /** ISO time of the last fetch, or null when there has not been one. */
  fetchedAt: string | null;
  /** The GitHub app is installed on it; null when that is not known. */
  installed: boolean | null;
  use: RepoUse;
  /** Its setup command, read after cloning: null until it is cloned; `command: null` is a repository with no setup. */
  setup: { command: string | null; source: 'settings' | 'lockfile' | 'none' } | null;
  /** The roles it is offered to; null is every role. */
  roles: string[] | null;
  /** The people it belongs to (lowercase emails): a personal repository. Absent: the installation's, offered by `roles`. */
  owners?: string[];
  /** The signed-in person is one of its owners. */
  mine?: boolean;
  personal?: false;
};

/**
 * Another person's personal repository as the service lists it to someone who may read Settings: its name and its owners, nothing else
 * (no address, state or access). Read only; only its owners ever see more of it.
 */
export type OthersRepo = { name: string; owners: string[]; personal: true };

export const isOthers = (repo: Repo | OthersRepo): repo is OthersRepo => repo.personal === true;

export type ReposAnswer =
  | {
      enabled: true;
      revision: string;
      /** The person may add a repository: their own (`repositories.add`) or, with `canShare`, one shared with roles. */
      canAdd: boolean;
      /** The person may share a repository with roles or everyone (`settings.write`). */
      canShare?: boolean;
      /** The host every installation may clone from, and the one more the operator configured, if any. */
      host: string;
      extraHost?: string;
      /** False when the installation could not be asked how each repository stands: `unknown` is then drawn as such, not as a failure. */
      statusKnown: boolean;
      /** The installation has a GitHub app. */
      githubApp: boolean;
      /** The roles an administrator may offer a repository to: each declared non-admin role and the built-in one. */
      roles: Array<{ name: string }>;
      repos: Array<Repo | OthersRepo>;
    }
  | { enabled: false; reason: string; repos: [] };

export type JobRef = { id: string; status: string; restart: string };

/** While a repository is being cloned, waited for or removed the list looks again quickly; otherwise it keeps itself fresh slowly. */
export const BUSY_STATES: RepoState[] = ['pending', 'cloning', 'removing'];
export const REFRESH_BUSY_MS = 3_000;
export const REFRESH_IDLE_MS = 15_000;

export const useRepos = (enabled: boolean) =>
  useQuery<ReposAnswer>(KEY, () => request.get(url('/repos')), {
    enabled,
    staleTime: 2_000,
    retry: false,
    refetchInterval: (answer) =>
      answer?.repos.some((repo) => !isOthers(repo) && BUSY_STATES.includes(repo.state))
        ? REFRESH_BUSY_MS
        : REFRESH_IDLE_MS,
  });

export type AddRepoBody = {
  url: string;
  /** Always true here: without it the service makes the repository the caller's own. */
  shared: true;
  /** Omitted: every role. */
  roles?: string[];
  expectedRevision?: string;
};

/**
 * Adds a repository SHARED with roles or everyone (`settings.write`, the administrator's Repositories area): its address and who is offered it. A repository
 * is read and pushed to through the GitHub app, never a key of its own.
 */
export function useAddRepo() {
  const client = useQueryClient();
  return useMutation<
    { repo: { name: string; url: string }; job?: JobRef; revision: string },
    unknown,
    AddRepoBody
  >((body) => request.post(url('/repos'), body), {
    onSuccess: () => client.invalidateQueries(KEY),
  });
}

/** Adds repositories of one's own (`repositories.add`), by their addresses, in one request: the service makes the person their owner. */
export function useAddOwnRepos() {
  const client = useQueryClient();
  return useMutation<
    { repos: Array<{ name: string; url: string }>; job?: JobRef; revision: string },
    unknown,
    { urls: string[] }
  >((body) => request.post(url('/repos'), body), {
    onSuccess: () => client.invalidateQueries(KEY),
  });
}

/** How the picker marks what GitHub says the person can push to: theirs already, shared with them, or still to add. */
export type ReachableMark = 'added' | 'shared' | 'available';
export type ReachableRepo = {
  name: string;
  /** `owner/name` as GitHub writes it. */
  fullName: string;
  url: string;
  private: boolean;
  mark: ReachableMark;
};
export type ReachableAnswer = { checkedAt: string; repositories: ReachableRepo[] };

export const REACHABLE_KEY = [...REPOS_KEY, 'reachable'] as const;

/** The repositories the person's own GitHub can push to where the app is installed (reused a minute by the service); 409 `not_connected` or `no_app` say why there is none. */
export const useReachableRepos = (enabled: boolean) =>
  useQuery<ReachableAnswer>(REACHABLE_KEY, () => request.get(url('/github/repositories')), {
    enabled,
    retry: false,
    staleTime: 30_000,
  });

/** "Check again": asks GitHub afresh and replaces what the picker shows. */
export function useCheckReachableAgain() {
  const client = useQueryClient();
  return useMutation<ReachableAnswer>(() => request.get(url('/github/repositories?fresh=1')), {
    onSuccess: (answer) => client.setQueryData(REACHABLE_KEY, answer),
  });
}

export function useRemoveRepo() {
  const client = useQueryClient();
  return useMutation<{ removed: string; job?: JobRef }, unknown, { name: string }>(
    ({ name }) => request.delete(url(`/repos/${encodeURIComponent(name)}`)),
    { onSuccess: () => client.invalidateQueries(KEY) },
  );
}

/** Changes who is offered a repository: `null` is every role. */
export function useSetRepoRoles() {
  const client = useQueryClient();
  return useMutation<
    { repo: { name: string; roles: string[] | null }; job?: JobRef; revision: string },
    unknown,
    { name: string; roles: string[] | null }
  >(({ name, roles }) => request.put(url(`/repos/${encodeURIComponent(name)}`), { roles }), {
    onSuccess: () => client.invalidateQueries(KEY),
  });
}
