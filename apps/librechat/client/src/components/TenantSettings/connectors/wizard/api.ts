import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useSecretCall } from '../../useSecretCall';
import type { ChangeResult, Localized } from '../../types';

/**
 * What the two connector wizards ask of the Settings service and of the head (`docs/develop/servers/settings.md`). The service owns every rule
 * (what a catalog entry is, what an address is, what a tool looks like); the head draws what it answers.
 */
export const settings = (path: string) => `${apiBaseUrl()}/api/tenant/settings${path}`;
const head = (path: string) => `${apiBaseUrl()}/api/tenant${path}`;

export type Lines = { en?: string[]; it?: string[] };

/** How a catalog connector signs in, as the catalog states it. */
export type CatalogAuth =
  | { kind: 'oauth' }
  | {
      kind: 'key';
      header: string;
      scheme: string;
      keyUrl: string;
      keyName: Localized;
      keyHelp: Lines;
    }
  | {
      kind: 'app';
      authorizationUrl: string;
      tokenUrl: string;
      scope?: string;
      appUrl: string;
      appHelp: Lines;
    }
  /**
   * No vendor server: a container of the installation itself (a Google account). It has no address of its own; `appHelp` are the
   * steps to make the Google OAuth client it signs in with, `apis` the services to turn on for it, `ports` where each account's server listens.
   */
  | {
      kind: 'hosted';
      hosted: string;
      appUrl: string;
      appHelp: Lines;
      apis: Array<{ id: string; name: string }>;
      ports: { from: number; to: number };
    }
  /**
   * A person's own WhatsApp or Telegram account: a container of the installation like a Google account, but one per person and kind, linked
   * from a dialog and not signed in to. `hosted` names the service (`openwa` or `telegram`), `help` the lines of advice the Add step shows.
   */
  | { kind: 'messaging'; hosted: 'openwa' | 'telegram'; help: Lines }
  /**
   * A database run by a process of the head's image (PostgreSQL). It has no address: `launch` is how the process is started (the
   * command, the script, the argument that makes it read only and the environment variable that holds its one credential), `defaults` and
   * `sslModes` what the form offers, `readOnlyTools` the tools that only read once the connector is read only, `help` the lines of advice.
   */
  | {
      kind: 'database';
      engine: string;
      launch: { command: string; script: string; readOnlyFlag: string; env: string };
      defaults: { port: number; sslmode: string; sshPort: number; readOnly: boolean };
      sslModes: string[];
      readOnlyTools: string[];
      help: Lines;
    };

export type CatalogEntry = {
  id: string;
  name: string;
  summary: Localized;
  access: Localized;
  /** `null` for an entry that is a container of the installation (`auth.kind` `hosted`). */
  url: string | null;
  host: string | null;
  auth: CatalogAuth;
  /** Names or globs of the tools that only read; every other tool asks first. */
  readTools: string[];
  voices: string;
  check: {
    tool: string;
    arguments?: Record<string, unknown>;
    /** The same call on a server that names the tool the other way. */
    otherwise?: { tool: string; arguments?: Record<string, unknown> };
    noun: Localized;
  };
  /** The names of the servers that are this entry already: a non-empty list reads "Added". */
  added: string[];
};

/** The product's list of supported connectors. Ships with the product, so it is read once per visit. */
export const useCatalog = (enabled: boolean) =>
  useQuery<{ entries: CatalogEntry[] }>(
    ['tenant-settings', 'connector-catalog'],
    () => request.get(settings('/connectors/catalog')),
    { enabled, retry: false, staleTime: 30_000, refetchOnWindowFocus: false },
  );

export type DiscoverCheck = {
  id: 'public' | 'mcp' | 'auth' | 'tools';
  /** `null`: not applicable, or skipped because an earlier line failed. */
  ok: boolean | null;
  code?: string;
  detail?: string;
};

export type DiscoverAuth = {
  kind: 'none' | 'key' | 'oauth_dcr' | 'oauth_app' | 'unknown';
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
};

