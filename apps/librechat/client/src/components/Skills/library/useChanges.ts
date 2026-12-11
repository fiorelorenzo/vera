import { useMemo } from 'react';
import { useAuthContext } from '~/hooks';
import { useHistory, useProposals } from './api';
import { changesOf, unseenCount } from './changes';
import { HISTORY_MAX } from './model';
import { useChangesSeen } from './seen';

/**
 * What the learner and the coding agents changed, read once for the Skill page: the tab's count (what the person has not seen, and the proposals
 * that wait for their yes) and the feed itself (LOR-1079) share it.
 */
export function useChanges(enabled: boolean) {
  const { user } = useAuthContext();
  const history = useHistory({ limit: HISTORY_MAX }, enabled);
  const proposals = useProposals('open', enabled);
  const [seenAt, markSeen] = useChangesSeen(user?.id ?? '');
  const changes = useMemo(() => changesOf(history.data?.entries ?? []), [history.data]);
  const openProposals = useMemo(() => proposals.data?.proposals ?? [], [proposals.data]);
  const unseenChanges = unseenCount(changes, seenAt);
  return {
    history,
    proposals,
    changes,
    openProposals,
    seenAt,
    markSeen,
    unseenChanges,
    /** The number on the tab: changes not seen yet, and proposals still open. */
    unseen: unseenChanges + openProposals.length,
  };
}

export type Changes = ReturnType<typeof useChanges>;
