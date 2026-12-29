import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { showingFace } from './voices/pendingFace';
import { useRefreshHead } from './refreshHead';
import { useSecretCall } from './useSecretCall';
import { usePersonalScope } from './personalScope';
import type { ToolCatalog } from './ops';
import type { Service } from './models/kinds';
import type {
  AuditEntry,
  ChangeRequest,
  ChangeResult,
  HistoryEntry,
  Job,
  ModelCatalog,
  ModelCatalogAction,
  SchemaNode,
  SettingsState,
} from './types';
import { limitText } from './limits';

/** Own cache keys, not `QueryKeys`: nothing else invalidates them. */
const KEY = ['tenant-settings'] as const;
const url = (path: string) => `${apiBaseUrl()}/api/tenant/settings${path}`;

/** The service decides; a 4xx is an answer to show, not a failure to retry. */
const retry = (count: number, error: unknown) => {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return count < 1 && (status === undefined || status >= 500);
};

/**
 * Whether this person has a Settings area: the state call answers for a person who holds `settings.read`, and is a 403 for
 * everyone else. The menu entry and the page both wait for this; there is no other check in the head.
 */
export function useSettingsState(enabled: boolean) {
  return useQuery<SettingsState>([...KEY, 'state'], () => request.get(url('/state')), {
    enabled,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });
}

export const useSettingsSchema = (enabled: boolean) =>
  useQuery<SchemaNode>([...KEY, 'schema'], () => request.get(url('/schema')), {
    enabled,
    staleTime: 5 * 60_000,
    retry,
  });

/** The tools each server exposes and what they cost in the eager budget; read only. */
export const useSettingsTools = (enabled: boolean) =>
  useQuery<ToolCatalog>([...KEY, 'tools'], () => request.get(url('/tools')), {
    enabled,
    retry,
    staleTime: 60_000,
  });

export const useSettingsFile = (path: string | undefined) =>
  useQuery<{ path: string; exists: boolean; content: string }>(
    [...KEY, 'file', path],
    () => request.get(url(`/file?path=${encodeURIComponent(path ?? '')}`)),
    { enabled: Boolean(path), retry, staleTime: 0, cacheTime: 0 },
  );

/**
 * A picture of the tenant's `brand/` folder (a voice's logo) as a data URL for an `<img>`, or null while it loads, when there is none
 * or when the file is not there. An `<img>` cannot run a script, which is why an SVG is shown this way and never put into the page.
 */
export function useSettingsImage(path: string | undefined): string | null {
  const { data } = useQuery<{ path: string; exists: boolean; type?: string; base64?: string }>(
    [...KEY, 'image', path],
    () => request.get(url(`/image?path=${encodeURIComponent(path ?? '')}`)),
    { enabled: Boolean(path) && /^brand\//.test(path ?? ''), retry, staleTime: 60_000 },
  );
  return data?.exists && data.type && data.base64
    ? `data:${data.type};base64,${data.base64}`
    : null;
}

export const useSettingsHistory = (enabled: boolean) =>
  useQuery<{ entries: HistoryEntry[] }>(
    [...KEY, 'history'],
    () => request.get(url('/history?limit=100')),
    {
      enabled,
      retry,
    },
  );

export const useSettingsAudit = (enabled: boolean) =>
  useQuery<{ entries: AuditEntry[]; chain: { ok: boolean; brokenAt?: number } }>(
    [...KEY, 'audit'],
    () => request.get(url('/audit?limit=50')),
    { enabled, retry },
  );

const isRunning = (job: Job | undefined) =>
  job === undefined || job.status === 'queued' || job.status === 'running';

/**
 * A job, polled until it ends. A render restarts the head: failed polls are kept quiet and tried again. On the Connections page (the
 * personal scope) it is the person's own change's job, from their own route. Once it ends, what the head serves from the tenant's state
 * (the startup config, the endpoints, the agents) is read again: the head restarted on the new file and the agent sync rewrote the
 * voices, and the chat would otherwise keep the old ones until a reload. A failed job is refreshed too, since it may have
 * stopped after the head restarted.
 */
export function useJob(id: string | null) {
  const personal = usePersonalScope();
  const refreshHead = useRefreshHead();
  const queryClient = useQueryClient();
  const path = personal ? `/connections/jobs/${id}` : `/jobs/${id}`;
  return useQuery<Job>([...KEY, 'job', id], () => request.get(url(path)), {
    enabled: id !== null,
    retry: 20,
    retryDelay: 2000,
    cacheTime: 0,
    refetchInterval: (job) => (isRunning(job) ? 1500 : false),
    onSuccess: (job) => {
      if (isRunning(job)) return;
      void refreshHead();
      // A check after the apply may have put the settings back since the page read them.
      if (job.guard)
        void queryClient.invalidateQueries(KEY, { predicate: (q) => q.queryKey[1] === 'state' });
    },
  });
}

/** Everything the service holds changes with a change, an undo or a credential: refetch it all. */
function useRefresh() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries(KEY);
}

