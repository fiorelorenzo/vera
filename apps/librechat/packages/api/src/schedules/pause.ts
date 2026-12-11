/**
 * The `type` of the payload a scheduled run stores when it stopped because it could not
 * wait for an approval (several instances without a shared store, no durable checkpoint).
 * The client maps it to a sentence in the person's language (`com_error_scheduled_run_cannot_pause`),
 * so the English operator sentence never reaches the conversation. The payload carries NO `code`: the client reads
 * `code` before `type`, and an internal error code has no copy.
 */
export const SCHEDULED_RUN_CANNOT_PAUSE = 'scheduled_run_cannot_pause';

export type ScheduledPauseError = Error & { code: string; userFacingText: string };

/**
 * A refusal of a scheduled run that cannot hold an approval. `message` is for the operator
 * (logs, the schedule card, the notification); `userFacingText` is what the failed turn
 * persists and publishes: a short English fallback plus the typed payload the client localizes.
 */
export function createScheduledPauseError(code: string, message: string): ScheduledPauseError {
  const error = new Error(message) as ScheduledPauseError;
  error.code = code;
  error.userFacingText = `This scheduled chat stopped because it could not wait for your approval.\n${JSON.stringify(
    { type: SCHEDULED_RUN_CANNOT_PAUSE },
  )}`;
  return error;
}
