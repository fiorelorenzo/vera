import { useEffect, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { SystemRoles, isSystemRoleName } from 'librechat-data-provider';
import { useGetEndpointsQuery, useGetRole, useGetStartupConfig } from '~/data-provider';
import { preloadMessages } from '~/components/Chat/Messages/load';
import { useAuthContext } from '~/hooks';
import { BOOT_DEADLINE_MS, BOOT_SETTLE_MS, SETTLE_CAP_MS, useElapsed } from './timing';
import useFirstBatch from './useFirstBatch';
import { hasBootCopy } from './bootCopy';
import BootScreen from './BootScreen';
import store from '~/store';
import { isPersonUser } from '~/utils/person';

/** The skeleton of a session that is not confirmed yet. It too has an end. */
export function BootWaiting() {
  const failed = useElapsed(BOOT_DEADLINE_MS, true);
  return <BootScreen failed={failed} />;
}

/** Whether the message list's code is in, for a route that draws one: without it the list would follow the screen. */
function useListCode(routeId: string | null): boolean {
  const needed = routeId != null && routeId !== 'new' && routeId !== 'search';
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (needed) {
      /* A load that failed is drawn too: the list says so and tries again. */
      preloadMessages().then(
        () => setSettled(true),
        () => setSettled(true),
      );
    }
  }, [needed]);
  return !needed || settled;
}

/**
 * Holds the skeleton over the app, which renders and reads underneath it unseen, until the config,
 * the roles, the endpoints, the voices and the chat's own voice are in and nothing else is still on its
 * first read. A component never gets to paint a missing answer as the upstream default.
 */
export default function BootGate({ onReady }: { onReady: () => void }) {
  const queryClient = useQueryClient();
  const { pathname } = useLocation();
  const { user, roles } = useAuthContext();
  const routeId = pathname === '/' ? 'new' : (/^\/c\/([^/]+)/.exec(pathname)?.[1] ?? null);
  const conversation = useRecoilValue(store.conversationByIndex(0));

  const config = useGetStartupConfig();
  const endpoints = useGetEndpointsQuery();
  const userRole = useGetRole(isPersonUser(user) ? SystemRoles.PERSON : SystemRoles.USER, {
    enabled: !!user?.role,
  });
  const rolesReady =
    roles?.[SystemRoles.USER] != null &&
    (!user?.role || isSystemRoleName(user.role) || roles[user.role] != null);
  const batch = useFirstBatch(queryClient, endpoints.data, routeId, conversation);

  /* Set up, whatever it could be given: with no endpoint to select the chat has none, and the app draws. */
  const chatReady =
    routeId == null ||
    routeId === 'search' ||
    batch.chatFailed ||
    conversation?.conversationId === routeId;
  const drawable =
    config.data != null && endpoints.data != null && rolesReady && batch.voicesReady && chatReady;

  const listCodeIn = useListCode(routeId);
  const settled = useElapsed(
    BOOT_SETTLE_MS,
    drawable && !batch.pending && batch.listIn && listCodeIn,
  );
  const capped = useElapsed(SETTLE_CAP_MS, drawable);
  const overdue = useElapsed(BOOT_DEADLINE_MS, !drawable);
  /* A new chat drawn from the last load's copy is already the screen, unless its quick prompts were not kept and would
     move the composer when they answer. A conversation still has its messages to read. */
  const copied =
    drawable &&
    routeId === 'new' &&
    hasBootCopy() &&
    (config.data?.quickPromptsEnabled !== true || batch.promptsIn);
  const ready = settled || capped || copied;

  useEffect(() => {
    if (ready) {
      onReady();
    }
  }, [ready, onReady]);

  const failed =
    !drawable &&
    (overdue ||
      batch.voicesFailed ||
      (config.isError && config.data == null) ||
      (endpoints.isError && endpoints.data == null) ||
      (userRole.isError && userRole.data == null));

  return <BootScreen failed={failed} />;
}
