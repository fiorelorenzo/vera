/**
 * TENANT-ONLY. Whose session this browser holds on a page behind a mailed link, which is outside the app, and the way out of it.
 */
import { useEffect, useState } from 'react';
import { request, setTokenHeader } from 'librechat-data-provider';
import { endSessionClientState } from '~/hooks/AuthContext';
import { useLogoutUserMutation } from '~/data-provider';

/** Not yet known, nobody's, or an address with its bearer. */
export type InviteSession = undefined | null | { email: string; token: string };

export function useInviteSession(go: (to: string) => void, onFailure: () => void) {
  const [session, setSession] = useState<InviteSession>(undefined);
  const logout = useLogoutUserMutation();

  useEffect(() => {
    let live = true;
    /* Asked the way the app does when it opens. */
    request
      .refreshToken()
      .then((answer: { token?: string; user?: { email?: string } } | undefined) => {
        if (!live) return;
        const email = answer?.user?.email;
        setSession(answer?.token && email ? { email, token: answer.token } : null);
      })
      .catch(() => live && setSession(null));
    return () => {
      live = false;
    };
  }, []);

  /* The app's own sign-out and its cleanup, so nothing of the account that leaves is left for the one that comes. */
  const signOut = () => {
    if (!session) return;
    setTokenHeader(session.token);
    logout.mutate(undefined, {
      onSuccess: ({ redirect }) => {
        endSessionClientState();
        setTokenHeader(undefined);
        if (redirect) {
          /* The company's sign-out page: without it the next sign-in would be the same account again. */
          go(redirect);
          return;
        }
        setSession(null);
      },
      onError: () => {
        endSessionClientState();
        onFailure();
      },
    });
  };

  return { session, setSession, signOut, signingOut: logout.isLoading };
}
