/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The reads of a conversation's agents and the SSE connection that feeds one run's live state (LOR-334, LOR-597,
 * LOR-711, LOR-713 to LOR-715): the runs asked for in ONE conversation (`useConversationRunsIndex`), the per
 * conversation counts the sidebar marks come from (`useRunCountsIndex`), and the run stream.
 *
 * Nothing here lists every run of the person: a conversation shows its own agents and no others, and the
 * sidebar shows a number per conversation. Both reads are the dispatch layer's own index, behind the head's
 * `GET /api/tenant/runs?conversationId=` and `GET /api/tenant/runs/counts`.
 */
import { useContext, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { SSE } from 'sse.js';
import type { SSEvent } from 'sse.js';
import { Constants, QueryKeys } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
// Not `useAuthContext`: that helper throws outside an AuthProvider, which is its documented
// contract and is satisfied by every real render, but an upstream unit test that mounts one
// message component in isolation (HoverActions.streaming.spec.tsx) has no provider, and a
// fork patch must not be the reason upstream's own suite goes red (LOR-403's `test` job is
// what caught this). Reading the context directly yields the identical value with a provider
// and no token without one, and both consumers here already switch themselves off on that.
import { AuthContext } from '~/hooks/AuthContext';
import { onSseClosed } from '~/utils/sseClosed';
import { logger } from '~/utils';

export type TenantRunWaitKind = 'question' | 'gate' | 'handoff' | 'password' | 'plan' | 'ask';

/** The gate a run holds, as the head may treat it (LOR-598). `headResolvable`: a choice or
 * a handoff with options, or the agent's plan or own question (LOR-1117, drawn from the gate's own form); a password is typed in its own card (`Chat/Asks`). */
export interface TenantRunGate {
  id: string;
  kind: 'gate' | 'handoff' | 'password' | 'plan' | 'ask';
  options: string[] | null;
  headResolvable?: boolean;
}

export interface TenantRunWaitingOn {
  question: string;
  options: string[] | null;
  askedAt: string;
  /** What kind of answer it asks for; absent on a dispatch older than LOR-598, which only had questions. */
  kind?: TenantRunWaitKind;
  /** The question to answer with `POST /api/tenant/runs/:id/answer`; null for a gate alone. */
  questionId?: string | null;
  gate?: TenantRunGate | null;
}

export interface TenantRunSummary {
  identifier: string;
  kind: string;
  repo: string | null;
  subject: string | null;
  state: string;
  waitingOn: TenantRunWaitingOn | null;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  branch?: string | null;
  /** What the run has used so far, or in all once it ended; `costUsd` is null when the agent does not say. */
  usage?: TenantRunUsageSummary | null;
  /** What a run still going has reported so far (LOR-724): null once it ended (its `usage` is then the answer) or when
   * the agent has said nothing yet. `costUsd` is null when the agent does not report a cost. */
  liveUsage?: TenantRunUsageSummary | null;
  /** The conversation the run reports into (the push deep link opens it). */
  conversationId?: string | null;
  /** The run's final report, once it ended recently. */
  report?: string | null;
  /** When the person opened a run that ended, and when they cleared it (LOR-675). The dispatch layer keeps
   * both on the run, so they are the same on every device; either takes an ended run off the chips. */
  seenAt?: string | null;
  dismissedAt?: string | null;
  /** The artifacts the run published through its own channel (LOR-731), oldest first. */
  artifacts?: TenantRunArtifact[];
  /** The pull request the run opened (LOR-1051): its number and address, from the run's own record. */
  pullRequest?: { number?: number | null; url: string } | null;
}

export interface TenantRunArtifact {
  slug: string;
  title: string;
  at: string;
}

export interface TenantRunUsageSummary {
  costUsd?: number | null;
  [key: string]: unknown;
}

/** One conversation's agents, as the dispatch layer counts them (`GET /api/tenant/runs/counts`): how many are
 * going, how many of those wait on the person, how many ended and were not opened or cleared yet. The list is in
 * attention order: a conversation with a waiting agent first, then the ones with agents going, then the rest. */
export interface TenantRunCounts {
  conversationId: string;
  live: number;
  waiting: number;
  unseenEnded: number;
}

/** Own cache keys, not `QueryKeys`: nothing else invalidates these, so they do not belong in the shared enum
 * upstream owns. `RUNS_QUERY_KEY` is the prefix of both, so one invalidation of it refreshes every read, and the
 * inbox hook and the dispatch tool-call sync do exactly that the moment a run is known to exist or to have changed. */
export const RUNS_QUERY_KEY = ['tenant-runs'] as const;
export const RUNS_COUNTS_KEY = [...RUNS_QUERY_KEY, 'counts'] as const;
export const RUNS_CONVERSATION_KEY = [...RUNS_QUERY_KEY, 'conversation'] as const;
export const runsOfConversationKey = (conversationId: string) =>
  [...RUNS_CONVERSATION_KEY, conversationId] as const;

/** While any run is going or waiting, a read is the live view; idle, it only has to notice a run nothing else
 * told it about. */
const RUNS_POLL_LIVE_MS = 3_000;
const RUNS_POLL_IDLE_MS = 10_000;
const LIVE_STATES: Record<string, true> = { starting: true, running: true };

export const isLiveRun = (run: Pick<TenantRunSummary, 'state' | 'waitingOn'>) =>
  LIVE_STATES[run.state] === true || run.waitingOn != null;

/** The conversation ids the head's route accepts: a UUID. `new` and a conversation not saved yet have no agents. */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const hasAgentsScope = (
  conversationId: string | null | undefined,
): conversationId is string =>
  typeof conversationId === 'string' &&
  conversationId !== Constants.NEW_CONVO &&
  CONVERSATION_ID.test(conversationId);

/** The scope of the runs that were started from outside the chat (the command line) and report into no conversation
 * (LOR-671): their push opens `/c/new?task=<run>`, so the panel on a new chat reads these and only these. */
export const NO_CONVERSATION = 'none';

/** The runs of one conversation. The head's route already answers only that conversation's agents; a row that
 * does not name it is dropped here as well, so a conversation never shows an agent that is not its own, whatever
 * an older dispatch or a stale answer carried. `NO_CONVERSATION` reads the person's runs and keeps those that
 * report into none. */
export async function fetchConversationRuns(
  token: string,
  conversationId: string,
): Promise<TenantRunSummary[]> {
  const orphans = conversationId === NO_CONVERSATION;
  const response = await fetch(
    orphans
      ? '/api/tenant/runs'
      : `/api/tenant/runs?conversationId=${encodeURIComponent(conversationId)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!response.ok) {
    throw new Error(`tenant runs list answered ${response.status}`);
  }
  const rows = (await response.json()) as TenantRunSummary[];
  if (!Array.isArray(rows)) {
    return [];
  }
  const own = conversationId.toLowerCase();
  return rows.filter((row) =>
    orphans ? row?.conversationId == null : row?.conversationId?.toLowerCase() === own,
  );
}

export async function fetchRunCounts(token: string): Promise<TenantRunCounts[]> {
  const response = await fetch('/api/tenant/runs/counts', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`tenant run counts answered ${response.status}`);
  }
  return (await response.json()) as TenantRunCounts[];
}

/**
 * Whether this deployment has a dispatch layer (`dispatchEnabled` in `/api/config`, rendered from
 * `features.dispatch`). Read from the startup config's cache without fetching it: the chat only mounts
 * once that config is loaded, and a unit test that mounts one message has none, which reads as "off".
 * The key is `startupConfigKey(true)` spelled out, so this file does not import the data-provider barrel.
 */
export function useDispatchEnabled(): boolean {
  const { data } = useQuery<TStartupConfig>([QueryKeys.startupConfig, true, 'default'], {
    enabled: false,
  });
  return data?.dispatchEnabled === true;
}

/** The runs of one conversation, polled: cheap (loopback, read-only). Enabled by having a token (a message only
 * ever renders once the chat itself is authenticated), a dispatch layer behind the head and a conversation that
 * is saved: a tenant with none never asks, so nothing polls a route with nothing behind it. */
export function useConversationRunsIndex(conversationId: string | null | undefined) {
  const token = useContext(AuthContext)?.token;
  const dispatchEnabled = useDispatchEnabled();
  const orphans = conversationId === NO_CONVERSATION;
  const scoped = orphans || hasAgentsScope(conversationId);
  const scope = scoped ? (conversationId ?? '') : '';
  return useQuery<TenantRunSummary[]>(
    runsOfConversationKey(scope),
    () => fetchConversationRuns(token ?? '', scope),
    {
      enabled: !!token && dispatchEnabled && scoped,
      refetchInterval: (data) => (data?.some(isLiveRun) ? RUNS_POLL_LIVE_MS : RUNS_POLL_IDLE_MS),
      refetchOnWindowFocus: false,
      retry: false,
      staleTime: RUNS_POLL_LIVE_MS,
    },
  );
}

/** The per conversation counts, polled the same way: 3s while any conversation has an agent going, 10s idle. One
 * request serves the whole sidebar. `select` lets a row read its own conversation and re-render only when that
 * changes. */
export function useRunCountsIndex<T = TenantRunCounts[]>(
  select?: (counts: TenantRunCounts[]) => T,
) {
  const token = useContext(AuthContext)?.token;
  const dispatchEnabled = useDispatchEnabled();
  return useQuery<TenantRunCounts[], Error, T>(RUNS_COUNTS_KEY, () => fetchRunCounts(token ?? ''), {
    enabled: !!token && dispatchEnabled,
    // The raw list, not the selected value: a row's `select` returns one conversation's counts.
    refetchInterval: (_selected, query) =>
      query.state.data?.some((c) => c.live > 0) ? RUNS_POLL_LIVE_MS : RUNS_POLL_IDLE_MS,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: RUNS_POLL_LIVE_MS,
    select,
  });
}

export type TenantRunLiveStatus =
  | 'connecting'
  | 'live'
  | 'waiting'
  | 'finished'
  | 'failed'
  | 'lost'
  | 'reconnecting'
  | 'unknown';

/** One row of a run's live log, from the worker's typed events (LOR-609): a tool call is ONE row that
 * changes from running to done, not a line per change. */
export type TenantRunRow =
  | {
      id: string;
      type: 'tool';
      title: string;
      toolKind: string;
      status: 'pending' | 'in_progress' | 'completed' | 'failed';
      output: string | null;
    }
  | { id: string; type: 'message'; text: string; final: boolean }
  | { id: string; type: 'permission'; title: string; status: string; outcome: string | null }
  | { id: string; type: 'info' | 'error'; text: string };

export interface TenantRunPlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** What the run has used: the context window (`used` of `size`) and what it cost so far. */
export interface TenantRunUsage {
  used: number | null;
  size: number | null;
  costUsd: number | null;
}

export interface TenantRunStreamState {
  status: TenantRunLiveStatus;
  lines: string[];
  /** The log as rows. Empty for a run that predates the typed events: the lines are drawn instead. */
  rows: TenantRunRow[];
  plan: TenantRunPlanEntry[];
  usage: TenantRunUsage | null;
  waitingOn: TenantRunWaitingOn | null;
  exitCode: number | null;
  report: string | null;
}

const RETRY_MS = 3_000;

/** The dispatch layer's own truth for "still going": `LIVE_STATES` in
 * the dispatch script. Matching it by inversion rather than enumerating every
 * terminal name is what survives a state dispatch renames or adds (measured: a finished task
 * run reads `state: "done"`, not `"finished"`, once the pickup loop has closed it out). */
const LIVE_RAW_STATES: Record<string, true> = { starting: true, running: true };

function deriveStatus(rawState: string, waitingOn: TenantRunWaitingOn | null): TenantRunLiveStatus {
  if (waitingOn) {
    return 'waiting';
  }
  if (LIVE_RAW_STATES[rawState]) {
    return 'live';
  }
  if (rawState === 'failed') {
    return 'failed';
  }
  if (rawState === 'stale') {
    return 'lost';
  }
  // Every other terminal name dispatch uses ("finished", "done", "removed", ...) reads as a
  // successful close: `exitCode` still carries a non-zero failure if there was one.
  return 'finished';
}

/**
 * The run's own output, tailed from the start and followed live: `GET
 * /api/tenant/runs/:identifier/stream` (api/server/routes/tenantRuns.js). Read-only, and this
 * hook never sends anything back down that connection - answering a run goes through
 * `useTenantRunActions`, not through the log.
 */
export function useTenantRunStream(identifier: string | null): TenantRunStreamState {
  const token = useContext(AuthContext)?.token;
  const [state, setState] = useState<TenantRunStreamState>({
    status: 'connecting',
    lines: [],
    rows: [],
    plan: [],
    usage: null,
    waitingOn: null,
    exitCode: null,
    report: null,
  });
  /** Read inside the effect without re-running it on every batch: the effect owns the
   * connection lifecycle, the lines array is fine as a ref for that purpose. */
  const linesRef = useRef<string[]>([]);

  useEffect(() => {
    linesRef.current = [];
    setState({
      status: 'connecting',
      lines: [],
      rows: [],
      plan: [],
      usage: null,
      waitingOn: null,
      exitCode: null,
      report: null,
    });
    if (!identifier || !token) {
      return;
    }

    let sse: SSE | null = null;
    let retry: number | undefined;
    let closed = false;

    const connect = () => {
      if (closed) {
        return;
      }
      let receivedFirstBatch = false;
      sse = new SSE(`/api/tenant/runs/${encodeURIComponent(identifier)}/stream`, {
        headers: { Authorization: `Bearer ${token}` },
        method: 'GET',
      });

      sse.addEventListener('lines', (e: MessageEvent) => {
        let data: { lines?: string[] } | null = null;
        try {
          data = JSON.parse(e.data) as { lines?: string[] };
        } catch (error) {
          logger.error('TenantRunPanel', 'unparseable lines event', error);
          return;
        }
        const incoming = data?.lines ?? [];
        // The server always answers a fresh connection with the full scrollback from the
        // start, so the first batch on THIS connection replaces rather than appends: that is
        // what makes a reconnect self-heal instead of duplicating the whole history.
        linesRef.current = receivedFirstBatch ? [...linesRef.current, ...incoming] : incoming;
        receivedFirstBatch = true;
        const snapshot = linesRef.current;
        setState((prev) => ({ ...prev, lines: snapshot }));
      });

      // The whole log as rows, each time it changes: a row that was running is replaced by the same
      // row done, so nothing is appended and a reconnect needs no special case.
      sse.addEventListener('rows', (e: MessageEvent) => {
        let data: {
          rows?: TenantRunRow[];
          plan?: TenantRunPlanEntry[] | null;
          usage?: TenantRunUsage | null;
        } | null = null;
        try {
          data = JSON.parse(e.data);
        } catch (error) {
          logger.error('TenantRunPanel', 'unparseable rows event', error);
          return;
        }
        setState((prev) => ({
          ...prev,
          rows: data?.rows ?? [],
          plan: data?.plan ?? [],
          usage: data?.usage ?? null,
        }));
      });

      sse.addEventListener('state', (e: MessageEvent) => {
        let data: {
          state?: string;
          waitingOn?: TenantRunWaitingOn | null;
          exitCode?: number | null;
          report?: string | null;
        } | null = null;
        try {
          data = JSON.parse(e.data);
        } catch (error) {
          logger.error('TenantRunPanel', 'unparseable state event', error);
          return;
        }
        setState((prev) => ({
          ...prev,
          status: deriveStatus(data?.state ?? '', data?.waitingOn ?? null),
          waitingOn: data?.waitingOn ?? null,
          exitCode: data?.exitCode ?? null,
          report: data?.report ?? null,
        }));
      });

      sse.addEventListener('end', () => {
        closed = true;
        sse?.close();
      });

      // Once per stream: an `error` or an `abort` is followed by the close `onSseClosed` reports too. A run that ended sent
      // `end` first (`closed`), so a close without it is the head ending the stream on purpose (an update's drain, LOR-963):
      // the fresh connection answers with the whole log from the start and replaces what is shown.
      const current = sse;
      const reconnect = (e?: SSEvent) => {
        if (closed || sse !== current) {
          return;
        }
        const responseCode = e?.responseCode;
        if (responseCode === 404 || responseCode === 400) {
          // The run stopped being a run this route recognises (reaped, or never existed): no
          // amount of retrying fixes that, so stop rather than loop against a permanent no.
          closed = true;
          setState((prev) => ({ ...prev, status: 'unknown' }));
          sse?.close();
          return;
        }
        setState((prev) => ({ ...prev, status: 'reconnecting' }));
        sse = null;
        current.close();
        retry = window.setTimeout(connect, RETRY_MS);
      };
      sse.addEventListener('error', reconnect);
      sse.addEventListener('abort', reconnect);
      onSseClosed(sse, reconnect);
      sse.stream();
    };

    connect();

    return () => {
      closed = true;
      window.clearTimeout(retry);
      sse?.close();
    };
  }, [identifier, token]);

  return state;
}