/**
 * The same after a change or an undo. One that restarts nothing (a voice's face, the drawing style) is already what the head serves,
 * so the page reads its config again at once, without waiting for the job that may still be drawing a picture.
 */
function useRefreshApplied() {
  const refresh = useRefresh();
  const refreshHead = useRefreshHead();
  return (result: ChangeResult) => {
    void refresh();
    if (result.restart === 'live') void refreshHead();
  };
}

/**
 * Applies a change. A change may carry a credential (`credentials[].value`: a provider's key, a connector's key or an app's secret), so it is
 * sent with `useSecretCall`, not a mutation: nothing holds the request once it has answered. In the personal scope it goes to the person's own
 * route, which takes only the changes of their own connectors. A face it changes is drawn from now on (`voices/pendingFace.ts`).
 */
export function useSaveChange() {
  const queryClient = useQueryClient();
  const refresh = useRefreshApplied();
  const personal = usePersonalScope();
  return useSecretCall<ChangeRequest, ChangeResult>(
    (body) =>
      showingFace<ChangeResult>(queryClient, [...KEY, 'state'], body.ops, () =>
        request.post(url(personal ? '/connections/changes' : '/changes'), body),
      ),
    { onSuccess: refresh },
  );
}

export function useUndo() {
  const refresh = useRefreshApplied();
  const personal = usePersonalScope();
  return useMutation<ChangeResult, unknown, { commit: string; expectedRevision?: string }>(
    (body) => request.post(url(personal ? '/connections/undo' : '/undo'), body),
    { onSuccess: refresh },
  );
}

/** The one place a credential's value is sent on its own. Nothing holds it once the call has answered (`useSecretCall`). */
export function useSetCredential() {
  const refresh = useRefresh();
  return useSecretCall<{ ref: string; value: string }, ChangeResult>(
    ({ ref, value }) => request.put(url(`/credentials/${encodeURIComponent(ref)}`), { value }),
    { onSuccess: refresh },
  );
}

export function useRemoveCredential() {
  const refresh = useRefresh();
  return useMutation<ChangeResult, unknown, string>(
    (ref) => request.delete(url(`/credentials/${encodeURIComponent(ref)}`)),
    { onSuccess: refresh },
  );
}

export function useRetryJob() {
  const refresh = useRefresh();
  return useMutation<{ job: Job }, unknown, string>(
    (id) => request.post(url(`/jobs/${id}/retry`), {}),
    {
      onSuccess: refresh,
    },
  );
}

type ProblemOf = { message?: string };
type Refused = {
  message?: string;
  problems?: ProblemOf[];
  code?: string;
  reason?: string;
  resetAt?: string;
};

/**
 * The service's answer to a refused call, as text: its message and the problems it lists, once each (a refusal with one problem says it as
 * its message too, and a refusal of the schema wraps it). The words are the service's own, addressed to the person.
 */
