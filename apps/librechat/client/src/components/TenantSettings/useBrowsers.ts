import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useSecretCall } from './useSecretCall';
import { usePersonalScope } from './personalScope';

/** The Browsers area's calls (`docs/servers/settings.md`): the service owns every rule; the head draws what it answers. */
const KEY = ['tenant-settings', 'browsers'] as const;
const CONNECTIONS_KEY = ['tenant-settings', 'connections'] as const;
const url = (path: string) => `${apiBaseUrl()}/api/tenant/settings${path}`;

export type BrowserProfile = {
  name: string;
  /** `operator`: the tenant file's own; `made`: made from Settings. */
  kind?: 'operator' | 'made';
  owner: string | null;
  /** The line its owner wrote for what it is for, or null. */
  purpose?: string | null;
  /** The signed-in person is its owner. */
  mine: boolean;
  /** `signing-in`: a person has the screen right now. */
  state: 'up' | 'down' | 'signing-in';
  /** A connector of the tenant drives it, so the assistant can use it. */
  mounted: boolean;
  /** The ids of the voices that mount it. */
  voices?: string[];
  createdHere: boolean;
  /** The name a person gave it, or null. The id above never changes. */
  label: string | null;
  /** The browser panel's name for it, in each language (its connector's title without the word "Chrome"); the display name when no name was given. */
  mountLabel: { it: string | null; en: string | null } | null;
  /** Its Chrome stays headed (`containerBrowser.headed`): for a site that keeps challenging the default headless browser. */
  headed?: boolean;
  /** How many bot challenges it met in the last 7 days. */
  challenges7d?: number;
  /** Made here and no connector names it: the one kind a person removes from Settings. */
  removable: boolean;
  /**
   * What the profile is signed in to: what the service detected from the browser (`source: 'detected'`: a service with its account where a tab showed it,
   * or a site it could not name, `unknown`), then what the profile's own structured list names. "Google (name@example.com)", "AWS". Never the operator's notes.
   */
  accounts: Array<{
    label: string;
    host: string | null;
    source?: 'detected' | 'confirmed';
    /** A site with a session whose service and account are not known: `label` is its host. */
    unknown?: boolean;
  }>;
  /** When the browser was last read for its sign-ins; null before the first read. */
  accountsCheckedAt: string | null;
  /** The host names of the sites in `accounts` that have one. */
  sites?: string[];
  /** The last cookie import: when, and the sites it carried. */
  imported: { at: string; domains: string[] } | null;
  canManage: boolean;
};

export type BrowsersAnswer = {
  enabled: boolean;
  reason?: string;
  /** The person may add a browser (`settings.write`, or on a multi-user installation `browser.use`). */
  canCreate?: boolean;
  profiles: BrowserProfile[];
};

export type CookiePreview = {
  format: 'netscape' | 'json';
  total: number;
  usable: number;
  expired: number;
  skipped: number;
  domains: Array<{ domain: string; count: number }>;
  problems: string[];
};

export type CookieImportResult = {
  total: number;
  landed: number;
  rejectedDomains: string[];
  domains: Array<{ domain: string; count: number }>;
};

export type ConnectorTest = {
  ok: boolean;
  status?: number;
  tools?: number;
  /** What went wrong, as a code the dialog labels in the person's language; `reason` is its English fallback. */
  code?: string;
  reason?: string;
};

/**
 * The browsers the person may see. On the Connections page (the personal scope) the answer is the person's own profiles only, from their own
 * route, and is kept apart from the Settings list so neither shows the other's.
 */
export const useBrowsers = (enabled: boolean) => {
  const personal = usePersonalScope();
  return useQuery<BrowsersAnswer>(
    personal ? [...KEY, 'mine'] : KEY,
    () => request.get(url(personal ? '/connections/browsers' : '/browsers')),
    {
      enabled,
      staleTime: 10_000,
      retry: false,
      // A person signing in changes `state`; the list keeps itself fresh while it is open.
      refetchInterval: 15_000,
    },
  );
};

/**
 * A profile changed: the Settings list, the person's own list and the Connections page's state (which carries the same profiles) are read again.
 * The prefix `['tenant-settings', 'browsers']` covers both lists.
 */
function useRefreshBrowsers() {
  const client = useQueryClient();
  return () =>
    Promise.all([client.invalidateQueries(KEY), client.invalidateQueries(CONNECTIONS_KEY)]);
}

