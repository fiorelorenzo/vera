import { useCallback, useSyncExternalStore } from 'react';
import { EModelEndpoint, PermissionBits, QueryKeys } from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import type { Query, QueryClient } from '@tanstack/react-query';
import { QUICK_PROMPTS_KEY } from '~/data-provider/QuickPrompts';

const VOICES_KEY = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];

/** A read that has nothing to show yet: a screen drawn now would change when it answers. */
export const isFirstRead = (query: Query): boolean =>
  query.state.data === undefined && query.state.fetchStatus === 'fetching';

/** What the query cache says about the first read, as one string so it only re-renders on a change. */
function read(queryClient: QueryClient, routeId: string | null): string {
  const voices = queryClient.getQueryState(VOICES_KEY);
  const error = voices?.error as { response?: { status?: number } } | null | undefined;
  const status = error?.response?.status;
  /* A role with no right to list voices is answered, not waited for. */
  const refused = status === 401 || status === 403 || status === 404;
  const chat =
    routeId != null && routeId !== 'new'
      ? queryClient.getQueryState([QueryKeys.conversation, routeId])
      : undefined;
  const pending = queryClient.getQueryCache().getAll().some(isFirstRead);
  const prompts = queryClient.getQueryState(QUICK_PROMPTS_KEY)?.status;
  return [
    voices?.data !== undefined || refused,
    voices?.data === undefined && voices?.status === 'error' && !refused,
    chat?.status === 'error',
    pending,
    prompts === 'success' || prompts === 'error',
  ]
    .map(Number)
    .join('');
}

/**
 * The reads of the first screen: whether the voices are in (or will never be asked for, where the
 * installation has no agents), whether they or the routed chat failed, whether anything is still on
 * its first read and whether the quick prompts, which sit above the composer, have answered.
 */
export default function useFirstBatch(
  queryClient: QueryClient,
  endpoints: TEndpointsConfig | undefined,
  routeId: string | null,
) {
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  const snapshot = useCallback(() => read(queryClient, routeId), [queryClient, routeId]);
  const [voicesIn, voicesFailed, chatFailed, pending, promptsIn] = [
    ...useSyncExternalStore(subscribe, snapshot),
  ].map((flag) => flag === '1');
  const noVoices = endpoints != null && !endpoints[EModelEndpoint.agents];
  return { voicesReady: noVoices || voicesIn, voicesFailed, chatFailed, pending, promptsIn };
}
