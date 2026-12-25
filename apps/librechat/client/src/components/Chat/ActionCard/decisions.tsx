/**
 * TENANT-ONLY. This chat's stored decisions, by call id: one read, shared by every part of the thread. Outside the provider (a
 * shared link, a panel that draws messages on their own) there are none.
 */
import { createContext, useContext, useMemo } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Constants, QueryKeys, dataService } from 'librechat-data-provider';
import type { StoredDecision } from 'librechat-data-provider';

const NONE: ReadonlyMap<string, StoredDecision> = new Map();
const DecisionsContext = createContext(NONE);

export function DecisionsProvider({
  conversationId,
  children,
}: {
  conversationId: string | null | undefined;
  children: ReactNode;
}): ReactNode {
  const enabled = conversationId != null && conversationId !== Constants.NEW_CONVO;
  const { data } = useQuery({
    queryKey: [QueryKeys.approvalDecisions, conversationId],
    queryFn: () => dataService.getApprovalDecisions(conversationId as string),
    enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const byCall = useMemo(() => {
    if (data == null || data.decisions.length === 0) {
      return NONE;
    }
    const map = new Map<string, StoredDecision>();
    /** Newest first: the first row of an id is the one that counts. */
    for (const row of data.decisions) {
      if (!map.has(row.toolCallId)) {
        map.set(row.toolCallId, row);
      }
    }
    return map;
  }, [data]);
  return <DecisionsContext.Provider value={byCall}>{children}</DecisionsContext.Provider>;
}

export const useStoredDecisions = (): ReadonlyMap<string, StoredDecision> =>
  useContext(DecisionsContext);
