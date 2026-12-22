/**
 * Reject a checkpoint whose serialized state exceeds this. The store splits a large state across
 * documents, so this is not MongoDB's 16 MB ceiling: it bounds what one run may make the head
 * serialize and hold in memory at every step.
 */
export const CHECKPOINT_HARD_LIMIT_BYTES: number = 256 * 1024 * 1024;

/**
 * Warn once a persisted checkpoint crosses this soft threshold, so a conversation's checkpoint
 * growth is visible in logs long before it reaches the hard limit.
 */
export const CHECKPOINT_WARN_BYTES: number = 8 * 1024 * 1024;

/**
 * A durable checkpoint whose serialized state exceeds {@link CHECKPOINT_HARD_LIMIT_BYTES}.
 * Thrown before the write, so the run fails with a typed message and no durable resume is
 * offered for it.
 */
export class CheckpointTooLargeError extends Error {
  readonly code = 'CHECKPOINT_TOO_LARGE';
  constructor(
    readonly bytes: number,
    readonly limit: number,
    readonly threadId?: string,
  ) {
    const mb = (n: number): string => (n / 1024 / 1024).toFixed(1);
    super(
      `Checkpoint state is ${mb(bytes)} MB, over the ${mb(limit)} MB durable limit. ` +
        'This conversation carries too much state to resume — large tool outputs or inlined ' +
        'media are the usual cause. Start a new conversation or reduce context.',
    );
    this.name = 'CheckpointTooLargeError';
  }
}
