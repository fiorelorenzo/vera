/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The data layer of a conversation's coding agents (LOR-596, LOR-598, LOR-711, LOR-713 to LOR-715): the runs
 * asked for in THIS conversation, live, with what each waits on, the per conversation counts the sidebar marks
 * come from, and the three things the person can do about a run from the head. It is UI-free: the chips, the
 * launch card and the panel read it, and nothing here draws.
 *
 * Reactive, not polled into staleness. Every read is under `RUNS_QUERY_KEY` and three things refetch them the
 * moment they know they are out of date:
 *   - a tool result of the `dispatch` server arriving in a conversation (`useTenantRunsSync`): a run
 *     exists, or its state changed, from the instant the model's call returns;
 *   - any inbox event (`useTenantInbox`): the run's own start, milestone and finish lines are posted
 *     by the host as it works, and a `runs` event says the person's list changed on another device;
 *   - the query's own interval, 3s while any run is going or waiting, 10s otherwise.
 *
 * What the person has already dealt with is not remembered here but on the run itself, by the dispatch
 * layer, per person (LOR-675): an ended run they opened (`seenAt`) or cleared (`dismissedAt`) is
 * dropped from `recent`, on every device, as soon as the `runs` event reaches it. An ended run nobody
 * opened stays for a week (`RECENT_WINDOW_MS`), so a result is never lost silently.
 *
 * Answers go through the head's own routes (`api/server/routes/tenantRuns.js`), never through the
 * model. A tap carries an idempotency key, kept until it succeeds, so a request that timed out on
 * the way back is retried as the same answer and not a second one.
 */
import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ContentTypes, QueryKeys } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
// The context itself, not `useAuthContext`: see `useTenantRunPanel.ts`.
import { AuthContext } from '~/hooks/AuthContext';
import { noteAnsweredHere } from '~/hooks/answeredHere';
import {
  RUNS_COUNTS_KEY,
  RUNS_QUERY_KEY,
  runsOfConversationKey,
  isLiveRun,
  useConversationRunsIndex,
  useRunCountsIndex,
  type TenantRunCounts,
  type TenantRunArtifact,
  type TenantRunSummary,
  type TenantRunUsageSummary,
  type TenantRunWaitingOn,
} from '~/hooks/useTenantRunPanel';

export type TenantRunStatus = 'running' | 'waiting' | 'finished' | 'failed' | 'stopped';

/** What an assignment is: work on a Linear issue, a one-line job on a repo, or a research that needs no repo. */
export type TenantRunKind = 'issue' | 'task' | 'research';

/** The kind a dispatch record names, `issue` for one an older dispatch did not name or this build does not know. */
export const runKindOf = (kind: unknown): TenantRunKind =>
  kind === 'task' || kind === 'research' ? kind : 'issue';

export interface TenantRun {
  identifier: string;
  kind: TenantRunKind;
  repo: string | null;
  /** The issue title or the task's own line. */
  subject: string | null;
  status: TenantRunStatus;
  waitingOn: TenantRunWaitingOn | null;
  /** The final report, once the run ended recently. */
  report: string | null;
  /** The conversation the run reports into: the push deep link is `/c/<id>?task=<identifier>`. */
  conversationId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  exitCode: number | null;
  branch: string | null;
  /** The pull request the run opened, when its record has one (the address, never a state: that is read on demand). */
  prUrl?: string | null;
  /** What the run has used, with `costUsd` when the agent says. */
  usage: TenantRunUsageSummary | null;
  /** What it has reported so far while it still runs (`costUsd` null when the agent reports no cost), else null. */
  liveUsage: TenantRunUsageSummary | null;
  /** The run was opened or cleared already. Only ever true for the run `useConversationRuns` was asked to hold
   * (the one on screen): every other cleared run is not listed at all. */
  seen: boolean;
  /** What the run published through its own channel, as links to the Artifacts page. */
  artifacts?: TenantRunArtifact[];
}

/** An ended run nobody opened or cleared stays listed this long, newest first, at most `RECENT_MAX`. The
 * dispatch layer keeps a finished run's report for the same time (`REPORT_RECENT_MS`): keep the two equal. */
const RECENT_WINDOW_MS = 7 * 24 * 3600_000;
const RECENT_MAX = 20;
const SCREEN_PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The exit code of a run that was cancelled (`exitCodeOf("cancelled")` in `packages/harness/run-events.mjs`): the person stopped it, or the
 * service did. It is "stopped", never "failed": nothing went wrong. */
