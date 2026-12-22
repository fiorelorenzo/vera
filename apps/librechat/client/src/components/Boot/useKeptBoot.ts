import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { hasBootCopy, isKept, keepBootCopy } from './bootCopy';

/**
 * Reads again, behind the screen, what was drawn from this device's copy, and keeps the copy up to
 * date while `user` is signed in. Called above the app's readers, so their queries exist by the time
 * its effect runs.
 */
export default function useKeptBoot(user: string | undefined) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (user == null) {
      return;
    }
    if (hasBootCopy()) {
      void queryClient.refetchQueries(
        { type: 'active', predicate: (query) => isKept(query.queryKey) },
        { cancelRefetch: false },
      );
    }
    return keepBootCopy(queryClient, user);
  }, [queryClient, user]);
}
