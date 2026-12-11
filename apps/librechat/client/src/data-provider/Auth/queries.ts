import { useRecoilValue } from 'recoil';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { QueryObserverResult, UseQueryOptions } from '@tanstack/react-query';
import type t from 'librechat-data-provider';
import store from '~/store';

const USER_NETWORK_RETRIES = 3;

/** A request that never got an answer (the network changed under the page, a proxy restarted) says
 * nothing about the session, and a failed user query signs the person out and shows the login
 * page. So only that case is tried again, with the query client's backoff; an answer from the
 * server, a 401 included, is final. */
export const retryUserOnNetworkError = (failureCount: number, error: unknown): boolean => {
  const answered = (error as { response?: unknown } | null)?.response != null;
  return !answered && failureCount < USER_NETWORK_RETRIES;
};

export const useGetUserQuery = (
  config?: UseQueryOptions<t.TUser>,
): QueryObserverResult<t.TUser> => {
  const queriesEnabled = useRecoilValue<boolean>(store.queriesEnabled);
  return useQuery<t.TUser>([QueryKeys.user], () => dataService.getUser(), {
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    retry: retryUserOnNetworkError,
    ...config,
    enabled: (config?.enabled ?? true) === true && queriesEnabled,
  });
};

export interface UseGraphTokenQueryOptions {
  scopes?: string;
  enabled?: boolean;
}

export const useGraphTokenQuery = (
  options: UseGraphTokenQueryOptions = {},
  config?: UseQueryOptions<any>,
): QueryObserverResult<any> => {
  const { scopes, enabled = false } = options;

  return useQuery({
    queryKey: [QueryKeys.graphToken, scopes],
    queryFn: () => dataService.getGraphApiToken({ scopes: scopes ?? '' }),
    enabled,
    staleTime: 50 * 60 * 1000, // 50 minutes (tokens expire in 60 minutes)
    retry: 1,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    ...config,
  });
};

export const usePasskeysQuery = (
  config?: UseQueryOptions<t.TPasskeysResponse>,
): QueryObserverResult<t.TPasskeysResponse> => {
  const queriesEnabled = useRecoilValue<boolean>(store.queriesEnabled);
  return useQuery<t.TPasskeysResponse>([QueryKeys.passkeys], () => dataService.getPasskeys(), {
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    ...config,
    enabled: (config?.enabled ?? true) === true && queriesEnabled,
  });
};