export type DiscoverTool = {
  name: string;
  title?: string;
  description?: string;
  /** The server's own read-only hint: `null` when it gives none. */
  readOnly: boolean | null;
};

export type Gate = 'free' | 'asks';

export type Discovery = {
  ok: boolean;
  host: string;
  checks: DiscoverCheck[];
  auth: DiscoverAuth;
  server: { name?: string; title?: string; version?: string };
  /** `null` when the server lists its tools only after a sign-in. */
  tools: DiscoverTool[] | null;
  proposal: Record<string, Gate>;
  logo: { type: string; base64: string } | null;
};

export type DiscoverBody = { url: string; key?: string; header?: string; scheme?: string };

/** Probes an address. A failed probe is an answer (`ok: false` with its lines), never an error; the key is for this one call. */
export const useDiscover = () =>
  useSecretCall<DiscoverBody, Discovery>((body) =>
    request.post(settings('/connectors/discover'), body),
  );

/** What a list of tools looks like to the service's own sorting of them (read verbs and read-only hints), by tool name. */
export const useProposal = () =>
  useMutation<
    { proposal: Record<string, Gate> },
    unknown,
    { tools: Array<{ name: string; readOnly: boolean | null }> }
  >((body) => request.post(settings('/connectors/proposal'), body));

/** The one more apply of a custom OAuth connector whose tools could only be listed after the sign-in. */
export function useClassify() {
  const client = useQueryClient();
  return useMutation<
    ChangeResult,
    unknown,
    { server: string; readTools: string[]; expectedRevision: string }
  >(
    ({ server, ...body }) =>
      request.post(settings(`/connectors/${encodeURIComponent(server)}/classify`), body),
    { onSuccess: () => client.invalidateQueries(['tenant-settings']) },
  );
}

export type CheckAnswer = {
  ok: boolean;
  state: 'connected' | 'needs_sign_in' | 'error';
  code?: string;
  reason?: string;
  tools: DiscoverTool[];
  call?: { ok: boolean; count?: number };
};

/**
 * The head's own check, as the signed-in person over the head's own connection: the state, the tools and, when `tool` runs freely, that
 * one call. The head records the outcome with the service, so the row reads it back from the state.
 */
export function useCheckConnector() {
  const client = useQueryClient();
  return useMutation<
    CheckAnswer,
    unknown,
    {
      server: string;
      tool?: string;
      arguments?: Record<string, unknown>;
      otherwise?: CatalogEntry['check']['otherwise'];
    }
  >(
    ({ server, ...body }) =>
      request.post(head(`/connectors/${encodeURIComponent(server)}/check`), body),
    {
      // The row reads the recorded outcome back from the state: the Settings one, or the person's own on the Connections page.
      onSettled: () =>
        Promise.all([
          client.invalidateQueries(['tenant-settings', 'state']),
          client.invalidateQueries(['tenant-settings', 'connections']),
        ]),
    },
  );
}

export type DatabaseCheckAnswer = {
  ok: boolean;
  tools?: number;
  call?: { ok: boolean; count?: number };
  /** Our code for what went wrong (`auth`, `unreachable`, `tls`, ...); `reason` is its sentence in English. */
  code?: string;
  reason?: string;
};

/**
 * The PostgreSQL wizard's check of a connection before it is saved: the head starts the connector's own launcher with the connection,
 * asks the database server for its tools and for one read, and answers a verdict and counts. The connection is the one secret here: it goes in the
 * body of one POST, is held by the request alone and is never in an answer.
 */
export const useDatabaseCheck = () =>
  useSecretCall<{ connection: string; readOnly: boolean }, DatabaseCheckAnswer>((body) =>
    request.post(head('/connectors/postgres/test'), body),
  );

/** A server's icon as the page draws it: a data URL, or `null` when there is none or it is not a picture. */
export function logoSrc(logo: Discovery['logo']): string | null {
  if (!logo || !/^image\/[a-z0-9.+-]+$/i.test(logo.type) || logo.base64 === '') return null;
  return `data:${logo.type};base64,${logo.base64}`;
}
