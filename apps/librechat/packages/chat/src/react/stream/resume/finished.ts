import type { TMessage, TPendingSteer, TAgentQueuedTurnReceipt } from 'librechat-data-provider';
import type { useStore } from 'jotai';
import type { StreamStatusResponse, GenerationProtocolVersion } from '../../../core';
import type useSteerConvert from '../../steering/useSteerConvert';
import type { ChatMessageCache } from '../../chat/host';
import {
  isDetachedRunManual,
  detachedRunByConvoId,
  pendingRunEndByConvoId,
} from '../../steer/queue';
import { dedupeSteersById, resolveDetachedRunEnd, isQueuedTurnSuccessorOwed } from '../../../core';
import { revealedQueuedTurnFamily } from '../../steer/atoms';

/** The steer chips a finished run settles. */
export type FinishedRunSteers = {
  seedSteerChips: (
    conversationId: string,
    steers: TPendingSteer[] | undefined,
    generationCreatedAt?: number,
  ) => void;
  settleAppliedSteerParts: (conversationId: string, values: unknown[] | undefined) => void;
  convertSteersToQueued: ReturnType<typeof useSteerConvert>;
};

/**
 * Whether a history ends on a response still marked `unfinished`: a response nothing was sent
 * after, which the server saved as stopped or paused. For a run that is no longer live that
 * is either its real end or the row it wrote before it finished.
 */
function endsOnUnfinishedResponse(messages: TMessage[] | undefined): boolean {
  if (messages == null) {
    return false;
  }
  const parentIds = new Set<string>();
  for (const message of messages) {
    if (message.parentMessageId != null) {
      parentIds.add(message.parentMessageId);
    }
  }
  return messages.some(
    (message) =>
      message.isCreatedByUser === false &&
      message.unfinished === true &&
      !parentIds.has(message.messageId),
  );
}

/**
 * Settles what a run that ended while this pane was away left behind: the reveal guard of a
 * queued turn that already landed, steers a terminal drain parked, stale local chips, the
 * history a reload read before the run saved its final response, and the end of a run the pane
 * left mid-stream, read from the history the server persisted.
 */
export function settleFinishedRun({
  jotaiStore,
  cache,
  steers,
  conversationId,
  streamStatus,
  streamStatusUpdatedAt,
  queuedTurnReceipts,
  getMessages,
  generationProtocolVersion,
}: {
  jotaiStore: ReturnType<typeof useStore>;
  cache: Pick<ChatMessageCache, 'messagesUpdatedAt' | 'reloadMessages'>;
  steers: FinishedRunSteers;
  conversationId: string;
  streamStatus: StreamStatusResponse;
  streamStatusUpdatedAt: number;
  queuedTurnReceipts: TAgentQueuedTurnReceipt[] | undefined;
  getMessages: () => TMessage[] | undefined;
  generationProtocolVersion: GenerationProtocolVersion;
}): void {
  const revealFamily = revealedQueuedTurnFamily(conversationId);
  const pendingReveal = jotaiStore.get(revealFamily);
  /** A remounted pane may have missed attachment and the quiet-window
   * timer. An expired job has no epoch; require a fresh inactive read
   * after restored history before retiring its surviving handoff guard. */
  const historyUpdatedAt = cache.messagesUpdatedAt(conversationId);
  if (
    pendingReveal != null &&
    streamStatus.active === false &&
    streamStatus.createdAt == null &&
    historyUpdatedAt != null &&
    streamStatusUpdatedAt >= historyUpdatedAt &&
    streamStatusUpdatedAt > Date.parse(pendingReveal.revealedAt) &&
    !isQueuedTurnSuccessorOwed(queuedTurnReceipts) &&
    (getMessages() ?? []).some(
      (message) => message.parentMessageId === pendingReveal.parentMessageId,
    )
  ) {
    jotaiStore.set(revealFamily, null);
  }

  // A terminal drain may have parked acknowledged steers no subscriber
  // received (tab closed / reload racing the final event); the status
  // claim returns them exactly once; restore as queued follow-up chips.
  // An expired pendingAction can report inactive BEFORE the sweeper parks
  // the steer queue: those steers still ride resumeState.pendingSteers,
  // so convert both lists (id-deduped) before the empty seed clears chips.
  const leftoverSteers = dedupeSteersById(
    streamStatus.unrecoveredSteers,
    streamStatus.resumeState?.pendingSteers,
  );
  if (conversationId && leftoverSteers.length > 0) {
    steers.convertSteersToQueued(conversationId, leftoverSteers, {
      generationProtocolVersion,
    });
  }
  // The run is terminal, so any remaining local pending chip is stale:
  // its steer either applied (inline part in the saved message) or rode
  // `unrecoveredSteers` above, the same empty-list reconcile as the resume path.
  steers.settleAppliedSteerParts(conversationId, getMessages());
  steers.seedSteerChips(conversationId, []);
  /** A run this pane stopped watching when the user left has ended on the server, which
   *  deleted the job. Its persisted response tells how it ended; parking that end lets the
   *  queue drain send a follow-up queued during the run, as an attached run would have.
   *  The cached history still holds the optimistic response the pane left, which lacks the
   *  persisted stop and error flags, so only a successful refetch of history may resolve it;
   *  when that fails or predates the saved response, the next visit tries again. */
  const detachedFamily = detachedRunByConvoId(conversationId);
  const detachedRun = jotaiStore.get(detachedFamily);
  const parkDetachedEnd = () => {
    if (detachedRun == null || jotaiStore.get(detachedFamily) !== detachedRun) {
      return;
    }
    if (isDetachedRunManual(jotaiStore.get, conversationId, detachedRun)) {
      jotaiStore.set(detachedFamily, null);
      return;
    }
    const end = resolveDetachedRunEnd(conversationId, detachedRun, getMessages());
    if (end == null) {
      return;
    }
    jotaiStore.set(detachedFamily, null);
    jotaiStore.set(pendingRunEndByConvoId(conversationId), end);
  };
  /** A run left for a manual send is retired without a read instead of refetching on every
   *  visit; the check repeats after the read, since a receipt can settle meanwhile. */
  const detachedRunManual =
    detachedRun != null && isDetachedRunManual(jotaiStore.get, conversationId, detachedRun);
  if (detachedRunManual) {
    jotaiStore.set(detachedFamily, null);
  }
  /** The history this pane holds may predate the run's end. A response saved as `unfinished` is
   *  the row a run writes when it pauses for an approval, and the resumed run rewrites it as
   *  finished just before the server drops the job, so a reload that read history in between
   *  finds the job done and an `unfinished` row it would draw as cancelled. The server saves the
   *  final row before the job reads as done, so one read of history, once per visit, shows the
   *  finished turn; a response that really was stopped reads back the same. */
  if ((detachedRun != null && !detachedRunManual) || endsOnUnfinishedResponse(getMessages())) {
    cache.reloadMessages(conversationId).then(parkDetachedEnd, () => undefined);
  }
}
