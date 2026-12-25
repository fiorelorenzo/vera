/**
 * TENANT-ONLY. A past `present` call as the model reads it. A card that paused the run is stored with the pause's question as its
 * arguments (the head draws from them), which is not what the tool takes: the prompt gets the arguments as the voice wrote them,
 * rebuilt from the surface, and the memory agent gets only what the card was and what the person did. The stored row never changes.
 */
import {
  PRESENT_TOOL_NAME,
  PRESENT_SEND_ID,
  ContentTypes,
  splitKey,
} from 'librechat-data-provider';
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
  tool_call?: { name?: string; args?: unknown; output?: unknown };
}

/**
 * The result of a card that paused the run is stored as the answer the person posted (`{ answers: { card, form } }`: the tool's
 * own words never reach the row), so what was pressed is read back against the card's surface, held by the stored arguments.
 * Any other result is returned as it is.
 */
export function cardResult(args: unknown, output: unknown): Record<string, unknown> | undefined {
  const result = parse(output);
  const answers = result?.answers;
  if (
    result == null ||
    'pressed' in result ||
    !isRecord(answers) ||
    typeof answers.card !== 'string'
  ) {
    return result;
  }
  const stored = parse(args)?.questions;
  const card = Array.isArray(stored) && isRecord(stored[0]) ? stored[0] : undefined;
  const options = Array.isArray(card?.options) ? card.options.filter(isRecord) : [];
  const { id } = splitKey(answers.card);
  const surface = isRecord(card?.surface) ? card.surface : undefined;
  const created = Array.isArray(surface?.messages)
    ? (surface.messages[0] as { createSurface?: { components?: unknown } } | undefined)
    : undefined;
  const components = created?.createSurface?.components;
  const button = Array.isArray(components)
    ? components.filter(isRecord).find((component) => component.id === id)
    : undefined;
  const option = options.find((entry) => entry.value === id);
  const action = (button?.action as { event?: { name?: unknown } } | undefined)?.event?.name;
  const filled = parse(answers.form);
  return {
    surface: surface?.title || card?.header,
    pressed: option == null ? null : { label: option.label, ...(action != null && { action }) },
    ...(filled != null && Object.keys(filled).length > 0 && { values: filled }),
  };
}

/** `content` with each paused `present` call's arguments as the voice wrote them and its result as what was pressed; the same array when there is none. */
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
    const result = call.output ? cardResult(call.args, call.output) : undefined;
    return {
      ...part,
      tool_call: {
        ...call,
        args: JSON.stringify(args),
        ...(result != null && { output: JSON.stringify(result) }),
      },
    };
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
function shortOutcome(args: unknown, content: unknown): string | undefined {
  const outcome = cardResult(args, content);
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
  /** A result always follows its call, so the call's arguments are known by the time its result is read. */
  const argsOfCalls = new Map<string, unknown>();
  return messages.map((message) => {
    if (message.getType() === 'tool') {
      const result = message as ToolMessage;
      const content =
        result.name === PRESENT_TOOL_NAME
          ? shortOutcome(argsOfCalls.get(result.tool_call_id), result.content)
          : undefined;
      return content == null ? message : copyWith(result, { content });
    }
    const calls = (message as { tool_calls?: Array<{ id?: string; name: string; args: unknown }> })
      .tool_calls;
    for (const call of calls ?? []) {
      argsOfCalls.set(call.id ?? '', call.args);
    }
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
