import { useEffect, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { SystemRoles, isSystemRoleName } from 'librechat-data-provider';
import { useGetEndpointsQuery, useGetRole, useGetStartupConfig } from '~/data-provider';
import { useAuthContext } from '~/hooks';
import useFirstBatch from './useFirstBatch';
import { hasBootCopy } from './bootCopy';
import BootScreen from './BootScreen';
import store from '~/store';

/** How long nothing may be on its first read before the screen is taken to be complete. */
export const SETTLE_MS = 150;
/** A read nobody's screen depends on may be slow or keep failing: past this, the app shows anyway. */
export const SETTLE_CAP_MS = 5000;
/** Past this without what the screen is drawn from, the wait is a failure and says so. */
export const BOOT_DEADLINE_MS = 30000;

/** True once `active` has lasted `ms`; a new `key` starts the count again. */
export function useElapsed(ms: number, active: boolean, key: number): boolean {
  const [elapsed, setElapsed] = useState<number | null>(null);
  useEffect(() => {
    if (!active) {
      return;
    }
    const timer = setTimeout(() => setElapsed(key), ms);
    return () => clearTimeout(timer);
  }, [ms, active, key]);
  return active && elapsed === key;
}

/** The skeleton of a session that is not confirmed yet. It too has an end. */
export function BootWaiting() {
  const failed = useElapsed(BOOT_DEADLINE_MS, true, 0);
  return <BootScreen failed={failed} />;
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
  const [attempt, setAttempt] = useState(0);
  const routeId = pathname === '/' ? 'new' : (/^\/c\/([^/]+)/.exec(pathname)?.[1] ?? null);
  const conversation = useRecoilValue(store.conversationByIndex(0));

  const config = useGetStartupConfig();
  const endpoints = useGetEndpointsQuery();
  const userRole = useGetRole(SystemRoles.USER, { enabled: !!user?.role });
  const rolesReady =
    roles?.[SystemRoles.USER] != null &&
    (!user?.role || isSystemRoleName(user.role) || roles[user.role] != null);
  const batch = useFirstBatch(queryClient, endpoints.data, routeId);

  const chatReady =
    routeId == null ||
    routeId === 'search' ||
    batch.chatFailed ||
    (conversation?.endpoint != null && conversation.conversationId === routeId);
  const drawable =
    config.data != null && endpoints.data != null && rolesReady && batch.voicesReady && chatReady;

  const settled = useElapsed(SETTLE_MS, drawable && !batch.pending, attempt);
  const capped = useElapsed(SETTLE_CAP_MS, drawable, attempt);
  const overdue = useElapsed(BOOT_DEADLINE_MS, !drawable, attempt);
  /* A new chat drawn from the last load's copy is already the screen; a conversation still has its messages to read. */
  const ready = settled || capped || (drawable && routeId === 'new' && hasBootCopy());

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

  const retry = () => {
    setAttempt((n) => n + 1);
    void queryClient.refetchQueries({ predicate: (query) => query.state.status === 'error' });
  };

  return <BootScreen failed={failed} onRetry={retry} />;
}