export const CANCELLED_EXIT_CODE = 130;

/** The tray's status of a run, from dispatch's own state. A state the list does not know reads as
 * a successful close, as the panel's `deriveStatus` does: `exitCode` still carries a failure. */
export function deriveRunStatus(run: TenantRunSummary): TenantRunStatus {
  if (run.waitingOn) {
    return 'waiting';
  }
  if (run.state === 'starting' || run.state === 'running') {
    return 'running';
  }
  if (run.exitCode === CANCELLED_EXIT_CODE || run.state === 'stale') {
    return 'stopped';
  }
  if (run.state === 'failed' || (run.exitCode != null && run.exitCode !== 0)) {
    return 'failed';
  }
  return 'finished';
}

export function toTenantRun(run: TenantRunSummary): TenantRun {
  return {
    identifier: run.identifier,
    kind: runKindOf(run.kind),
    repo: run.repo ?? null,
    subject: run.subject ?? null,
    status: deriveRunStatus(run),
    waitingOn: run.waitingOn ?? null,
    report: run.report ?? null,
    conversationId: run.conversationId ?? null,
    startedAt: run.startedAt ?? null,
    endedAt: run.finishedAt ?? null,
    exitCode: run.exitCode ?? null,
    branch: run.branch ?? null,
    prUrl: run.pullRequest?.url ?? null,
    usage: run.usage ?? null,
    liveUsage: run.liveUsage ?? null,
    seen: Boolean(run.seenAt || run.dismissedAt),
    ...(run.artifacts?.length ? { artifacts: run.artifacts } : {}),
  };
}

const atOf = (iso: string | null) => Date.parse(iso ?? '') || 0;

/** Splits the runs into what is going or waiting (a waiting run first) and what ended and the person has not
 * dealt with. `held` is the run on screen: it stays in `recent` (with `seen: true` once cleared) so its detail
 * does not vanish under the reader the moment it is marked seen. Pure, so the grouping is testable without a
 * render. */
export function groupRuns(
  summaries: TenantRunSummary[] | undefined,
  now = Date.now(),
  held: string | null = null,
) {
  const runs = (summaries ?? []).map(toTenantRun);
  const heldKey = held?.toLowerCase() ?? null;
  const live = runs
    .filter((r) => r.status === 'running' || r.status === 'waiting')
    .sort(
      (a, b) =>
        Number(b.status === 'waiting') - Number(a.status === 'waiting') ||
        atOf(b.startedAt) - atOf(a.startedAt),
    );
  const ended = runs
    .filter((r) => r.status !== 'running' && r.status !== 'waiting')
    .sort((a, b) => atOf(b.endedAt ?? b.startedAt) - atOf(a.endedAt ?? a.startedAt));
  const recent = ended
    .filter((r) => !r.seen && now - atOf(r.endedAt ?? r.startedAt) <= RECENT_WINDOW_MS)
    .slice(0, RECENT_MAX);
  const onScreen = ended.find((r) => r.identifier.toLowerCase() === heldKey);
  if (onScreen && !recent.includes(onScreen)) {
    recent.push(onScreen);
  }
  // The chips' order: what waits on the person first, then what runs, then what ended unopened.
  return {
    runs,
    live,
    waiting: live.filter((r) => r.status === 'waiting'),
    recent,
    chips: [...live, ...recent],
  };
}

/** A cached run the person has neither opened nor cleared. */
const isNewSummary = (run: TenantRunSummary) => !run.seenAt && !run.dismissedAt;

/** Why a `/seen` or `/dismiss` that the run no longer needs is not an error: the run is gone, or not this
 * person's, or still going. */
const NOTHING_TO_CLEAR: Record<string, true> = { 'not-found': true, live: true };

/** The runs of ONE conversation, live and recent, and what the person can do about a run that ended: open it
 * (`markRunSeen`) or clear it (`dismissRun`). Each updates the list at once and tells every other device through
 * the head (`runs` event on the inbox stream). A run of another conversation is never here: the list is the
 * dispatch layer's own read of this conversation. */
