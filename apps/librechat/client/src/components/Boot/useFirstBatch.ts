import useIsPerson from '~/utils/person';
import { useCallback, useSyncExternalStore } from 'react';
import {
  QueryKeys,
  EModelEndpoint,
  PermissionBits,
  isAgentsEndpoint,
} from 'librechat-data-provider';
import type { TConversation, TEndpointsConfig } from 'librechat-data-provider';
import type { Query, QueryClient } from '@tanstack/react-query';
import { QUICK_PROMPTS_KEY } from '~/data-provider/QuickPrompts';
import { TEAMS_KEY } from '~/data-provider/Teams';

const VOICES_KEY = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];

/**
 * A read that has nothing to show yet: a screen drawn now would change when it answers. The reads of teams are left out: they
 * add a line at the end of a list, and the first screen never waits for them.
 */
export const isFirstRead = (query: Query): boolean =>
  query.state.data === undefined &&
  query.state.fetchStatus === 'fetching' &&
  query.queryKey[0] !== TEAMS_KEY[0];

/** What the query cache says about the first read, as one string so it only re-renders on a change. */
function read(queryClient: QueryClient, routeId: string | null, agentId: string): string {
  const voices = queryClient.getQueryState(VOICES_KEY);
  const error = voices?.error as { response?: { status?: number } } | null | undefined;
  const status = error?.response?.status;
  /* A role with no right to list voices is answered, not waited for. */
  const refused = status === 401 || status === 403 || status === 404;
  const chat =
    routeId != null && routeId !== 'new'
      ? queryClient.getQueryState([QueryKeys.conversation, routeId])
      : undefined;
  /* The model lists fill the selector, which is closed at boot: a slow provider must not hold the app. */
  const pending = queryClient
    .getQueryCache()
    .getAll()
    .some((query) => query.queryKey[0] !== QueryKeys.models && isFirstRead(query));
  const prompts = queryClient.getQueryState(QUICK_PROMPTS_KEY)?.status;
  const ownVoice =
    agentId !== '' && queryClient.getQueryData([QueryKeys.agent, agentId]) !== undefined;
  return [
    voices?.data !== undefined || refused,
    voices?.data === undefined && voices?.status === 'error' && !refused,
    chat?.status === 'error',
    pending,
    prompts === 'success' || prompts === 'error',
    ownVoice,
  ]
    .map(Number)
    .join('');
}

/**
 * The reads of the first screen: whether the voices are in (or are not needed: the installation has no agents, the chat
 * on screen is no voice's, or its own voice has been read by id), whether their list itself is in, whether they or the routed chat failed, whether anything is still on
 * its first read and whether the quick prompts, which sit above the composer, have answered.
 */
export default function useFirstBatch(
  queryClient: QueryClient,
  endpoints: TEndpointsConfig | undefined,
  routeId: string | null,
  conversation: TConversation | null,
) {
  const chat = routeId != null && conversation?.conversationId === routeId ? conversation : null;
  const agentId = chat?.agent_id ?? '';
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  const snapshot = useCallback(
    () => read(queryClient, routeId, agentId),
    [queryClient, routeId, agentId],
  );
  const [voicesIn, voicesFailed, chatFailed, pending, promptsIn, ownVoice] = [
    ...useSyncExternalStore(subscribe, snapshot),
  ].map((flag) => flag === '1');
  /* TENANT-ONLY: somebody only in a team has no list of agents to wait for. */
  const person = useIsPerson();
  const noVoices = person || (endpoints != null && !endpoints[EModelEndpoint.agents]);
  const notAVoice = chat != null && !isAgentsEndpoint(chat.endpoint);
  return {
    voicesReady: noVoices || voicesIn || notAVoice || ownVoice,
    /* The composer's words and the model chip read the list, which starts after the first reads: the voice read by id is enough to draw, not to be done. */
    listIn: noVoices || voicesIn || notAVoice,
    voicesFailed: voicesFailed && !notAVoice && !ownVoice,
    chatFailed,
    pending,
    promptsIn,
  };
}