export function problemText(error: unknown): string {
  const data = (error as { response?: { data?: Refused } } | null)?.response?.data;
  const limit = limitText(data);
  if (limit !== null) {
    return limit;
  }
  const listed = (data?.problems ?? []).slice(0, 5);
  const lines = [data?.message, ...listed.map((problem) => problem.message)].filter(
    (line): line is string => Boolean(line),
  );
  // Once each: a line another one repeats or contains (a refusal with one problem says it as its message too) is not said again.
  return lines
    .filter(
      (line, i) =>
        !lines.some(
          (other, j) => j !== i && other.includes(line) && (other.length > line.length || j < i),
        ),
    )
    .join(' - ');
}

export const errorStatus = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

/** The code the service names its refusal by (`name_taken`, `no_voice`, `forbidden`, `conflict`), when it gives one. */
export const errorCode = (error: unknown): string | undefined =>
  (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;

/** What a model test answers (`docs/develop/servers/settings.md`): always 200 for a test that ran, whatever its result. */
export type ModelTest = {
  ok: boolean;
  latencyMs?: number;
  status?: number;
  /** Why it failed, as a code the page words in the person's language; `reason` is its English fallback. */
  code?: string;
  reason?: string;
  /** What the provider's own list call returned (at most 200), when it has one. */
  models?: Array<{ id: string; label?: string }>;
  modelsListed?: boolean;
  /** A Bedrock provider's test: the region asked, who AWS says is calling, and each model's outcome. */
  region?: string;
  identity?: string;
  checks?: Array<{
    model: string;
    ok: boolean;
    latencyMs?: number;
    code?: string;
    reason?: string;
  }>;
};

/** A saved provider (its stored key is used server side) or a draft before it is saved (the typed key is used for this call only). */
export type ModelTestBody =
  | { provider: string; model?: string }
  | { kind: string; baseURL?: string; model: string; key?: string };

/**
 * Asks the service to make one tiny completion against a provider. The service keeps the result of a saved provider's test: the state
 * is fetched again so the row shows it. A draft's key travels in this one request (`useSecretCall`) and is held by nothing after it.
 */
export function useTestModel() {
  const refresh = useRefresh();
  return useSecretCall<ModelTestBody, ModelTest>(
    (body) => request.post(url('/models/test'), body),
    { onSuccess: (_result, body) => ('provider' in body ? refresh() : undefined) },
  );
}

/** What a refresh answers per provider: whether it was read, how many models it listed, and which ids are new or gone. */
export type ModelRefreshResult = {
  id: string;
  ok: boolean;
  code?: string;
  listed?: number;
  added: string[];
  gone: string[];
};

/**
 * Reads the model list of every provider that has one (no `provider`) or of one now. It changes no setting: the state is fetched
 * again, and its `modelCatalog` is what the area draws.
 */
export function useRefreshModels() {
  const refresh = useRefresh();
  return useMutation<
    { providers: ModelRefreshResult[]; catalog: ModelCatalog },
    unknown,
    { provider?: string }
  >((body) => request.post(url('/models/refresh'), body), { onSuccess: refresh });
}

/** What an administrator does with models nobody enabled: hide them, show them again, or mark the new ones as seen. */
export function useCatalogAction() {
  const refresh = useRefresh();
  return useMutation<
    { changed: number; catalog: ModelCatalog },
    unknown,
    { action: ModelCatalogAction; provider: string; models: string[] }
  >((body) => request.post(url('/models/catalog'), body), { onSuccess: refresh });
}

/** What a plan offers before any provider of it exists (`POST /models/plan`): its models, or why they could not be read. */
export type PlanModels =
  | { service: Service; ok: true; models: Array<{ id: string; label?: string }> }
  | { service: Service; ok: false; code: string; models: [] };

/**
 * The models a Claude or ChatGPT plan offers, read from the subscription proxy by the service (`settings.write`, read only: nothing is
 * recorded). Asked only while `service` is set, once, and never kept: a later dialog asks again.
 */
export function usePlanModels(service: Service | null) {
  return useQuery<PlanModels>(
    [...KEY, 'models-plan', service],
    () => request.post(url('/models/plan'), { service }),
    {
      enabled: service !== null,
      retry: false,
      staleTime: 0,
      cacheTime: 0,
      refetchOnWindowFocus: false,
    },
  );
}
