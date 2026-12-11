import { useState } from 'react';
import { useStartConnect } from '../useGithub';
import type { ReturnTo } from '../useGithub';
import { httpsUrl, leaveTo } from './links';

/**
 * The person's own sign-in to GitHub: the head makes the address (and keeps the single-use binding in a cookie), the page goes there.
 * `busy` holds from the click until the browser has left, so a second click does not start a second sign-in.
 */
export function useConnectAction(returnTo: ReturnTo) {
  const start = useStartConnect();
  const [leaving, setLeaving] = useState(false);
  const [unusable, setUnusable] = useState(false);
  const busy = start.isLoading || leaving;
  const connect = () => {
    if (busy) return;
    setUnusable(false);
    start.mutate(
      { returnTo },
      {
        onSuccess: ({ url }) => {
          const target = httpsUrl(url);
          if (!target) {
            setUnusable(true);
            return;
          }
          setLeaving(true);
          leaveTo(target);
        },
      },
    );
  };
  return { connect, busy, error: start.error, unusable };
}
