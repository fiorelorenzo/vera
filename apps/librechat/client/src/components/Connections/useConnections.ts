import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { ConnectionsState } from '~/components/TenantSettings/types';

/** The person's own page: under the Settings keys, so everything a change, a check or a browser call refreshes refreshes this too. */
export const CONNECTIONS_KEY = ['tenant-settings', 'connections'] as const;

export const connectionsUrl = (path = '') =>
  `${apiBaseUrl()}/api/tenant/settings/connections${path}`;

/**
 * What the Connections page draws (`GET /connections`): the person's own connectors, the installation's connectors they sign in to with their
 * own account, what they may add, and their own browsers. Any signed-in person may ask; the service answers for what they hold. A refusal is
 * an answer to show in the service's words, not a failure to retry.
 */
export function useConnections(enabled: boolean) {
  return useQuery<ConnectionsState>(CONNECTIONS_KEY, () => request.get(connectionsUrl()), {
    enabled,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    // A person signing in to a browser changes its state: the list keeps itself fresh while there are browsers.
    refetchInterval: (state) => (state?.browsers?.enabled === true ? 15_000 : false),
  });
}
