/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The agents the signed-in person made for themselves, over `/api/tenant/agents`. A sheet is kept by the page while it is
 * filled in; a save puts it in the person's one draft on the head and publishes that draft, so nothing half made is ever
 * an agent. Nothing here is asked for unless the config says `ownAgents`.
 */
import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, QueryKeys, request } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import type { VeraAnswerStyle, VeraLook } from '../Vera';

export type AgentLevel = 'read' | 'prepare' | 'write';

export type AgentConnector = { server: string; level: AgentLevel };

/** What a person chooses on a sheet. */
export type AgentFields = {
  name: string;
  look: VeraLook;
  answer: VeraAnswerStyle;
  instructions: string;
  model: string | null;
  connectors: AgentConnector[];
};

export type OwnAgent = AgentFields & {
  id: string;
  updatedAt: string;
  /** The connectors it was given and cannot use now; `signIn` where signing in again brings one back. */
  lost?: { server: string; label: string; notice: string; signIn?: boolean }[];
};

export type ConnectorOption = {
  server: string;
  label: string;
  logo: string;
  mine: boolean;
  /** The levels it can be given now, and why each other one is missing. */
  levels: AgentLevel[];
  missing: Partial<Record<AgentLevel, string>>;
};

export type AgentOptions = {
  connectors: ConnectorOption[];
  limits: {
    agents: number;
    connectors: number;
    name: number;
    description: number;
    instructions: number;
  };
};

/** What the move from the old builder has to tell the person: what came without something, what is gone, what waits. */
export type ImportedNotice = {
  /** Their old agents that are theirs now, with what each one lost (`connector:<name>` for a service). */
  came: { name: string; lost: string[] }[];
  /** Somebody else's old agents that are not theirs to use any longer. */
  shared: { name: string; by?: string }[];
  /** Their old agents there was no room for. */
  waiting: { id: string; name: string }[];
  /** How many agents a person may have. */
  limit: number;
};

/** Why the head would not: `field` names the field of the sheet where the code does not say it. */
export type AgentRefusal = { code?: string; field?: string };

export const OWN_AGENTS_KEY = ['tenant', 'agents'] as const;

const url = (path = '') => `${apiBaseUrl()}/api/tenant/agents${path}`;

export function useOwnAgentsQuery(enabled: boolean) {
  return useQuery<{ agents: OwnAgent[]; imported?: ImportedNotice }>(
    OWN_AGENTS_KEY,
    () => request.get(url()),
    {
      enabled,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );
}

export function useAgentOptionsQuery() {
  return useQuery<AgentOptions>(
    [...OWN_AGENTS_KEY, 'options'],
    () => request.get(url('/options')),
    {
      refetchOnWindowFocus: false,
      retry: false,
      staleTime: 60_000,
    },
  );
}

/** A copy of the agent `id` as the head names it, to fill a new sheet with. */
export const copyOwnAgent = (id: string): Promise<{ draft: OwnAgent; dropped: string[] }> =>
  request.post(url('/draft'), { from: id });

export function useAgentCopyQuery(id: string | null) {
  return useQuery(
    [...OWN_AGENTS_KEY, 'copy', id],
    () => copyOwnAgent(id as string),
    /* It writes the person's draft: asked once for each opening of the sheet, and never again on its own. */
    {
      enabled: id != null,
      cacheTime: 0,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );
}

/**
 * For each connector Vera turned on, the level she chose and the person's own words that asked for it. `needsWrite` where
 * acting by itself would take "write", which she did not give; `level` is null where that left the connector off.
 */
export type AskedConnectors = Record<
  string,
  { level: AgentLevel | null; words: string; needsWrite?: boolean }
>;

/** A sheet prepared from one sentence; `failed` where it could not be, and holds the sentence as its instructions. */
export type PreparedSheet = { sheet: AgentFields; asked: AskedConnectors; failed?: boolean };

/** Has a sheet prepared from `sentence`; nothing is created or written. Aborting `signal` stops it. */
export const prepareOwnAgent = (sentence: string, signal: AbortSignal): Promise<PreparedSheet> =>
  request.post(url('/draft'), { sentence }, { signal });

/**
 * Publishes the sheet as the saved agent it was made of, or as a new one. Every request names the draft this sheet made, and
 * an edit the version it started from, so that a sheet never writes over another's work. Answers the agent and the
 * connectors the head left out because the person no longer reaches them.
 */
export async function saveOwnAgent(
  of: { id: string; version: string } | undefined,
  fields: AgentFields,
): Promise<{ agent: OwnAgent; dropped: string[] }> {
  const made: { draft: { id: string } } = await request.post(
    url('/draft'),
    of ? { edit: of.id, version: of.version } : { empty: true },
  );
  const draft = made.draft.id;
  const changed: { dropped: string[] } = await request.put(url('/draft'), { ...fields, draft });
  const saved: { agent: OwnAgent; dropped: string[] } = await request.post(url('/draft/save'), {
    draft,
  });
  return { agent: saved.agent, dropped: [...new Set([...changed.dropped, ...saved.dropped])] };
}

export const deleteOwnAgent = (id: string): Promise<{ ok: boolean }> =>
  request.delete(url(`/${encodeURIComponent(id)}`));

/** Brings over the waiting old agent `id`. */
export const importOwnAgent = (id: string): Promise<{ agent: OwnAgent }> =>
  request.post(url(`/import/${encodeURIComponent(id)}`), {});

/** `notice`: what changed has been read; `waiting`: the old agents that wait are left as they are. */
export const dismissImported = (what: 'notice' | 'waiting'): Promise<{ ok: boolean }> =>
  request.delete(url(`/import/${what}`));

/** The draft a trial runs on, its conversation where it has one, and the connectors left out of it. */
export type OwnTrial = { draft: string; trial?: string; dropped: string[] };

/**
 * Puts the sheet as it is now in the draft the trial runs on: the one tried last (`draft`), else a new one of the agent
 * `edit`, or empty. The saved agent is not touched.
 */
export const prepareOwnTrial = (
  fields: AgentFields,
  { draft, edit }: { draft?: string; edit?: string },
): Promise<OwnTrial> =>
  request.put(url('/trial'), { ...fields, ...(draft && { draft }), ...(edit && { edit }) });

/** Ends the trial on the draft `draft`: its chat and the draft are gone. */
export const discardOwnTrial = (draft: string): Promise<{ ok: boolean }> =>
  request.deleteWithOptions(url('/trial'), { data: { draft } });

/**
 * Reads again everything that lists the person's agents: their records, the specs of the config (the picker, projects) and
 * the agents catalog (schedules, mentions), so one just saved can be talked to at once.
 */
export const refreshOwnAgents = (client: QueryClient): Promise<unknown> =>
  Promise.all([
    client.invalidateQueries(OWN_AGENTS_KEY, { exact: true }),
    client.invalidateQueries([QueryKeys.startupConfig]),
    client.invalidateQueries([QueryKeys.agents]),
  ]);
