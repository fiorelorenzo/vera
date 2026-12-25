/**
 * TENANT-ONLY. A past `present` call as the model reads it. A card that paused the run is stored with the pause's question as its
 * arguments (the head draws from them), which is not what the tool takes: the prompt gets the arguments as the voice wrote them,
 * rebuilt from the surface, and the memory agent gets only what the card was and what the person did. The stored row never changes.
 */
import { PRESENT_TOOL_NAME, PRESENT_SEND_ID, ContentTypes } from 'librechat-data-provider';
import { ToolMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage } from '@librechat/agents/langchain/messages';

const MAX_FIELDS_CHARS = 500;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

function parse(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') {
    return isRecord(value) ? value : undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The arguments the voice wrote, from a paused call's stored ones: the reverse of `presentSurface`. None for any other shape. */
function writtenArgs(args: unknown): Record<string, unknown> | undefined {
  const stored = parse(args)?.questions;
  const surface = Array.isArray(stored) && isRecord(stored[0]) ? stored[0].surface : undefined;
  if (!isRecord(surface) || !Array.isArray(surface.messages)) {
    return undefined;
  }
  const created = (surface.messages[0] as { createSurface?: unknown } | undefined)?.createSurface;
  if (!isRecord(created) || !Array.isArray(created.components)) {
    return undefined;
  }
  let components = created.components.filter(isRecord);
  const questions: Array<{ label: unknown; options?: unknown[] }> = [];
  /** `_main` is the voice's own root, wrapped where questions or a send button were added under it. */
  if (components.some((component) => component.id === '_main')) {
    components = components.filter((component) => {
      const id = String(component.id);
      if (/^_q\d+$/.test(id)) {
        const options = component.options as Array<{ value: unknown }> | undefined;
        questions.push({
          label: component.label,
          ...(options && { options: options.map((option) => option.value) }),
        });
        return false;
      }
      return id !== 'root' && id !== PRESENT_SEND_ID && id !== '_sendText';
    });
    components = components.map((component) =>
      component.id === '_main' ? { ...component, id: 'root' } : component,
    );
  }
  const metadata = created.metadata as { extensions?: { vera_refs?: unknown } } | undefined;
  const refs = metadata?.extensions?.vera_refs;
  return {
    ...(typeof surface.title === 'string' && surface.title !== '' && { title: surface.title }),
    components,
    ...(created.dataModel !== undefined && { data: created.dataModel }),
    ...(refs !== undefined && { refs }),
    ...(questions.length > 0 && { questions }),
    wait: true,
  };
}

interface StoredPart {
  type?: string;
  tool_call?: { name?: string; args?: unknown };
}

/** `content` with each paused `present` call's arguments as the voice wrote them; the same array when there is none. */
export function withWrittenPresentCalls<T>(content: T): T {
  if (!Array.isArray(content)) {
    return content;
  }
  let changed = false;
  const parts = content.map((part: StoredPart | null | undefined) => {
    const call = part?.tool_call;
    if (part?.type !== ContentTypes.TOOL_CALL || call?.name !== PRESENT_TOOL_NAME) {
      return part;
    }
    const args = writtenArgs(call.args);
    if (args == null) {
      return part;
    }
    changed = true;
    return { ...part, tool_call: { ...call, args: JSON.stringify(args) } };
  });
  return changed ? (parts as T) : content;
}

/** `withWrittenPresentCalls` over whole messages; the same array when no card was paused in them. */
export function withWrittenPresentMessages<T extends { content?: unknown }>(messages: T[]): T[] {
  let changed = false;
  const written = messages.map((message) => {
    const content = withWrittenPresentCalls(message.content);
    if (content === message.content) {
      return message;
    }
    changed = true;
    return { ...message, content };
  });
  return changed ? written : messages;
}

/** A card's result without its surface or drafts: which button, and what the fields held (no field of a surface is secret). */
function shortOutcome(content: unknown): string | undefined {
  const outcome = parse(content);
  if (outcome == null) {
    return undefined;
  }
  const fields = [outcome.values, outcome.answers].filter(isRecord);
  const filled = fields.length > 0 ? JSON.stringify(Object.assign({}, ...fields)) : '';
  return JSON.stringify({
    card: outcome.surface,
    pressed: isRecord(outcome.pressed) ? outcome.pressed.label : null,
    ...(filled && { filled: filled.slice(0, MAX_FIELDS_CHARS) }),
  });
}

const copyWith = <T extends BaseMessage>(message: T, changes: Partial<T>): T =>
  Object.assign(Object.create(Object.getPrototypeOf(message)), message, changes) as T;

/** The messages the memory agent reads, each card cut to its title and outcome so it does not push the chat out of its input. */
export function withShortCards(messages: BaseMessage[]): BaseMessage[] {
  return messages.map((message) => {
    if (message.getType() === 'tool') {
      const result = message as ToolMessage;
      const content = result.name === PRESENT_TOOL_NAME ? shortOutcome(result.content) : undefined;
      return content == null ? message : copyWith(result, { content });
    }
    const calls = (message as { tool_calls?: Array<{ name: string; args: unknown }> }).tool_calls;
    if (!calls?.some((call) => call.name === PRESENT_TOOL_NAME)) {
      return message;
    }
    return copyWith(message, {
      tool_calls: calls.map((call) =>
        call.name === PRESENT_TOOL_NAME
          ? { ...call, args: { title: (writtenArgs(call.args) ?? parse(call.args))?.title } }
          : call,
      ),
    } as Partial<BaseMessage>);
  });
}
