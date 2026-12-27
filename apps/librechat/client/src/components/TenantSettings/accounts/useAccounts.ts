import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { refreshHead } from '../refreshHead';
import { useSecretCall } from '../useSecretCall';
import type { Service } from '../models/kinds';
import type {
  AccountsAnswer,
  Grant,
  SignInChoice,
  SignInStart,
  SignInStatus,
  SwitchChange,
  SwitchPreferences,
} from './types';

/** Own cache key, like the other tenant reads: nothing else invalidates it. */
export const ACCOUNTS_KEY = ['tenant-accounts'] as const;
const url = (path = '') => `${apiBaseUrl()}/api/tenant/accounts${path}`;

/** The service decides; a 4xx is an answer to show, not a failure to retry. */
const retry = (count: number, error: unknown) => {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return count < 1 && (status === undefined || status >= 500);
};

/**
 * An account, a grant or a switch preference changed (or a sign-in ended with an account): the accounts list is read again, and so is
 * what the head offers this person (the model picker's groups come from the startup config).
 */
export function useRefreshAccounts() {
  const queryClient = useQueryClient();
  return () => Promise.all([queryClient.invalidateQueries(ACCOUNTS_KEY), refreshHead(queryClient)]);
}

/**
 * The caller's accounts and which plans they can use: one read, shared by the Accounts area, the Models area's add dialog and the
 * model picker. `enabled` is false where there is no subscription provider, so a deployment without the feature never asks.
 */
export function useAccounts(enabled = true) {
  return useQuery<AccountsAnswer>(ACCOUNTS_KEY, () => request.get(url()), {
    enabled,
    retry,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

/**
 * The plans the caller has a working account for, or null while that is not known. A read that failed is "none": an account that cannot
 * be read cannot be spent, and the picker must not offer a model that will refuse.
 */
export function useMyServices(enabled = true): Service[] | null {
  const { data, isError } = useAccounts(enabled);
  return data?.services ?? (isError ? [] : null);
}

export function useStartSignIn() {
  return useMutation<SignInStart, unknown, Service>((service) =>
    request.post(url('/sign-in'), { service }),
  );
}

/** The address the vendor sent the browser back to carries the sign-in's code: it is sent with `useSecretCall`, which holds no request. */
export function useCompleteSignIn() {
  return useSecretCall<{ state: string; redirectUrl: string }, SignInStatus>((body) =>
    request.post(url('/sign-in/complete'), body),
  );
}

/** The sign-in's progress, polled every two seconds while it waits and not at all once it has an answer. */
export function useSignInStatus(state: string | null, enabled: boolean) {
  return useQuery<SignInStatus>(
    [...ACCOUNTS_KEY, 'sign-in', state],
    () => request.get(url(`/sign-in?state=${encodeURIComponent(state ?? '')}`)),
    {
      enabled: enabled && state !== null,
      retry: false,
      staleTime: 0,
      cacheTime: 0,
      refetchInterval: (data) => (data?.status === 'wait' || data === undefined ? 2_000 : false),
    },
  );
}

export function useCancelSignIn() {
  return useMutation<unknown, unknown, string>((state) =>
    request.delete(url(`/sign-in?state=${encodeURIComponent(state)}`)),
  );
}

/** The answer to "this account is held by someone else": move it to me, share it (an administrator), or keep it as it was. */
export function useConfirmSignIn() {
  return useMutation<SignInStatus, unknown, { state: string; choice: SignInChoice }>((body) =>
    request.post(url('/sign-in/confirm'), body),
  );
}

/**
 * An administrator sets who uses the account and with which models, and, when `name` is given, what it is called (`null` or an empty text
 * clears it; left out keeps it). `grants` is the whole list: whoever is not in it loses the account.
 */
export function useAccountAccess() {
  const changed = useRefreshAccounts();
  return useMutation<
    { id: string; name: string | null; grants: Grant[] },
    unknown,
    { id: string; name?: string | null; grants: Grant[] }
  >(
    ({ id, name, grants }) =>
      request.put(url(`/${encodeURIComponent(id)}/access`), {
        ...(name !== undefined ? { name } : {}),
        grants,
      }),
    { onSuccess: changed },
  );
}

export function useRemoveAccount() {
  const changed = useRefreshAccounts();
  return useMutation<unknown, unknown, string>(
    (id) => request.delete(url(`/${encodeURIComponent(id)}`)),
    { onSuccess: changed },
  );
}

/** The key is sent with `useSecretCall`, which holds no request: it is in no query or mutation cache. */
export function useAddKey() {
  const changed = useRefreshAccounts();
  return useSecretCall<{ provider: string; key: string }, { provider: string }>(
    (body) => request.post(url('/keys'), body),
    { onSuccess: changed },
  );
}

export function useRemoveKey() {
  const changed = useRefreshAccounts();
  return useMutation<unknown, unknown, string>(
    (provider) => request.delete(url(`/keys/${encodeURIComponent(provider)}`)),
    { onSuccess: changed },
  );
}

/** The caller's own switch preferences; under `ACCOUNTS_KEY`, so whatever refreshes the accounts refreshes them. */
export function useSwitchPreferences(enabled = true) {
  return useQuery<SwitchPreferences>(
    [...ACCOUNTS_KEY, 'preferences'],
    () => request.get(url('/preferences')),
    {
      enabled,
      retry,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  );
}

/** Saved at once, as a service call: the switch, and the account to stay on while it is off. */
export function useSetSwitchPreference() {
  const changed = useRefreshAccounts();
  return useMutation<unknown, unknown, SwitchChange>(
    (body) => request.put(url('/preferences'), body),
    {
      onSuccess: changed,
    },
  );
}
