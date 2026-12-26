/**
 * TENANT-ONLY. What a client is given about a run's messages: the description on each paused request and on the call's saved
 * part, with the names a read of the same connector gave their recipients (docs/develop/head/approvals.md, "Messages leave
 * first").
 */
import type { Agents, ApprovalMessage } from 'librechat-data-provider';
import type { TurnMessages } from './order';
import { splitToolName } from '../hitl/toolWords';

const runTurns = new WeakMap<object, TurnMessages>();

export function bindRunMessages(run: object, turn: TurnMessages): void {
  runTurns.set(run, turn);
}

/** A part of an answer as this module reads it: a call, and the parts of the subagent it started. */
interface Part {
  tool_call?: {
    name?: string;
    args?: unknown;
    output?: unknown;
    message?: ApprovalMessage;
    subagent_content?: unknown;
  };
}

/** A result this long is a file or a page, not a list of chats. */
const MAX_READ = 200_000;
const NAME_KEYS = ['name', 'pushName', 'displayName'];
/** Only a record that is the recipient's own lends it a name: an event's organizer is not the event. */
const ADDRESS_KEYS = new Set(['id', 'chatid', 'email', 'phone', 'jid']);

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

/** The JSON a result holds, whatever words a connector puts around it. */
function jsonIn(output: string): unknown {
  const start = output.search(/[[{]/);
  const end = Math.max(output.lastIndexOf(']'), output.lastIndexOf('}'));
  if (start < 0 || end < start) {
    return undefined;
  }
  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

function collectNames(value: unknown, wanted: Set<string>, names: Record<string, string>): void {
  if (value == null || typeof value !== 'object') {
    return;
  }
  const entries = Object.values(value);
  if (!Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const address = Object.entries(record).find(
      ([key, entry]) =>
        ADDRESS_KEYS.has(key.toLowerCase()) && typeof entry === 'string' && wanted.has(entry),
    )?.[1];
    const name = NAME_KEYS.map((key) => record[key]).find(
      (entry) => typeof entry === 'string' && entry.trim() !== '' && entry !== address,
    );
    if (typeof address === 'string' && typeof name === 'string') {
      names[address] ??= name;
    }
  }
  for (const entry of entries) {
    collectNames(entry, wanted, names);
  }
}

/** Recipient value to the name a result of the same connector gives it in this answer. */
function namesFor(
  toolName: string,
  message: ApprovalMessage,
  args: Record<string, unknown>,
  calls: NonNullable<Part['tool_call']>[],
): Record<string, string> | undefined {
  const { to, cc, bcc } = message.fields;
  const wanted = new Set(
    [...to, cc, bcc]
      .flatMap((field) => (field == null ? [] : [args[field]].flat()))
      .filter((value): value is string => typeof value === 'string' && value !== ''),
  );
  const server = splitToolName(toolName).slice(-1)[0]?.server;
  const names: Record<string, string> = {};
  if (wanted.size > 0 && server != null) {
    for (const call of calls) {
      const { output, name } = call;
      if (
        typeof output === 'string' &&
        output.length <= MAX_READ &&
        splitToolName(name ?? '').some((split) => split.server === server)
      ) {
        collectNames(jsonIn(output), wanted, names);
      }
    }
  }
  return Object.keys(names).length > 0 ? names : undefined;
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
      const names = namesFor(call.name, message, parsedArgs(call.args), calls);
      call.message = names == null ? message : { ...message, names };
    }
  }
}

/** The pause as the client gets it: each request that is a message says so, and why it waits again. */
export function describePausedMessages<T extends Agents.HumanInterruptPayload>(
  run: object | null | undefined,
  payload: T,
  parts: unknown,
): T {
  const turn = run == null ? undefined : runTurns.get(run);
  if (turn == null || payload.type !== 'tool_approval') {
    return payload;
  }
  const calls = callsOf(parts);
  return {
    ...payload,
    action_requests: payload.action_requests.map((request) => {
      const message = turn.describe(request.name);
      if (message == null) {
        return request;
      }
      const names = namesFor(request.name, message, parsedArgs(request.arguments), calls);
      return {
        ...request,
        message: {
          ...message,
          ...(names != null && { names }),
          ...turn.returned.get(request.tool_call_id),
        },
      };
    }),
  };
}
