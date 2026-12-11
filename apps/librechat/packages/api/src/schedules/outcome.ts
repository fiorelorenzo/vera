import { ContentTypes } from 'librechat-data-provider';

/** Recordable outcome of a scheduled turn that ran to its end (not one that threw). */
export type ScheduledTurnOutcome = {
  status: 'success' | 'interrupted' | 'error';
  error?: string;
};

export type ScheduledTurnEnd = {
  /** The generation's abort signal had fired (the owner pressed Stop, or a replacement won). */
  aborted?: boolean;
  /** The turn ended on an empty preempt boundary. */
  preemptIncomplete?: boolean;
  /** The graph exhausted its per-turn step budget. */
  stepLimitReached?: boolean;
  /** The persisted response's content parts. */
  content?: unknown;
};

const GENERIC_TURN_ERROR = 'Generation failed';

/**
 * The text of the error a turn persisted instead of throwing, or `undefined` when it
 * persisted none. `AgentClient` catches a provider failure (an upstream model error, a
 * rejected attachment, any run error that is not a cancellation) and pushes an `error`
 * content part, so the controller's completion hook sees a turn that returned normally.
 * The part is the whole evidence: nothing else marks the turn as failed.
 */
export function findTurnError(content: unknown): string | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  for (const part of content) {
    if (part == null || typeof part !== 'object') {
      continue;
    }
    const { type, [ContentTypes.ERROR]: text } = part as Record<string, unknown>;
    if (type !== ContentTypes.ERROR) {
      continue;
    }
    return typeof text === 'string' && text.trim() !== '' ? text : GENERIC_TURN_ERROR;
  }
  return undefined;
}

/**
 * How a scheduled run is settled when its turn ends without throwing. A stop, an empty
 * preempt boundary and the step limit are honest `interrupted` outcomes (the partial turn is
 * real work); otherwise a turn that ended on a persisted error is a failed run, so the
 * failure streak, the auto-disable policy and the notifier treat it like any thrown error.
 */
export function resolveScheduledTurnOutcome({
  aborted,
  preemptIncomplete,
  stepLimitReached,
  content,
}: ScheduledTurnEnd): ScheduledTurnOutcome {
  if (aborted === true) {
    return { status: 'interrupted', error: 'Scheduled run was stopped' };
  }
  if (preemptIncomplete === true) {
    return { status: 'interrupted', error: 'Scheduled run was interrupted before completion' };
  }
  if (stepLimitReached === true) {
    return {
      status: 'interrupted',
      error: 'Scheduled run reached its tool call limit before completion',
    };
  }
  const error = findTurnError(content);
  return error == null ? { status: 'success' } : { status: 'error', error };
}
