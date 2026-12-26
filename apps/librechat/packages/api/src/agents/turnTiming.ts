/**
 * TENANT-ONLY (LOR-1622): when each model call of an answer was sent, when its first token came and when it ended, and how long the
 * run waited on the person. Numbers only, kept in the answer's `metadata.timing`, so a past turn splits into model, tools and waiting
 * without the proxy's log: the model is the time the calls cover, waiting is `waits`, and the tools are the rest of the turn.
 */
import type { Agents } from 'librechat-data-provider';

/** The handler a model client carries; `awaitHandlers` keeps each time taken as the event happens, not from a queue. */
export interface ModelCallTimingCallback {
  name: string;
  awaitHandlers: true;
  handleChatModelStart: (llm: unknown, messages: unknown, runId: string) => void;
  handleLLMNewToken: (token: unknown, indices: unknown, runId: string) => void;
  handleLLMEnd: (output: unknown, runId: string) => void;
  handleLLMError: (error: unknown, runId: string) => void;
}

export interface TurnTimer {
  /** For the model client of the voice that answers, or of a subagent. */
  callback: (subagent: boolean) => ModelCallTimingCallback;
  /** What was recorded so far, or nothing when no model was called and nothing was waited for. */
  snapshot: () => Agents.TurnTiming | undefined;
}

/**
 * @param startedAt - When the turn was sent.
 * @param paused - What the run recorded before it paused to ask, and when it asked: resuming it closes that wait.
 */
export function createTurnTimer({
  startedAt,
  paused,
  onChange,
  onFirstAnswer,
}: {
  startedAt: number;
  paused?: { timing?: Agents.TurnTiming; askedAt: number };
  /** Told what is recorded as each call goes, so that an answer stopped half way has it too. */
  onChange?: (timing: Agents.TurnTiming) => void;
  /** Told once, when the first model call has answered or failed: what can wait until the call has left starts then. */
  onFirstAnswer?: () => void;
}): TurnTimer {
  const earlier = paused?.timing;
  const timing: Agents.TurnTiming = {
    startedAt: earlier?.startedAt ?? startedAt,
    calls: [...(earlier?.calls ?? [])],
    waits: [...(earlier?.waits ?? [])],
  };
  if (paused != null) {
    timing.waits.push({ askedAt: paused.askedAt, answeredAt: Date.now() });
  }
  const open = new Map<string, Agents.ModelCallTiming>();
  const changed = (): void => onChange?.(timing);
  let answered = false;
  const firstAnswer = (): void => {
    if (!answered) {
      answered = true;
      onFirstAnswer?.();
    }
  };
  const end = (runId: string): void => {
    firstAnswer();
    const call = open.get(runId);
    if (call != null) {
      call.endedAt = Date.now();
      open.delete(runId);
      changed();
    }
  };

  return {
    callback: (subagent) => ({
      name: subagent ? 'vera-turn-timing-subagent' : 'vera-turn-timing',
      awaitHandlers: true,
      handleChatModelStart: (_llm, _messages, runId) => {
        const call: Agents.ModelCallTiming = {
          sentAt: Date.now(),
          ...(subagent && { subagent: true }),
        };
        open.set(runId, call);
        timing.calls.push(call);
        changed();
      },
      handleLLMNewToken: (_token, _indices, runId) => {
        const call = open.get(runId);
        if (call != null && call.firstTokenAt == null) {
          call.firstTokenAt = Date.now();
          changed();
          firstAnswer();
        }
      },
      handleLLMEnd: (_output, runId) => end(runId),
      handleLLMError: (_error, runId) => end(runId),
    }),
    snapshot: () =>
      timing.calls.length === 0 && timing.waits.length === 0
        ? undefined
        : { ...timing, calls: [...timing.calls], waits: [...timing.waits] },
  };
}

/**
 * How long after the turn was sent a step of the wait before the first model call ended (LOR-1704): the voices and their tools
 * ready (`initialized`), the history read (`history`), the context built (`messages`) and the run built (`run`). The first time
 * a step is marked holds.
 */
export function markTurnStartup(
  req: { turnStartedAt?: number; turnStartup?: Record<string, number> },
  step: 'initialized' | 'history' | 'messages' | 'run',
): void {
  if (req.turnStartedAt == null) {
    return;
  }
  req.turnStartup ??= {};
  req.turnStartup[step] ??= Date.now() - req.turnStartedAt;
}

/** Times a part of the wait before the first model call that runs beside the others, for the slow turn's log line. */
export async function timeTurnPhase<T>(
  req: { turnPhases?: Record<string, number> },
  phase: 'definitions' | 'memory' | 'instructions',
  work: Promise<T>,
): Promise<T> {
  const start = Date.now();
  try {
    return await work;
  } finally {
    req.turnPhases ??= {};
    req.turnPhases[phase] ??= Date.now() - start;
  }
}

/** A turn whose answer started later than this after it was sent says where the time went. */
const SLOW_TURN_MS = 3000;

/**
 * TENANT-ONLY (LOR-1704): one line for a slow turn, numbers and phase names only: how long from the message to the first model
 * call's answer, and in it the voices and tools, when the run was built, the memory, the instructions and the model. Nothing for a turn answered in time.
 * The memory is read beside other work, so the phases need not add up.
 */
export function describeSlowTurn(
  req: {
    turnStartedAt?: number;
    turnStartup?: Record<string, number>;
    turnPhases?: Record<string, number>;
  },
  call: Agents.ModelCallTiming | undefined,
): string | undefined {
  if (req.turnStartedAt == null || call == null) {
    return undefined;
  }
  const answeredAt = call.firstTokenAt ?? call.endedAt ?? Date.now();
  if (answeredAt - req.turnStartedAt <= SLOW_TURN_MS) {
    return undefined;
  }
  const seconds = (ms: number | undefined): string =>
    ms == null ? 'n/a' : `${(ms / 1000).toFixed(1)} s`;
  return (
    `Slow turn: ${seconds(answeredAt - req.turnStartedAt)} to the model's first answer ` +
    `(tools ${seconds(req.turnStartup?.initialized)}, of which definitions ${seconds(req.turnPhases?.definitions)}, ` +
    `run built at ${seconds(req.turnStartup?.run)}, ` +
    `memory ${seconds(req.turnPhases?.memory)}, ` +
    `instructions ${seconds(req.turnPhases?.instructions)}, model ${seconds(answeredAt - call.sentAt)})`
  );
}
