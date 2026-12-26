/**
 * TENANT-ONLY. What a client is given about a run's messages: the description on each paused request and on the call's saved
 * part, with the names `directory.ts` read for their recipients (docs/develop/head/approvals.md, "Messages leave first").
 */
import type { Agents, ApprovalMessage } from 'librechat-data-provider';
import type { TurnMessages } from './order';
import type { Directory } from './directory';
import { logger } from '@librechat/data-schemas';
import { namesOf } from './directory';

/** A card waits this long for its names and then shows without them. */
const LOOKUP_TIMEOUT_MS = 3000;

const runTurns = new WeakMap<object, TurnMessages>();

export function bindRunMessages(run: object, turn: TurnMessages): void {
  runTurns.set(run, turn);
}

/** A part of an answer as this module reads it: a call, and the parts of the subagent it started. */
interface Part {
  tool_call?: {
    id?: string;
    name?: string;
    args?: unknown;
    output?: unknown;
    message?: ApprovalMessage;
    subagent_content?: unknown;
  };
}

function callsOf(parts: unknown): NonNullable<Part['tool_call']>[] {
  if (!Array.isArray(parts)) {
    return [];
  }
  return (parts as (Part | null | undefined)[]).flatMap((part) =>
    part?.tool_call == null ? [] : [part.tool_call, ...callsOf(part.tool_call.subagent_content)],
  );
}

function parsedArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== 'string') {
    return (args ?? {}) as Record<string, unknown>;
  }
  try {
    return JSON.parse(args) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** A call of this answer, or a request of its pause, by the id the client knows it by. */
interface Asked {
  id?: string;
  name?: string;
  args?: unknown;
}

/**
 * Reads who each message of the answer is for, once: before it is stamped or described. Nothing here can fail a pause, since a
 * card without names is still the card.
 */
export async function nameMessages(
  run: object | null | undefined,
  parts: unknown,
  directory: Directory,
  payload?: Agents.HumanInterruptPayload,
): Promise<void> {
  const turn = run == null ? undefined : runTurns.get(run);
  if (turn == null) {
    return;
  }
  const calls = callsOf(parts);
  /** One wait for every name of the pause, the connectors' list included. */
  const deadline = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const asked: Asked[] = [
    ...calls.filter((call) => call.message == null),
    ...(payload?.type === 'tool_approval'
      ? payload.action_requests.map((request) => ({
          id: request.tool_call_id,
          name: request.name,
          args: request.arguments,
        }))
      : []),
  ];
  await Promise.all(
    asked.map(async ({ id, name, args }) => {
      const message = name == null ? undefined : turn.describe(name);
      if (id == null || name == null || message == null) {
        return;
      }
      try {
        turn.named.set(
          id,
          await namesOf({
            toolName: name,
            message,
            args: parsedArgs(args),
            calls,
            directory,
            read: turn.read,
            holds: turn.holds,
            deadline,
          }),
        );
      } catch (error) {
        logger.warn('[messages] names of a message were not read', error);
      }
    }),
  );
}

/** What still waits beside this pause's requests, for the resume of this pause to know. */
export function heldMessagesBeside(
  run: object | null | undefined,
  payload: Agents.HumanInterruptPayload,
): string[] | undefined {
  const turn = run == null ? undefined : runTurns.get(run);
  if (turn == null || turn.held.size === 0) {
    return undefined;
  }
  const paused = new Set(
    payload.type === 'tool_approval'
      ? payload.action_requests.map((request) => request.tool_call_id)
      : [],
  );
  const held = [...turn.held].filter((id) => !paused.has(id));
  return held.length > 0 ? held : undefined;
}

/** Puts `message` on every part of the answer that is a message, and keeps what a part already has. */
export function stampMessages(run: object | null | undefined, parts: unknown): void {
  const turn = run == null ? undefined : runTurns.get(run);
  if (turn == null) {
    return;
  }
  const calls = callsOf(parts);
  for (const call of calls) {
    if (call.message != null || call.name == null) {
      continue;
    }
    const message = turn.describe(call.name);
    if (message != null) {
      call.message = { ...message, ...turn.named.get(call.id ?? '') };
    }
  }
}

/** The pause as the client gets it: each request that is a message says so, and why it waits again. */
export function describePausedMessages<T extends Agents.HumanInterruptPayload>(
  run: object | null | undefined,
  payload: T,
): T {
  const turn = run == null ? undefined : runTurns.get(run);
  if (turn == null || payload.type !== 'tool_approval') {
    return payload;
  }
  return {
    ...payload,
    action_requests: payload.action_requests.map((request) => {
      const message = turn.describe(request.name);
      if (message == null) {
        return request;
      }
      return {
        ...request,
        message: {
          ...message,
          ...turn.named.get(request.tool_call_id),
          ...turn.returned.get(request.tool_call_id),
        },
      };
    }),
  };
}