export function useConversationRuns(
  conversationId: string | null | undefined,
  held: string | null = null,
) {
  const token = useContext(AuthContext)?.token ?? '';
  const queryClient = useQueryClient();
  const { data, isLoading, isError, isFetching, refetch } =
    useConversationRunsIndex(conversationId);
  const grouped = useMemo(() => groupRuns(data, Date.now(), held), [data, held]);
  /** Runs already sent as seen from here, so an effect that fires twice posts once. */
  const sent = useRef(new Set<string>());
  const listKey = runsOfConversationKey(conversationId ?? '');

  /** Marks the run in the cached list before the head answers, so the chips react to the tap, not to the round
   * trip. A failure refetches the truth. */
  const markCached = useCallback(
    (field: 'seenAt' | 'dismissedAt', matches: (run: TenantRunSummary) => boolean) => {
      const at = new Date().toISOString();
      queryClient.setQueryData<TenantRunSummary[]>(listKey, (list) =>
        list?.map((run) => (matches(run) ? { ...run, [field]: at } : run)),
      );
    },
    // `listKey` is rebuilt from the id each render; the id is what the callback depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, conversationId],
  );

  const clear = useCallback(
    async (identifier: string, as: 'seen' | 'dismiss') => {
      const key = identifier.toLowerCase();
      const field = as === 'seen' ? 'seenAt' : 'dismissedAt';
      const cached = queryClient
        .getQueryData<TenantRunSummary[]>(listKey)
        ?.find((run) => run.identifier.toLowerCase() === key);
      if (cached && (isLiveRun(cached) || (as === 'seen' && !isNewSummary(cached)))) {
        return;
      }
      markCached(field, (run) => run.identifier.toLowerCase() === key && !run[field]);
      try {
        await send(token, `/api/tenant/runs/${encodeURIComponent(identifier)}/${as}`, {});
        // The sidebar's mark counts what was not opened: it moves with the answer, not with its next poll.
        void queryClient.invalidateQueries({ queryKey: RUNS_COUNTS_KEY });
      } catch (error) {
        if (error instanceof TenantRunActionError && NOTHING_TO_CLEAR[error.code]) {
          return;
        }
        sent.current.delete(`${as}:${key}`);
        void queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
        throw error;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [token, queryClient, markCached, conversationId],
  );

  const markRunSeen = useCallback(
    async (runId: string) => {
      const key = `seen:${runId.toLowerCase()}`;
      if (sent.current.has(key)) {
        return;
      }
      sent.current.add(key);
      await clear(runId, 'seen');
    },
    [clear],
  );

  const dismissRun = useCallback((runId: string) => clear(runId, 'dismiss'), [clear]);

  return {
    ...grouped,
    isLoading,
    isError,
    /** A list is on its way: the run the person asked for may be in it. */
    isFetching,
    refetch: useCallback(() => void refetch(), [refetch]),
    markRunSeen,
    dismissRun,
  };
}

/** What the sidebar knows of each conversation's agents, in attention order, and a lookup by conversation. */
export function useRunCounts() {
  const { data, isLoading } = useRunCountsIndex();
  const counts = data ?? NO_COUNTS;
  const byConversation = useMemo(
    () => new Map(counts.map((entry) => [entry.conversationId, entry])),
    [counts],
  );
  return { counts, byConversation, isLoading };
}

const NO_COUNTS: TenantRunCounts[] = [];

/** One conversation's counts, or null when it has no agent going and none unopened. A row that reads this
 * re-renders only when its own numbers change (the query's `select` result is compared structurally). */
export function useConversationAgentCounts(
  conversationId: string | null | undefined,
): TenantRunCounts | null {
  const { data } = useRunCountsIndex(
    (all) => all.find((c) => c.conversationId === conversationId) ?? null,
  );
  return data ?? null;
}

const DISPATCH_TOOL = /_mcp_dispatch$/;

/**
 * The ids of the `dispatch` tool calls in a conversation's last messages that already returned.
 * A message that is streaming or paused on an approval carries holes in `content` and parts with
 * no `tool_call` yet, so every level is checked before it is read: this runs inside a query-cache
 * subscriber, where a throw takes down the whole render.
 */
function finishedDispatchCalls(messages: unknown): string[] {
  if (!Array.isArray(messages)) {
    return [];
  }
  const ids: string[] = [];
  for (const message of (messages as Array<TMessage | null | undefined>).slice(-2)) {
    const parts = Array.isArray(message?.content) ? message.content : [];
    for (const part of parts) {
      if (!part || part.type !== ContentTypes.TOOL_CALL) {
        continue;
      }
      const call = part.tool_call as { name?: unknown; id?: unknown; output?: unknown } | undefined;
      if (
        call != null &&
        typeof call === 'object' &&
        typeof call.name === 'string' &&
        DISPATCH_TOOL.test(call.name) &&
        typeof call.id === 'string' &&
        call.output != null
      ) {
        ids.push(call.id);
      }
    }
  }
  return ids;
}

/**
 * Refetches the runs the moment a `dispatch` tool call returns in any conversation (the model
 * starting, answering or messaging a run): the run is known to the head from that result on, not
 * from the next poll. Mount once, with the inbox hook.
 */
export function useTenantRunsSync(isAuthenticated: boolean) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!isAuthenticated) {
      return;
    }
    const seen = new Set<string>();
    return queryClient.getQueryCache().subscribe((event) => {
      const queryKey = event?.query?.queryKey;
      if (queryKey?.[0] !== QueryKeys.messages) {
        return;
      }
      const fresh = finishedDispatchCalls(event.query.state.data).filter((id) => !seen.has(id));
      if (!fresh.length) {
        return;
      }
      fresh.forEach((id) => seen.add(id));
      void queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
    });
  }, [isAuthenticated, queryClient]);
}

