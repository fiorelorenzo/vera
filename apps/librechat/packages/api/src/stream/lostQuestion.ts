/**
 * TENANT-ONLY. A question nothing holds any more (LOR-1611): the saved answer is unfinished, its
 * state still waits on an interrupt, and no job and no record of one exists. That is a question
 * asked by an earlier release, one that could not be stored, or one that expired while the head was
 * away. The answer says it was lost and offers to run the step again.
 */
import {
  logger,
  createPausedJobRepository,
  createMongoCheckpointRepository,
} from '@librechat/data-schemas';
import type { TCheckpointerConfig, TMessage } from 'librechat-data-provider';
import { APPROVAL_QUESTION_LOST_TEXT } from '~/agents/hitl/unsaved';
import { resolveCheckpointerConfig } from '~/agents/checkpoints/config';

export interface CloseLostQuestionInput<TRow> {
  userId: string;
  conversationId: string;
  /** The conversation's messages, oldest first. */
  messages: TRow[];
  /** The agents endpoint's checkpointer settings, read only when the newest answer is unfinished. */
  checkpointer: () => Promise<TCheckpointerConfig | undefined>;
  /** Whether a job of the conversation exists. */
  hasJob: (conversationId: string) => Promise<boolean>;
}

/** The messages, the newest one closed with the loss when its question is gone. */
export async function closeLostQuestion<
  TRow extends Pick<TMessage, 'messageId' | 'isCreatedByUser' | 'unfinished' | 'content'>,
>({
  userId,
  conversationId,
  messages,
  checkpointer,
  hasJob,
}: CloseLostQuestionInput<TRow>): Promise<TRow[]> {
  const last = messages[messages.length - 1];
  if (last == null || last.isCreatedByUser === true || last.unfinished !== true) return messages;
  try {
    const pauses = createPausedJobRepository();
    if ((await hasJob(conversationId)) || (await pauses.has(conversationId))) return messages;
    const config = resolveCheckpointerConfig(await checkpointer());
    if (config.type === 'memory') return messages;
    /** A read only: no saver is built, so the run's saver and its indexes are left alone. */
    const checkpoints = createMongoCheckpointRepository({
      checkpointCollectionName: config.checkpointCollectionName,
      checkpointWritesCollectionName: config.checkpointWritesCollectionName,
    });
    if (!(await checkpoints.hasInterrupt(conversationId))) return messages;
    const part = { type: 'error' as const, error: APPROVAL_QUESTION_LOST_TEXT };
    await pauses.closeAnswer({ userId, responseMessageId: last.messageId }, part);
    const content = [...(last.content ?? []), part] as TRow['content'];
    return [...messages.slice(0, -1), { ...last, content, unfinished: false }];
  } catch (error) {
    logger.warn(`[lostQuestion] Could not check the question of ${conversationId}`, error);
    return messages;
  }
}
