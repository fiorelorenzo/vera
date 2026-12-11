import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { REPOS_KEY } from './useRepos';

/**
 * The GitHub app and each person's own connection to it (LOR-813, `docs/servers/settings.md`, "The GitHub app"): one app per
 * installation, created from a manifest, and one sign-in per person. The state and the removals go through the Settings proxy; the two
 * starts go to the head's own route, which keeps the single-use binding in a cookie the page never sees (`api/server/routes/tenantGithub.js`).
 * No token, secret or binding is in any answer drawn here.
 */
export const GITHUB_KEY = ['tenant-settings', 'github'] as const;
const settings = (path: string) => `${apiBaseUrl()}/api/tenant/settings${path}`;
const head = (path: string) => `${apiBaseUrl()}/api/tenant/github${path}`;

export type AppErrorCode = 'auth' | 'network' | 'failed';
export type Installation = {
  id: number;
  account: string;
  type: 'User' | 'Organization';
  selection: 'all' | 'selected';
  /** Where the account manages the installation on GitHub. */
  manageUrl: string;
};
export type GithubApp = {
  /** Asked of GitHub with the app's own key, just now (or a few seconds ago). */
  state: 'ok' | 'failed';
  /** `message` is English, for a log; the page words the code. */
  error?: { code: AppErrorCode; message: string };
  name: string;
  slug: string;
  htmlUrl: string;
  installUrl: string;
  ownerLogin: string;
  createdAt: string;
  /** Where it is installed; null when GitHub could not be asked. */
  installations: Installation[] | null;
};
export type MeState = 'not_connected' | 'ok' | 'expired';
export type GithubAnswer = {
  /** False when the installation runs no coding agents (nothing here applies). */
  enabled: boolean;
  host: string;
  /** The person may create and remove the app. */
  canManageApp: boolean;
  /** The person may connect their own GitHub. */
  canConnect: boolean;
  app: GithubApp | null;
  me: { state: MeState; login: string | null; connectedAt: string | null };
};

/** Asking is a live check at GitHub: it is not repeated on its own, only when the person asks again or comes back from GitHub. */
export const useGithub = (enabled = true) =>
  useQuery<GithubAnswer>(GITHUB_KEY, () => request.get(settings('/github')), {
    enabled,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

export type AppForm = { action: string; manifest: Record<string, unknown> };

/** The manifest and where to post it. The page posts it to GitHub as a form (`CreateApp`): GitHub's page, not a fetch. */
export function useStartApp() {
  return useMutation<AppForm, unknown, { org?: string }>((body) =>
    request.post(head('/app/start'), body),
  );
}

/**
 * Asks GitHub afresh: the service forgets what it cached of the app, where it is installed and what each person may do (`POST /v1/github/recheck`), then
 * both lists are read again. Used on coming back from GitHub's install page and by "check again"; ordinary polling keeps the service's caches.
 */
export function useRecheckGithub() {
  const client = useQueryClient();
  return useMutation<{ rechecked: true }, unknown, void>(
    () => request.post(settings('/github/recheck'), {}),
    {
      // Whether or not the recheck went through, look again.
      onSettled: () =>
        Promise.all([client.invalidateQueries(GITHUB_KEY), client.invalidateQueries(REPOS_KEY)]),
    },
  );
}

/** Where a person who connects goes back to afterwards: their own Connections page, or the administrator's Connections area in Settings. */
export type ReturnTo = 'connections' | 'settings';

export function useStartConnect() {
  return useMutation<{ url: string }, unknown, { returnTo: ReturnTo }>((body) =>
    request.post(head('/user/start'), body),
  );
}

/** Forgets the app here: its secrets and every person's tokens. The app itself stays on GitHub. */
export function useRemoveApp() {
  const client = useQueryClient();
  return useMutation<{ removed: true }, unknown, void>(
    () => request.delete(settings('/github/app')),
    {
      onSuccess: () =>
        Promise.all([client.invalidateQueries(GITHUB_KEY), client.invalidateQueries(REPOS_KEY)]),
    },
  );
}

export function useDisconnectGithub() {
  const client = useQueryClient();
  return useMutation<{ disconnected: true }, unknown, void>(
    () => request.delete(settings('/github/user')),
    {
      onSuccess: () =>
        Promise.all([client.invalidateQueries(GITHUB_KEY), client.invalidateQueries(REPOS_KEY)]),
    },
  );
}
