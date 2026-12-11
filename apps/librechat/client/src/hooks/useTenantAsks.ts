/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The data layer of the question cards (LOR-672, LOR-673): the questions that reach the signed-in person
 * through a push (or the chat) and are answered inside the app. Two kinds belong here; a dispatched run's own
 * gate is the task panel's (`useTenantRuns`):
 *
 *   password   a request the browser guard made: the card shows the site and the profile the escalation service
 *              pinned and takes one value;
 *   gate       a worker's question that belongs to no run, or one the run's panel cannot answer: options to tap,
 *              or a line of text when it offered none.
 *
 * UI-free. The list is one query, refetched when the head's stream says it changed (`useTenantAsksStream`), on a short interval
 * while a question is open and that stream is down, on focus (the tap on a
 * push opens the app, and the card must be there at once) and after each answer. An answer goes through the
 * head's own routes (`api/server/routes/tenantAsks.js`), never through the model. A tap carries an idempotency
 * key, kept until it succeeds, so a request that timed out on the way back is retried as the same answer.
 *
 * The typed value of a password is passed straight from the field to the request body: it is never put in a
 * query, a cache entry, a log line or an error message here.
 */
import { useCallback, useContext, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
// The context itself, not `useAuthContext`: see `useTenantRunPanel.ts`.
import { AuthContext } from '~/hooks/AuthContext';
import { useAsksStreamLive } from '~/hooks/useTenantAsksStream';

export type TenantAskStatus = 'pending' | 'answered' | 'cancelled' | 'expired';

interface AskBase {
  /** The gate's id: the `ask` of a deep link. */
  id: string;
  status: TenantAskStatus;
  createdAt: string;
}

export interface PasswordAsk extends AskBase {
  kind: 'password';
  /** The browser profile the request is about (the name the browser panel shows). */
  profile: string;
  /** The site as the service pinned it, never as the page or the model names it. */
  host: string;
  origin: string;
  /** The assistant's own words: shown marked as such, never trusted. */
  label: string;
  reason: string;
  title: string;
  initiator: 'person' | 'worker';
  expiresAt: string;
}

/** The key a lease's question is about (LOR-1151), as the service says it: the card draws it instead of the question's text. */
export interface LeaseFacts {
  secret: string;
  type: string | null;
  class: string | null;
  /** `host:<name>` or `repo:<owner/name>`; null for a lease with no scope. */
  scope: string | null;
  asker: string | null;
}

export interface GateAsk extends AskBase {
  kind: 'gate';
  question: string;
  /** Empty when the gate offered none: then it is answered with a line of text. */
  options: string[];
  profile: null;
  run: string | null;
  /** Present when the question is about leasing a key. */
  lease?: LeaseFacts;
}

export type TenantAsk = PasswordAsk | GateAsk;

/** What an answer can be: an option by position, or a line of text for a gate that offered none. */
export type GateChoice = { optionIndex: number } | { text: string };

export const ASKS_QUERY_KEY = ['tenantAsks'] as const;
const POLL_OPEN_MS = 4000;
const POLL_IDLE_MS = 10_000;

export class TenantAskError extends Error {
  code: string;
  status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'TenantAskError';
    this.code = code;
    this.status = status;
  }
}

/** Whether this deployment has the escalation service behind it (`escalationEnabled` of `/api/config`). Read from the
 * startup config's cache without fetching it, like `useDispatchEnabled`: a tenant without one never asks. */
export function useEscalationEnabled(): boolean {
  const { data } = useQuery<TStartupConfig>([QueryKeys.startupConfig, true, 'default'], {
    enabled: false,
  });
  return data?.escalationEnabled === true;
}

export async function fetchAsks(token: string): Promise<TenantAsk[]> {
  const response = await fetch('/api/tenant/asks', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`tenant asks list answered ${response.status}`);
  }
  const body = (await response.json()) as { asks?: TenantAsk[] };
  return Array.isArray(body.asks) ? body.asks : [];
}

function newKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

async function send(token: string, path: string, body: Record<string, unknown>): Promise<void> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  } catch {
    throw new TenantAskError('unreachable', 0, 'the request did not reach the head');
  }
  const json = (await response.json().catch(() => null)) as {
    ok?: boolean;
    code?: string;
    reason?: string;
  } | null;
  if (!response.ok || json?.ok === false) {
    const code = json?.code ?? (response.status === 401 ? 'unauthorized' : 'unreachable');
    throw new TenantAskError(code, response.status, json?.reason ?? `answered ${response.status}`);
  }
}

/** The signed-in person's open questions, polled while any is open. Empty (and silent) where there is no escalation service. */
export function useTenantAsks() {
  const token = useContext(AuthContext)?.token ?? '';
  const escalation = useEscalationEnabled();
  const queryClient = useQueryClient();
  const keys = useRef(new Map<string, string>());
  // While the head's stream of questions is connected it says when the list changed (LOR-988); the poll is the path without it.
  const streaming = useAsksStreamLive();

  const query = useQuery<TenantAsk[]>(ASKS_QUERY_KEY, () => fetchAsks(token), {
    enabled: token !== '' && escalation,
    refetchInterval: (data) => {
      if (streaming) {
        return false;
      }
      return data?.some((ask) => ask.status === 'pending') ? POLL_OPEN_MS : POLL_IDLE_MS;
    },
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 1000,
  });

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ASKS_QUERY_KEY }),
    [queryClient],
  );

  /** The password typed in a request's card, sent once. `value` is not kept anywhere. */
  const submitSecret = useCallback(
    async (gateId: string, value: string): Promise<void> => {
      await send(token, `/api/tenant/asks/${encodeURIComponent(gateId)}/secret`, { value });
      void refresh();
    },
    [token, refresh],
  );

  const cancelSecret = useCallback(
    async (gateId: string): Promise<void> => {
      await send(token, `/api/tenant/asks/${encodeURIComponent(gateId)}/cancel`, {});
      void refresh();
    },
    [token, refresh],
  );

  const answerGate = useCallback(
    async (gateId: string, choice: GateChoice): Promise<void> => {
      const what = 'optionIndex' in choice ? `o${choice.optionIndex}` : `t${choice.text}`;
      const signature = `${gateId}:${what}`;
      const key = keys.current.get(signature) ?? newKey();
      keys.current.set(signature, key);
      await send(token, `/api/tenant/asks/${encodeURIComponent(gateId)}/answer`, {
        ...choice,
        idempotencyKey: key,
      });
      keys.current.delete(signature);
      void refresh();
    },
    [token, refresh],
  );

  return {
    asks: query.data ?? [],
    isLoading: query.isLoading,
    refresh,
    submitSecret,
    cancelSecret,
    answerGate,
  };
}
