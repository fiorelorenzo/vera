/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * What the signed-in person's own record says of the first minutes, for the app around them: whether they are due, ending them,
 * and how the first chat after them greets. It is read from the user the page already holds, so no one else pays a request.
 */
import { useCallback, useEffect, useRef } from 'react';
import { useRecoilValue, useSetRecoilState } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { TStartupConfig, TUser } from 'librechat-data-provider';
import { endFirstMinutes, useConversationsInfiniteQuery } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import useLocalize from '~/hooks/useLocalize';
import store from '~/store';

/** The account that came through the screens in this tab, so its first chat greets it plainly, a reload included. */
const ARRIVED = 'first-minutes:arrived';

function arrived(): string | null {
  try {
    return sessionStorage.getItem(ARRIVED);
  } catch {
    return null;
  }
}

/** The first name to greet the person by: none where their record holds only what their address says. */
export function firstName(name: string | undefined, email: string | undefined): string | undefined {
  const full = name?.trim() ?? '';
  const first = full.split(/\s+/)[0];
  if (!first || first.includes('@') || full === email?.split('@')[0]) {
    return undefined;
  }
  return first;
}

/**
 * Whether the app should open the first minutes in place of the new chat: the account is still in them, the person is where a
 * sign-in lands, and no terms wait for their answer. Another address (an artifact shared with them, a chat) is left alone, and
 * so is a new chat that was opened by a link asking for something (`?prompt=`, `?agent_id=`): it opens as asked, for as long as
 * the person stays on it, though the app takes the query off the address as it reads it.
 */
export function useFirstMinutesDue(
  config: TStartupConfig | undefined,
  termsAccepted: boolean | undefined,
): boolean {
  const { user } = useAuthContext();
  const { pathname, search } = useLocation();
  /** Whether this visit to the new chat came with a query; null away from it. */
  const asked = useRef<boolean | null>(null);
  asked.current = pathname === '/c/new' ? (asked.current ?? search !== '') : null;
  if (!user?.personalization?.firstMinutes || asked.current !== false || config == null) {
    return false;
  }
  return config.interface?.termsOfService?.modalAcceptance !== true || termsAccepted === true;
}

/**
 * The greeting of the first chat after the screens: the time of day and the first name, in place of a line that supposes a
 * history. Undefined for everyone else, and once the person has a chat.
 */
export function useFirstChatGreeting(): string | undefined {
  const localize = useLocalize();
  const user = useRecoilValue(store.user);
  const just = user?.id != null && arrived() === user.id;
  const conversations = useConversationsInfiniteQuery({}, { enabled: just, staleTime: 30_000 });
  const hasChat = conversations.data?.pages.some((page) => page.conversations?.length) === true;
  /* Forgotten with the first chat, or a later reload would greet this way until the list is read. */
  useEffect(() => {
    if (just && hasChat) {
      try {
        sessionStorage.removeItem(ARRIVED);
      } catch {
        /* Nothing was kept either. */
      }
    }
  }, [just, hasChat]);
  if (!just || hasChat) {
    return undefined;
  }
  const hour = new Date().getHours();
  const name = firstName(user.name, user.email);
  if (hour >= 5 && hour < 12) {
    return name
      ? localize('com_ui_greeting_good_morning_named', { name })
      : localize('com_ui_greeting_good_morning');
  }
  if (hour >= 12 && hour < 18) {
    return name
      ? localize('com_ui_greeting_good_afternoon_named', { name })
      : localize('com_ui_greeting_good_afternoon');
  }
  return name
    ? localize('com_ui_greeting_good_evening_named', { name })
    : localize('com_ui_greeting_good_evening');
}

/**
 * Ends the first minutes and goes to `to`. The person is let in whatever the head answers: an end it did not record shows the
 * screens again at the next sign-in.
 */
export function useEndFirstMinutes() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setUser = useSetRecoilState(store.user);
  const userId = useRecoilValue(store.user)?.id;
  return useCallback(
    (to: string) => {
      try {
        if (userId != null) sessionStorage.setItem(ARRIVED, userId);
      } catch {
        /* A browser that refuses storage greets with the usual line. */
      }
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
    [navigate, queryClient, setUser, userId],
  );
}