/** Makes a profile for the person, or for somebody when the caller may give one away. */
export function useCreateBrowser() {
  const refresh = useRefreshBrowsers();
  return useMutation<BrowserProfile, unknown, { name: string; purpose?: string; owner?: string }>(
    (body) => request.post(url('/browsers'), body),
    { onSuccess: refresh },
  );
}

/** What `PATCH /v1/browsers/:name` answers: the profile, and the tenant change it made (a mount or a voice's list moved) when there was one. */
export type BrowserUpdate = {
  profile: BrowserProfile;
  change: { commit: string; job: string | null } | null;
};

/**
 * Who has a profile, which voices use it and what it is for: giving it away is `settings.write`'s, choosing its voices the owner's
 * among the voices they may use. A change to the voices is a change of the configuration, so it answers the job that applies it.
 */
export function useUpdateBrowser() {
  const refresh = useRefreshBrowsers();
  return useMutation<
    BrowserUpdate,
    unknown,
    { name: string; owner?: string; voices?: string[]; headed?: boolean; purpose?: string }
  >(({ name, ...body }) => request.patch(url(`/browsers/${encodeURIComponent(name)}`), body), {
    onSuccess: refresh,
  });
}

/** Deletes a profile made here with its data; the service refuses (409, in its own words) one a connector uses, the operator's, or one a person is in. */
export function useRemoveBrowser() {
  const refresh = useRefreshBrowsers();
  return useMutation<{ name: string; removed: boolean }, unknown, string>(
    (name) => request.delete(url(`/browsers/${encodeURIComponent(name)}`)),
    { onSuccess: refresh },
  );
}

/** Gives a profile a display name, or takes it back with an empty one. The id, the container and the connectors do not change; nothing restarts. */
export function useRenameBrowser() {
  const refresh = useRefreshBrowsers();
  return useMutation<{ profile: BrowserProfile }, unknown, { name: string; label: string }>(
    ({ name, label }) => request.patch(url(`/browsers/${encodeURIComponent(name)}`), { label }),
    { onSuccess: refresh },
  );
}

/** Never changes anything: the domains a cookie file carries, so the person sees what they are about to import. */
export const usePreviewCookies = () =>
  useSecretCall<{ name: string; text: string }, CookiePreview>(({ name, text }) =>
    request.post(url(`/browsers/${encodeURIComponent(name)}/cookies/preview`), { text }),
  );

/** A cookie file is a signed-in session: it is sent with `useSecretCall`, so nothing holds it once the call has answered. */
export function useImportCookies() {
  const refresh = useRefreshBrowsers();
  return useSecretCall<{ name: string; text: string }, CookieImportResult>(
    ({ name, text }) =>
      request.post(url(`/browsers/${encodeURIComponent(name)}/cookies`), { text }),
    { onSuccess: refresh },
  );
}

/** The person says they are signed in to a site the browser could not show: kept by the service as a note, with the account they typed. */
export function useConfirmAccount() {
  const refresh = useRefreshBrowsers();
  return useMutation<
    { profile: BrowserProfile },
    unknown,
    { name: string; host: string; account?: string }
  >(
    ({ name, host, account }) =>
      request.post(url(`/browsers/${encodeURIComponent(name)}/accounts/confirm`), {
        host,
        ...(account ? { account } : {}),
      }),
    { onSuccess: refresh },
  );
}

/** Reads the profile's browser now (it is not started for this) and answers its row. */
export function useRefreshAccounts() {
  const refresh = useRefreshBrowsers();
  return useMutation<{ checked: boolean; profile: BrowserProfile }, unknown, { name: string }>(
    ({ name }) => request.post(url(`/browsers/${encodeURIComponent(name)}/accounts`), {}),
    { onSuccess: refresh },
  );
}

/**
 * Asks the service to reach a connector once: an address the person is adding (the key, if one is typed, goes for this request only), a
 * connector of the product's list (its address comes from the list, never from here), or a connector already saved, by its name, which the
 * service tests at its saved address with its saved key.
 */
export function useTestConnector() {
  const client = useQueryClient();
  return useSecretCall<
    { url: string; key?: string } | { catalog: string; key?: string } | { server: string },
    ConnectorTest
  >((body) => request.post(url('/connectors/test'), body), {
    // The service records the outcome of a saved connector's test as its last check: the row reads it back from the state (the Settings one or the person's own).
    onSuccess: (_result, body) =>
      'server' in body
        ? Promise.all([
            client.invalidateQueries(['tenant-settings', 'state']),
            client.invalidateQueries(CONNECTIONS_KEY),
          ])
        : undefined,
  });
}
