import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

/**
 * Erasing a person (`docs/administer/multi-user.md`, "Erasing a person"): what the head answers, and the calls the account screen and the People
 * view make. The job runs on the server and goes on by itself; a record names nobody, only an opaque id.
 */
export type StoreState = 'pending' | 'done' | 'nothing' | 'failed' | 'kept';
export type ErasureState = 'running' | 'waiting' | 'done' | 'cancelled';

export type ErasureRecord = {
  ref: string;
  /** The opaque id that stands for who was erased. */
  person: string;
  by: 'self' | 'member';
  state: ErasureState;
  startedAt: string;
  finishedAt?: string;
  nextAttemptAt?: string;
  /** Nothing is erased yet, so it can still be called off. */
  cancellable?: boolean;
  /** The account is erased and only the rest is waited for: an administrator can give the address back. */
  releasable?: boolean;
  released?: boolean;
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

/** Whether the job is over: finished, or called off before anything was erased. */
export const isOver = (record: ErasureRecord) =>
  record.state === 'done' || record.state === 'cancelled';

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
    refetchInterval: (data) => (data?.erasures.some((record) => !isOver(record)) ? 5000 : false),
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

export function useReleaseAddress() {
  const refresh = useRefresh();
  return useMutation<{ erasure: ErasureRecord }, unknown, string>(
    (ref) => request.post(`${PEOPLE()}/erasures/${encodeURIComponent(ref)}/release`, {}),
    { onSettled: refresh },
  );
}

export function useCancelErasure() {
  const refresh = useRefresh();
  return useMutation<{ erasure: ErasureRecord }, unknown, string>(
    (ref) => request.post(`${PEOPLE()}/erasures/${encodeURIComponent(ref)}/cancel`, {}),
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
  'needs_settings',
  'too_late',
  'too_early',
  'busy',
  'unreachable',
  'not_found',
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

const DETAILS = [
  'cleanup_running',
  'history',
  'lockout',
  'listed_address',
  'no_answer',
  'no_config',
  'not_configured',
  'not_revoked',
  'not_verified',
  'off',
  'off_unchecked',
  'remaining',
  'search_off',
  'shared_address',
  'shared_provider',
  'storage_off',
  'unreachable',
  'unsupported',
  'waits_accounts',
  'waits_config',
] as const;

/**
 * The key of the sentence for a store's detail. A detail is a code, sometimes followed by `: ` and the server's words; anything else
 * is the server's words alone, and has no key.
 */
export function detailKey(detail: string): TranslationKeys | null {
  const [code] = detail.split(':', 1);
  const known = DETAILS.find((candidate) => candidate === code);
  return known ? (`com_erase_detail_${known}` as TranslationKeys) : null;
}

/** Where the sign-in page reads that the account that just left was being erased. */
export const ERASED_FLAG = 'vera:erased';

/** What the sign-in page is told: `unrevoked` when access stays at a provider, otherwise where the job stands. */
export function signedOutFlag(record: ErasureRecord): string {
  const unrevoked = record.stores.some(
    (store) => store.detail === 'not_revoked' || store.detail === 'shared_provider',
  );
  return unrevoked ? 'unrevoked' : record.state;
}
