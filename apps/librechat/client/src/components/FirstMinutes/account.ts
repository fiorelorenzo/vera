/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * What the signed-in person's own record says of the first minutes, for the app around them: whether they are due, and ending
 * them. It is read from the user the page already holds, so no one else pays a request for it.
 */
import { useCallback } from 'react';
import { useSetRecoilState } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { TStartupConfig, TUser } from 'librechat-data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import { endFirstMinutes } from '~/data-provider';
import store from '~/store';

/**
 * Whether the app should open the first minutes in place of the new chat: the account is still in them, the person is where a
 * sign-in lands, and no terms wait for their answer. Another address (an artifact shared with them, a chat) is left alone.
 */
export function useFirstMinutesDue(
  config: TStartupConfig | undefined,
  termsAccepted: boolean | undefined,
): boolean {
  const { user } = useAuthContext();
  const { pathname } = useLocation();
  if (!user?.personalization?.firstMinutes || pathname !== '/c/new' || config == null) {
    return false;
  }
  return config.interface?.termsOfService?.modalAcceptance !== true || termsAccepted === true;
}

/**
 * Ends the first minutes and goes to `to`. The person is let in whatever the head answers: an end it did not record shows the
 * screens again at the next sign-in.
 */
export function useEndFirstMinutes() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setUser = useSetRecoilState(store.user);
  return useCallback(
    (to: string) => {
      const ended = (user: TUser | undefined) =>
        user && {
          ...user,
          personalization: { ...user.personalization, firstMinutes: undefined },
        };
      queryClient.setQueryData<TUser | undefined>([QueryKeys.user], ended);
      setUser(ended);
      endFirstMinutes().catch(() => undefined);
      navigate(to, { replace: true });
    },
    [navigate, queryClient, setUser],
  );
}
