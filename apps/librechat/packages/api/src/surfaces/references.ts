/**
 * What a surface's references resolve to, for the signed-in person (docs/develop/decisions.md, "Data goes by reference"). Every source is
 * already scoped to that person by the caller; anything it does not give back resolves to nothing, never to an error that would say
 * whether it exists.
 */
import {
  Constants,
  ContentTypes,
  isSafeKey,
  readPointer,
  isCodeReaderCall,
} from 'librechat-data-provider';
import type { SurfaceRef } from 'librechat-data-provider';

export interface SurfaceMessage {
  content?: unknown;
  attachments?: unknown;
}

export interface SurfaceSources {
  /** The stored messages of the conversation, the person's own only. */
  messages: () => Promise<SurfaceMessage[]>;
  /** The content parts of the turn running in the conversation now, when it is the person's. */
  liveContent: () => Promise<unknown[]>;
  /** The held calls of the conversation waiting for the person. */
  pendingCalls: () => Promise<Array<{ id: string; args: unknown }>>;
  file: (fileId: string) => Promise<Record<string, unknown> | null>;
  /** A file of the person's workspace, by `voice/path`. */
  workspace: (path: string) => Promise<Record<string, unknown> | null>;
  /** A Google Drive file, read through the person's Google server of that name. */
  drive: (fileId: string, account: string) => Promise<Record<string, unknown> | null>;
  artifact: (slug: string) => Promise<Record<string, unknown> | null>;
}

/** A resolved value past this, as JSON, is left out: a surface shows a selection, not a dump. */
const MAX_VALUE_CHARS = 131_072;
const MAX_WALK_DEPTH = 24;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

function parsed(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return output;
  }
}

interface ToolResult {
  id: string;
  /** The mounted tool's name, where the part carries it. */
  name?: string;
  value: unknown;
}

function resultOfPart(part: unknown): ToolResult | null {
  if (!isRecord(part) || part.type !== ContentTypes.TOOL_CALL) {
    return null;
  }
  const call = part[ContentTypes.TOOL_CALL];
  if (
    !isRecord(call) ||
    typeof call.id !== 'string' ||
    typeof call.output !== 'string' ||
    call.output === '' ||
    call.runStepStatus === 'failed' ||
    call.runStepStatus === 'cancelled'
  ) {
    return null;
  }
  return {
    id: call.id,
    ...(typeof call.name === 'string' && { name: call.name }),
    value: parsed(call.output),
  };
}

/** Attachments that carry a tool's own data beside its text: structured content, and a surface the server returned. */
function attachmentData(attachment: unknown): (ToolResult & { standsIn: boolean }) | null {
  if (!isRecord(attachment) || typeof attachment.toolCallId !== 'string') {
    return null;
  }
  const value = attachment.structured_content ?? attachment.a2ui;
  return value === undefined
    ? null
    : { id: attachment.toolCallId, value, standsIn: attachment.structured_content !== undefined };
}

async function contentOf(sources: SurfaceSources): Promise<{
  results: Map<string, unknown>;
  names: Map<string, string>;
  /** What each call returned beside its text. */
  extras: Map<string, unknown[]>;
}> {
  const [messages, live] = await Promise.all([sources.messages(), sources.liveContent()]);
  const results = new Map<string, unknown>();
  const names = new Map<string, string>();
  const extras = new Map<string, unknown[]>();
  const take = (part: unknown) => {
    const result = resultOfPart(part);
    if (result != null) {
      results.set(result.id, result.value);
      if (result.name != null) {
        names.set(result.id, result.name);
      }
    }
  };
  for (const message of messages) {
    if (Array.isArray(message.content)) {
      message.content.forEach(take);
    }
    if (!Array.isArray(message.attachments)) {
      continue;
    }
    for (const attachment of message.attachments) {
      const data = attachmentData(attachment);
      if (data == null) {
        continue;
      }
      extras.set(data.id, [...(extras.get(data.id) ?? []), data.value]);
      /** The structured content stands in only where the call's text is not data itself; a surface never does. The code reader's
       *  is the list of files behind the links of an answer, not its result. */
      if (
        data.standsIn &&
        typeof results.get(data.id) === 'string' &&
        !isCodeReaderCall(names.get(data.id))
      ) {
        results.set(data.id, data.value);
      }
    }
  }
  live.forEach(take);
  return { results, names, extras };
}

