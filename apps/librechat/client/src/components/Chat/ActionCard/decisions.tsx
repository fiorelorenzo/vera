/**
 * TENANT-ONLY. This chat's stored decisions, by call id: one read, shared by every part of the thread, made again when the
 * thread mounts, when a run ends (a send may have failed) and when the window comes back (a card answered on the phone).
 * Outside the provider (a shared link, a panel that draws messages on their own) there are none.
 */
import useIsPerson from '~/utils/person';
import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Constants, ContentTypes, QueryKeys, dataService } from 'librechat-data-provider';
import type { StoredDecision, TMessageContentParts } from 'librechat-data-provider';

export type Decisions = ReadonlyMap<string, readonly StoredDecision[]>;

const NONE: Decisions = new Map();
const DecisionsContext = createContext(NONE);

export function DecisionsProvider({
  conversationId,
  isSubmitting = false,
  children,
}: {
  conversationId: string | null | undefined;
  isSubmitting?: boolean;
  children: ReactNode;
}): ReactNode {
  /* TENANT-ONLY: not asked for somebody only in a team. */
  const person = useIsPerson();
  const enabled = !person && conversationId != null && conversationId !== Constants.NEW_CONVO;
  const { data, refetch } = useQuery({
    queryKey: [QueryKeys.approvalDecisions, conversationId],
    queryFn: () => dataService.getApprovalDecisions(conversationId as string),
    enabled,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
  });
  const running = useRef(isSubmitting);
  useEffect(() => {
    if (running.current && !isSubmitting && enabled) {
      refetch();
    }
    running.current = isSubmitting;
  }, [isSubmitting, enabled, refetch]);
  const byCall = useMemo(() => {
    if (data == null || data.decisions.length === 0) {
      return NONE;
    }
    const map = new Map<string, StoredDecision[]>();
    for (const row of data.decisions) {
      const held = map.get(row.toolCallId);
      if (held == null) {
        map.set(row.toolCallId, [row]);
      } else {
        held.push(row);
      }
    }
    return map;
  }, [data]);
  return <DecisionsContext.Provider value={byCall}>{children}</DecisionsContext.Provider>;
}

export const useStoredDecisions = (): Decisions => useContext(DecisionsContext);

/** The newest decision of a call in one message: a provider may reuse a call id on a later turn. */
export function decisionOf(
  decisions: Decisions,
  messageId: string | null | undefined,
  toolCallId: string,
): StoredDecision | undefined {
  return decisions
    .get(toolCallId)
    ?.find((row) => row.messageId == null || !messageId || row.messageId === messageId);
}

/**
 * Which calls of a message stay out of a collapsed group of steps: the decided ones, and, where a decision of this message is
 * of no call in it, the subagents, under whose rows those lines are drawn.
 */
export function keepsOwnLine(
  decisions: Decisions,
  messageId: string | null | undefined,
  content: ReadonlyArray<TMessageContentParts | undefined> | undefined,
): (toolCallId: string) => boolean {
  const own = new Set<string>();
  const subagents = new Set<string>();
  for (const part of content ?? []) {
    if (part?.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const call = part[ContentTypes.TOOL_CALL] as { id?: string; name?: string };
    if (call.id != null) {
      own.add(call.id);
      if (call.name === Constants.SUBAGENT) {
        subagents.add(call.id);
      }
    }
  }
  const delegated = [...decisions].some(
    ([id, rows]) => !own.has(id) && rows.some((row) => row.messageId === messageId),
  );
  return (toolCallId) =>
    decisionOf(decisions, messageId, toolCallId) != null ||
    (delegated && subagents.has(toolCallId));
}