/** Why an answer did not land. `code` is the head route's (`stale`: that question is gone,
 * `answered`: somebody already did, `expired`: the worker stopped waiting, `disabled`: the head's
 * gate answers are switched off) or `unreachable` / `unauthorized` when the request itself failed. */
export class TenantRunActionError extends Error {
  code: string;
  status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'TenantRunActionError';
    this.code = code;
    this.status = status;
  }
}

/** What the agent's plan or its own question looks like, as the gate holds it (`POST .../gate/:gateId/form`, LOR-1117): `form` is `{ title, plan }` for a plan and `{ html }` for a question. */
export interface TenantGateForm {
  kind: 'plan' | 'ask';
  question: string;
  form: { title?: string; plan?: string; html?: string };
}

/** The person's answer to the agent's plan (approve it, or say what to change) or to its form (its values, or dismissed). */
export type TenantFormAnswer =
  | { action: 'approve' }
  | { action: 'refine'; feedback: string }
  | { data: Record<string, string | number | boolean | string[]> }
  | { cancel: true };

export type TenantRunAnswer =
  | { questionId: string; optionIndex: number }
  | { questionId: string; answer: string };

function newKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

async function send(token: string, path: string, body: Record<string, unknown>) {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  } catch {
    throw new TenantRunActionError('unreachable', 0, 'the request did not reach the head');
  }
  const json = (await response.json().catch(() => null)) as {
    ok?: boolean;
    code?: string;
    reason?: string;
    profile?: string;
    identifier?: string;
    kind?: string;
    question?: string;
    form?: TenantGateForm['form'];
  } | null;
  if (!response.ok || json?.ok === false) {
    const code = json?.code ?? (response.status === 401 ? 'unauthorized' : 'unreachable');
    throw new TenantRunActionError(
      code,
      response.status,
      json?.reason ?? `answered ${response.status}`,
    );
  }
  return json ?? {};
}

/**
 * What he can do about a run that waits: answer its question (an option of the record by position,
 * or free text), resolve the gate it holds (an option by position, never free text), and open the
 * screen or form a handoff or password gate points at. And about any run of his that is going or did not finish
 * (LOR-1050): stop it, write to it, give it again. Each resolves when it landed and rejects
 * with a `TenantRunActionError`; a success refetches the runs.
 */
