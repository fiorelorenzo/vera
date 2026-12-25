import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/**
 * Erasing a person (`docs/multi-user.md`, "Erasing a person"): what the head answers, and the calls the account screen and the People
 * view make. The job runs on the server and goes on by itself; a record names nobody, only an opaque id.
 */
export type StoreState = 'pending' | 'done' | 'nothing' | 'failed' | 'kept';
export type ErasureState = 'running' | 'waiting' | 'done';

export type ErasureRecord = {
  ref: string;
  /** The opaque id that stands for who was erased. */
  person: string;
  by: 'self' | 'member';
  state: ErasureState;
  startedAt: string;
  finishedAt?: string;
  nextAttemptAt?: string;
  stores: Array<{
    id: string;
    state: StoreState;
    count?: number;
    passedOn?: number;
    detail?: string;
  }>;
};

export type EndedAccount = { email: string; name?: string; endedAt: string };

export type ErasureList = {
  available: boolean;
  erasures: ErasureRecord[];
  ended: EndedAccount[];
};

/** What deleting one's own account does here: `erases` is the whole erasure, and `reason` says why this account may not. */
export type SelfErasure = { erases: boolean; allowed: boolean; reason?: string };

const PEOPLE = () => `${apiBaseUrl()}/api/tenant/people`;
const LIST_KEY = ['tenant-erasures'];

export function useSelfErasure(enabled: boolean) {
  return useQuery<SelfErasure>(
    ['self-erasure'],
    () => request.get<SelfErasure>(`${apiBaseUrl()}/api/user/delete`),
    { enabled, retry: false, refetchOnWindowFocus: false },
  );
}

export function useErasures(enabled: boolean) {
  return useQuery<ErasureList>(LIST_KEY, () => request.get<ErasureList>(`${PEOPLE()}/erasures`), {
    enabled,
    retry: false,
    /** A job that is running or waiting its turn changes by itself. */
    refetchInterval: (data) =>
      data?.erasures.some((record) => record.state !== 'done') ? 5000 : false,
  });
}

function useRefresh() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries(LIST_KEY);
    void queryClient.invalidateQueries(['tenant-settings']);
    void queryClient.invalidateQueries(['tenant-invites']);
  };
}

export function useErasePerson() {
  const refresh = useRefresh();
  return useMutation<{ erasure: ErasureRecord }, unknown, { email: string; confirm: string }>(
    (body) => request.post(`${PEOPLE()}/erase`, body),
    { onSettled: refresh },
  );
}

export function useRetryErasure() {
  const refresh = useRefresh();
  return useMutation<{ erasure: ErasureRecord }, unknown, string>(
    (ref) => request.post(`${PEOPLE()}/erasures/${encodeURIComponent(ref)}/retry`, {}),
    { onSettled: refresh },
  );
}

const CODES = [
  'forbidden',
  'owner',
  'beyond',
  'self',
  'confirm',
  'no_account',
  'sync_account',
  'not_configured',
] as const;

/** The key of the sentence for what the head refused with, or the general one. */
export function erasureProblemKey(error: unknown): TranslationKeys {
  const code = (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
  const known = CODES.find((candidate) => candidate === code);
  return `com_erase_error_${known ?? 'failed'}` as TranslationKeys;
}

export const STORE_KEY = (id: string) => `com_erase_store_${id}` as TranslationKeys;
export const STORE_STATE_KEY = (state: StoreState) =>
  `com_erase_store_state_${state}` as TranslationKeys;
export const ERASURE_STATE_KEY = (state: ErasureState) =>
  `com_erase_state_${state}` as TranslationKeys;

/** The details that are a sentence of their own; another is the server's words about a failure. */
export const DETAIL_KEY: Record<string, TranslationKeys> = {
  off: 'com_erase_detail_off' as TranslationKeys,
  remote: 'com_erase_detail_remote' as TranslationKeys,
  not_revoked: 'com_erase_detail_not_revoked' as TranslationKeys,
};

/** Where the sign-in page reads that the account that just left was being erased. */
export const ERASED_FLAG = 'vera:erased';
