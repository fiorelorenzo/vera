/**
 * What a surface's references resolve to, for the signed-in person (docs/decisions.md, "Data goes by reference"). Every source is
 * already scoped to that person by the caller; anything it does not give back resolves to nothing, never to an error that would say
 * whether it exists.
 */
import { ContentTypes, isSafeKey, readPointer } from 'librechat-data-provider';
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
  return { id: call.id, value: parsed(call.output) };
}

/** Attachments that carry a tool's own data beside its text: structured content, and a surface the server returned. */
function attachmentData(attachment: unknown): ToolResult | null {
  if (!isRecord(attachment) || typeof attachment.toolCallId !== 'string') {
    return null;
  }
  const value = attachment.structured_content ?? attachment.a2ui;
  return value === undefined ? null : { id: attachment.toolCallId, value };
}

async function contentOf(sources: SurfaceSources): Promise<{
  results: Map<string, unknown>;
  extras: unknown[];
}> {
  const [messages, live] = await Promise.all([sources.messages(), sources.liveContent()]);
  const results = new Map<string, unknown>();
  const extras: unknown[] = [];
  const take = (part: unknown) => {
    const result = resultOfPart(part);
    if (result != null) {
      results.set(result.id, result.value);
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
      extras.push(data.value);
      /** The structured content stands in only where the call's text is not data itself. */
      if (typeof results.get(data.id) === 'string') {
        results.set(data.id, data.value);
      }
    }
  }
  live.forEach(take);
  return { results, extras };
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
      } else {
        value = (await sources.artifact(ref.id)) ?? undefined;
      }
      return [ref.target, within(value)];
    }),
  );
  return Object.fromEntries(values.filter(([, value]) => value !== undefined));
}

const URL_PATTERN = /https:\/\/[^\s"'<>\\`|]+/g;

function collect(value: unknown, into: Set<string>, depth: number): void {
  if (depth > MAX_WALK_DEPTH) {
    return;
  }
  if (typeof value === 'string') {
    for (const match of value.match(URL_PATTERN) ?? []) {
      into.add(match);
      into.add(match.replace(/[)\].,;:!?}]+$/, ''));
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

/**
 * The addresses a tool of this conversation returned. The head fetches a picture only from one of them, so a model, or a page it
 * read, cannot write an address of its own and have the head call it with whatever it put in it.
 */
export async function conversationUrls(sources: SurfaceSources): Promise<Set<string>> {
  const { results, extras } = await contentOf(sources);
  const urls = new Set<string>();
  for (const value of [...results.values(), ...extras]) {
    collect(value, urls, 0);
  }
  return urls;
}