export function useTenantRunActions() {
  const token = useContext(AuthContext)?.token ?? '';
  const queryClient = useQueryClient();
  /** One key per distinct tap, kept until it succeeds. */
  const keys = useRef(new Map<string, string>());

  const settle = useCallback(
    async (signature: string, path: string, body: Record<string, unknown>) => {
      const key = keys.current.get(signature) ?? newKey();
      keys.current.set(signature, key);
      const result = await send(token, path, { ...body, idempotencyKey: key });
      keys.current.delete(signature);
      void queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
      return result;
    },
    [token, queryClient],
  );

  const answer = useCallback(
    async (identifier: string, choice: TenantRunAnswer): Promise<void> => {
      const what = 'optionIndex' in choice ? `o${choice.optionIndex}` : `t${choice.answer}`;
      await settle(
        `answer:${identifier}:${choice.questionId}:${what}`,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/answer`,
        choice,
      );
    },
    [settle],
  );

  const resolveGate = useCallback(
    async (identifier: string, gateId: string, optionIndex: number): Promise<void> => {
      await settle(
        `gate:${identifier}:${gateId}:${optionIndex}`,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/gate/${encodeURIComponent(gateId)}`,
        { optionIndex },
      );
      noteAnsweredHere(gateId);
    },
    [settle],
  );

  /** The profile whose screen a worker's handoff opens (LOR-674). There is no address any more: the screen is shown inside the
   * app, in the browser panel's control mode, so the caller opens the panel on this profile (`?browser=<profile>&control=1`). */
  const gateScreenProfile = useCallback(
    async (identifier: string, gateId: string): Promise<string> => {
      const { profile } = await send(
        token,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/gate/${encodeURIComponent(gateId)}/link`,
        {},
      );
      /** The host's own profile names only: the value goes into the app's own address. */
      if (typeof profile !== 'string' || !SCREEN_PROFILE.test(profile)) {
        throw new TenantRunActionError('no-link', 0, 'this gate has no screen to open');
      }
      return profile;
    },
    [token],
  );

  /** What the agent's plan or its own question looks like (LOR-1117): read from the gate on demand, never from the run's list. */
  const gateForm = useCallback(
    async (identifier: string, gateId: string): Promise<TenantGateForm> => {
      const json = await send(
        token,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/gate/${encodeURIComponent(gateId)}/form`,
        {},
      );
      if ((json.kind !== 'plan' && json.kind !== 'ask') || json.form == null) {
        throw new TenantRunActionError('no-form', 0, 'this question carries nothing to show');
      }
      return { kind: json.kind, question: json.question ?? '', form: json.form };
    },
    [token],
  );

  /** The person's answer to the agent's plan or form, through the head's own route, never through the model. One key per distinct answer, kept until it lands. */
  const answerForm = useCallback(
    async (identifier: string, gateId: string, answer: TenantFormAnswer): Promise<void> => {
      await settle(
        `form:${identifier}:${gateId}:${JSON.stringify(answer)}`,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/gate/${encodeURIComponent(gateId)}/answer`,
        { answer },
      );
      noteAnsweredHere(gateId);
    },
    [settle],
  );

  /** A message to one running sub-agent (LOR-1116): the agent's own helper, as its user. */
  const subagentMessage = useCallback(
    async (identifier: string, subagentId: string, text: string): Promise<void> => {
      await settle(
        `subagent-message:${identifier}:${subagentId}:${text}`,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/subagents/${encodeURIComponent(subagentId)}/message`,
        { text },
      );
    },
    [settle],
  );

  /** Stops one running sub-agent; the agent and the others go on. */
  const subagentStop = useCallback(
    async (identifier: string, subagentId: string): Promise<void> => {
      await settle(
        `subagent-stop:${identifier}:${subagentId}`,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/subagents/${encodeURIComponent(subagentId)}/stop`,
        {},
      );
    },
    [settle],
  );

  /** "Ferma l'incarico": the agent ends its turn; the run's list shows it stopped within a few seconds. */
  const stop = useCallback(
    async (identifier: string): Promise<void> => {
      await settle(
        `stop:${identifier}`,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/stop`,
        {},
      );
    },
    [settle],
  );

  /** "Scrivi all'agente": his own note to an agent that is going. A failed send is retried with the same key, so a note is never sent twice. */
  const message = useCallback(
    async (identifier: string, text: string): Promise<void> => {
      await settle(
        `message:${identifier}:${text}`,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/message`,
        { text },
      );
    },
    [settle],
  );

  /** "Riprova": the same request again as a new assignment (an issue keeps its identifier). Resolves to the identifier to open. */
  const retry = useCallback(
    async (identifier: string): Promise<string> => {
      const result = await settle(
        `retry:${identifier}`,
        `/api/tenant/runs/${encodeURIComponent(identifier)}/retry`,
        {},
      );
      return typeof result.identifier === 'string' ? result.identifier : identifier;
    },
    [settle],
  );

  return {
    answer,
    resolveGate,
    gateScreenProfile,
    gateForm,
    answerForm,
    subagentMessage,
    subagentStop,
    stop,
    message,
    retry,
  };
}