function within(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  return JSON.stringify(value).length <= MAX_VALUE_CHARS ? value : undefined;
}

export async function resolveSurfaceRefs(
  refs: readonly SurfaceRef[],
  sources: SurfaceSources,
): Promise<Record<string, unknown>> {
  const wants = (kind: SurfaceRef['kind']) => refs.some((ref) => ref.kind === kind);
  const [content, pending] = await Promise.all([
    wants('call') ? contentOf(sources) : null,
    wants('heldCall') ? sources.pendingCalls() : [],
  ]);
  const values = await Promise.all(
    refs.map(async (ref): Promise<[string, unknown]> => {
      let value: unknown;
      if (ref.kind === 'call') {
        value = readPointer(content?.results.get(ref.id), ref.path ?? '');
      } else if (ref.kind === 'heldCall') {
        const held = pending.find((call) => call.id === ref.id);
        value = readPointer(held?.args, ref.path ?? '');
      } else if (ref.kind === 'file') {
        value = (await sources.file(ref.id)) ?? undefined;
      } else if (ref.kind === 'workspace') {
        value = (await sources.workspace(ref.id)) ?? undefined;
      } else if (ref.kind === 'drive') {
        value = (await sources.drive(ref.id, ref.account ?? '')) ?? undefined;
      } else {
        value = (await sources.artifact(ref.id)) ?? undefined;
      }
      return [ref.target, within(value)];
    }),
  );
  return Object.fromEntries(values.filter(([, value]) => value !== undefined));
}

const URL_PATTERN = /https:\/\/[^\s"'<>\\`|]+/g;
/** A longer run is not an address anybody fetches. */
export const MAX_URL_CHARS = 2_000;
const TRAILING: Readonly<Record<string, true>> = {
  ')': true,
  ']': true,
  '.': true,
  ',': true,
  ';': true,
  ':': true,
  '!': true,
  '?': true,
  '}': true,
};

function collect(value: unknown, into: Set<string>, depth: number): void {
  if (depth > MAX_WALK_DEPTH) {
    return;
  }
  if (typeof value === 'string') {
    for (const match of value.match(URL_PATTERN) ?? []) {
      if (match.length > MAX_URL_CHARS) {
        continue;
      }
      into.add(match);
      /** The punctuation a sentence puts after an address: a loop from the end, linear in any text. */
      let end = match.length;
      while (end > 0 && TRAILING[match[end - 1]] === true) {
        end -= 1;
      }
      into.add(match.slice(0, end));
    }
    return;
  }
  if (value == null || typeof value !== 'object') {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (isSafeKey(key)) {
      collect(item, into, depth + 1);
    }
  }
}

export interface CallAddresses {
  /** The server of the call's tool; null for a tool of the head's own. */
  server: string | null;
  urls: ReadonlySet<string>;
}

/** The addresses one tool call of the conversation returned, and the server it asked; null when the person has no such call. */
export async function callAddresses(
  sources: SurfaceSources,
  callId: string,
): Promise<CallAddresses | null> {
  const { results, names, extras } = await contentOf(sources);
  if (!results.has(callId)) {
    return null;
  }
  const urls = new Set<string>();
  for (const value of [results.get(callId), ...(extras.get(callId) ?? [])]) {
    collect(value, urls, 0);
  }
  const name = names.get(callId) ?? '';
  const at = name.lastIndexOf(Constants.mcp_delimiter);
  return { server: at < 0 ? null : name.slice(at + Constants.mcp_delimiter.length), urls };
}
