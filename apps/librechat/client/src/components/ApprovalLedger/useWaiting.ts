/**
 * TENANT-ONLY. What waits for the signed-in person, whatever asked it, from the stores the head already keeps: the questions the
 * escalation service holds for them (Vera Code, a connected machine, a key, a password), their chats paused on an approval or a
 * question, and their artifacts with a required question unanswered. The Approvals page lists it and its icon carries the number.
 * Each source is only ever the person's own, and drops what was answered anywhere.
 */
import type { LedgerMessage } from './types';
import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { PublishedArtifact } from '~/components/PublishedArtifacts/types';
import { usePublishedArtifacts } from '~/components/PublishedArtifacts/usePublishedArtifacts';
import { useTenantAsks } from '~/hooks/useTenantAsks';
import { useActiveJobs } from '~/data-provider';

export interface WaitingChat {
  /** What the pause sends, when it holds messages. */
  message?: LedgerMessage;
  conversationId: string;
  title: string | null;
  /** The calls an approval holds; empty for a question the voice asked. */
  tools: string[];
  /** The sentence each of those calls is asked with. */
  asks?: string[];
  /** The outside app whose question this chat is. */
  app?: string;
  since: string;
}

const NONE: readonly string[] = [];

export function useWaiting(artifactsEnabled: boolean) {
  const { asks, answerGate, answered, failed } = useTenantAsks();
  const { data: jobs, isError: jobsFailed } = useActiveJobs();
  const chatIds = jobs?.waitingJobIds ?? NONE;
  const { data: artifactList, isError: artifactsFailed } = usePublishedArtifacts(artifactsEnabled);
  /** An artifact's record stays open until its answers are sent: what counts is a required question with no answer. */
  const artifacts: PublishedArtifact[] = artifactsEnabled
    ? (artifactList?.items ?? []).filter(
        (artifact) => artifact.role === 'owner' && artifact.answered < artifact.total,
      )
    : [];
  const pendingAsks = asks.filter((ask) => ask.status === 'pending');
  return {
    asks,
    answerGate,
    chatIds,
    artifacts,
    count: pendingAsks.length + chatIds.length + artifacts.length,
    /** Whether every source has answered: until then nothing is said to wait, or not to. */
    known:
      answered &&
      (jobs !== undefined || jobsFailed) &&
      (!artifactsEnabled || artifactList !== undefined || artifactsFailed),
    failed: failed || jobsFailed || (artifactsEnabled && artifactsFailed),
  };
}

/** What each waiting chat is called and waits for. Asked again each time the set of them changes. */
export function useWaitingChats(chatIds: readonly string[]) {
  return useQuery<{ chats: WaitingChat[] }>({
    queryKey: ['approvals-waiting', [...chatIds].sort()],
    queryFn: () => request.get<{ chats: WaitingChat[] }>(`${apiBaseUrl()}/api/approvals/waiting`),
    enabled: chatIds.length > 0,
    keepPreviousData: true,
    staleTime: 10_000,
  });
}
