/**
 * TENANT-ONLY. Vera Code's cards for the signed-in person (docs/develop/servers/code.md, "In the chat"): one run as it is now, and the cards filed
 * without asking them.
 */
import { useContext } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import { AuthContext } from '~/hooks/AuthContext';

export interface CodeRunView {
  card: string;
  title?: string;
  project?: string;
  state: 'waiting-for-you' | 'running' | 'delivering' | 'queued' | 'done';
  runner?: string;
  /** The name of the machine `runner` is, when it is known. */
  machine?: string;
  /** Why a queued card waits for more than its turn: the sentence said on it in the tracker. */
  waits?: string;
  runAsks?: string;
  delivery?: string;
  pullRequest?: string;
  finishedAt?: string;
  /** The delegation this view is of, which a stop names. */
  run: string;
  canStop: boolean;
}

export interface FiledCardsView {
  filed: { id: string; title: string; url: string }[];
  digest: boolean;
}

/** Whether this installation has Vera Code (`codeEnabled` of `/api/config`), read from the startup config's cache without fetching it. */
export function useCodeEnabled(): boolean {
  const { data } = useQuery<TStartupConfig>([QueryKeys.startupConfig, true, 'default'], {
    enabled: false,
  });
  return data?.codeEnabled === true;
}

const RUN_POLL_MS = 5000;
const FILED_POLL_MS = 60_000;

/** One call of the head's Vera Code routes (`api/server/routes/tenantCode.js`): a `body` makes it a POST. */
export async function askCode<T>(
  token: string,
  path: string,
  body?: object,
): Promise<{ status: number; json: T }> {
  const response = await fetch(`/api/tenant/code${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, json: (await response.json()) as T };
}

/** `visible` false stops the polling: a card off the screen follows nothing. */
export function useCodeRun(card: string, visible: boolean) {
  const token = useContext(AuthContext)?.token ?? '';
  const queryClient = useQueryClient();
  const key = ['codeRun', card];
  const query = useQuery<CodeRunView | null>(
    key,
    async () => {
      const { status, json } = await askCode<CodeRunView>(
        token,
        `/runs/${encodeURIComponent(card)}`,
      );
      if (status === 404) {
        return null;
      }
      if (status !== 200) {
        throw new Error(`code run answered ${status}`);
      }
      return json;
    },
    {
      enabled: visible && token !== '' && card !== '',
      refetchInterval: (data) => (data?.state === 'done' ? false : RUN_POLL_MS),
      retry: false,
    },
  );

  /** `'stale'` when the run is no longer the one on screen: nothing was done, and what it is now is shown. */
  const stop = async (run: string): Promise<'stopped' | 'stale' | 'failed'> => {
    const { status, json } = await askCode<CodeRunView>(
      token,
      `/runs/${encodeURIComponent(card)}/stop`,
      { run },
    ).catch(() => ({ status: 0, json: null as unknown as CodeRunView }));
    if (status === 200 || status === 409) {
      queryClient.setQueryData(key, json);
      return status === 200 ? 'stopped' : 'stale';
    }
    return 'failed';
  };

  return { run: query.data, loading: query.isInitialLoading, failed: query.isError, stop };
}

export function useFiledCards() {
  const enabled = useCodeEnabled();
  const token = useContext(AuthContext)?.token ?? '';
  const queryClient = useQueryClient();
  const key = ['codeFiled'];
  const query = useQuery<FiledCardsView>(
    key,
    async () => {
      const { status, json } = await askCode<FiledCardsView>(token, '/filed');
      return status === 200 ? json : { filed: [], digest: false };
    },
    { enabled: enabled && token !== '', refetchInterval: FILED_POLL_MS, retry: false },
  );
  const change = async (path: string, body: object) => {
    const { status, json } = await askCode<FiledCardsView>(token, path, body);
    if (status === 200) {
      queryClient.setQueryData(key, json);
    }
  };
  return {
    filed: query.data?.filed ?? [],
    digest: query.data?.digest ?? false,
    dismiss: (id: string) => change(`/filed/${encodeURIComponent(id)}/dismiss`, {}),
    setDigest: (on: boolean) =>
      change('/digest', {
        on,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
  };
}
