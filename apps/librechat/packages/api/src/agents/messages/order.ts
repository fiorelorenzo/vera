/**
 * TENANT-ONLY. Messages leave first (docs/develop/head/approvals.md, "Messages leave first").
 *
 * The SDK runs one step's calls as one batch: the graph's own tools (a subagent, a question) first, then everything else after
 * one question for all that needs one. So a send waited for a subagent's questions, and a read for any question. A step is
 * therefore cut before the graph sees it, into steps of its own that run one after the other with no model call in between:
 * the messages, then what cannot ask, then what may ask. Each is checkpointed on its own, so nothing a pause interrupts runs
 * again. The model is shown the step it wrote, not the cut.
 */
import { randomUUID } from 'crypto';
import { RemoveMessage } from '@langchain/core/messages';
import { Constants, StandardGraph } from '@librechat/agents';
import { AIMessage, HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import {
  messageState,
  PRESENT_TOOL_NAME,
  MESSAGE_FAILED_MARK,
  MESSAGE_NOT_SENT_MARK,
} from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { HookRegistry, t } from '@librechat/agents';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { MessageDescriber } from './describe';
import { ASK_USER_QUESTION_TOOL_NAME } from '../hitl/askUserQuestionTool';
import { ANSWER_FIRST_REASON, HELD_REASON } from './held';
import { splitToolName } from '../hitl/toolWords';

type ToolCall = NonNullable<AIMessage['tool_calls']>[number];

/** Why a message that was approved waits again. */
export interface ReturnedMessage {
  failed?: string;
  stopped?: true;
}

/** What one request of a run knows about its messages. */
export interface TurnMessages {
  describe: MessageDescriber;
  /** Whether a call that runs outside the graph may stop for a question. */
  asks: (toolName: string, args: unknown) => boolean;
  /** The calls the person's yes covers: one that does not leave waits again. */
  approved: Set<string>;
  /** The calls the person left waiting. A result of an earlier turn that says it waited is history. */
  held: Set<string>;
  returned: Map<string, ReturnedMessage>;
}

const turns = new WeakMap<HookRegistry, TurnMessages>();

/** Ties a run's messages to its hook registry, which its subagents' graphs share. */
export function bindTurnMessages(hooks: HookRegistry, turn: TurnMessages): void {
  turns.set(hooks, turn);
}

/** The graph's own tools that stop to ask, themselves or through what they run. */
const ASKING_TOOLS = new Set<string>([
  Constants.SUBAGENT,
  ASK_USER_QUESTION_TOOL_NAME,
  PRESENT_TOOL_NAME,
]);

const STEP = 'vera_step';

/** What a cut step is, on each of its parts. The first part (its id is `of`) keeps the step as the model wrote it. */
interface Step {
  of: string;
  original?: {
    content: AIMessage['content'];
    tool_calls: ToolCall[];
    additional_kwargs: Record<string, unknown>;
  };
  /** The call ids of the parts still to run. */
  rest?: string[][];
}

const stepOf = (message: BaseMessage): Step | undefined =>
  message.getType() === 'ai' ? (message.additional_kwargs?.[STEP] as Step | undefined) : undefined;

const textOf = (content: BaseMessage['content']): string =>
  typeof content === 'string'
    ? content
    : content.map((block) => ('text' in block ? String(block.text) : '')).join('');

/** The `tool_use` blocks of calls this part does not hold are not its content. */
function contentFor(content: AIMessage['content'], calls: ToolCall[]): AIMessage['content'] {
  if (!Array.isArray(content)) {
    return content;
  }
  const ids = new Set(calls.map((call) => call.id));
  return content.filter((block) => block.type !== 'tool_use' || ids.has(block.id as string));
}

function remade(
  message: AIMessage,
  fields: {
    id?: string;
    content: AIMessage['content'];
    tool_calls: ToolCall[];
    additional_kwargs: Record<string, unknown>;
  },
): AIMessage {
  const { tool_calls: _raw, ...additional_kwargs } = fields.additional_kwargs;
  return new AIMessage({
    id: fields.id ?? message.id,
    name: message.name,
    content: fields.content,
    tool_calls: fields.tool_calls,
    additional_kwargs,
    response_metadata: message.response_metadata,
    usage_metadata: message.usage_metadata,
  });
}

/** The messages of a step, then what cannot ask, then what may. A read of a server a call may ask about stays behind it. */
export function cutStep(calls: ToolCall[], turn: TurnMessages): ToolCall[][] {
  const messages: ToolCall[] = [];
  const free: ToolCall[] = [];
  const asking: ToolCall[] = [];
  const askingServers = new Set<string>();
  for (const call of calls) {
    if (turn.describe(call.name) != null) {
      messages.push(call);
      continue;
    }
    const server = splitToolName(call.name).at(-1)?.server;
    const asks = ASKING_TOOLS.has(call.name) || turn.asks(call.name, call.args);
    if (asks || (server != null && askingServers.has(server))) {
      asking.push(call);
      if (server != null) {
        askingServers.add(server);
      }
      continue;
    }
    free.push(call);
  }
  return [messages, free, asking].filter((part) => part.length > 0);
}

/** The history as the model wrote it: each cut step is one step again, with its results together. */
export function asWritten(messages: BaseMessage[]): BaseMessage[] {
  if (!messages.some((message) => stepOf(message) != null)) {
    return messages;
  }
  const written: BaseMessage[] = [];
  let after: BaseMessage[] = [];
  let open: string | undefined;
  const close = () => {
    written.push(...after);
    after = [];
    open = undefined;
  };
  for (const message of messages) {
    const step = stepOf(message);
    if (step?.original != null) {
      close();
      open = step.of;
      written.push(remade(message as AIMessage, { ...step.original }));
    } else if (step != null && step.of === open) {
      continue;
    } else if (open != null && message.getType() !== 'ai') {
      /** What a tool or a hook put between two parts follows the step's results. */
      (message.getType() === 'tool' ? written : after).push(message);
    } else {
      close();
      written.push(message);
    }
  }
  close();
  return written;
}

const isHeld = (result: ToolMessage, reason: string) => textOf(result.content).includes(reason);

/** The message that did not leave, in the words its result has for it. */
const whyNot = (output: string): string =>
  output
    .replace(/^Error:\s*/, '')
    .replace(MESSAGE_FAILED_MARK, '')
    .replace(MESSAGE_NOT_SENT_MARK, '')
    .replace(/\s*Please fix your mistakes\.?\s*$/, '')
    .trim();

/** The next part of the last step, or its calls that wait again, without asking the model. */
function nextPart(
  messages: BaseMessage[],
  turn: TurnMessages,
): { messages: BaseMessage[] } | undefined {
  let at = messages.length - 1;
  while (at >= 0 && messages[at].getType() !== 'ai') {
    at--;
  }
  const last = messages[at] as AIMessage | undefined;
  if (last == null || !last.tool_calls?.length) {
    return undefined;
  }
  const results = new Map(
    messages
      .slice(at + 1)
      .filter((message): message is ToolMessage => message.getType() === 'tool')
      .map((message) => [message.tool_call_id, message]),
  );
  if (last.tool_calls.some((call) => !results.has(call.id as string))) {
    return undefined;
  }
  const step = stepOf(last);
  const unsent: string[] = [];
  const back = last.tool_calls.filter((call) => {
    const id = call.id as string;
    const result = results.get(id) as ToolMessage;
    if (turn.held.has(id) && isHeld(result, HELD_REASON)) {
      return true;
    }
    if (!turn.approved.has(id) || turn.describe(call.name) == null) {
      return false;
    }
    const output = textOf(result.content);
    const state = messageState(output);
    if (state !== 'failed' && state !== 'not_sent') {
      return false;
    }
    turn.returned.set(id, state === 'failed' ? { failed: whyNot(output) } : { stopped: true });
    unsent.push(
      `${turn.describe(call.name)?.label}, ${JSON.stringify(call.args)}: ${whyNot(output)}`,
    );
    return true;
  });

  if (back.length > 0) {
    for (const call of back) {
      /** Run again only on a new yes. */
      turn.approved.delete(call.id as string);
      turn.held.delete(call.id as string);
    }
    const of = step?.of ?? (last.id as string);
    const kept = last.tool_calls.filter((call) => !back.includes(call));
    const original =
      step == null
        ? {
            content: last.content,
            tool_calls: last.tool_calls,
            additional_kwargs: last.additional_kwargs,
          }
        : step.original;
    const note =
      unsent.length === 0
        ? []
        : [
            new HumanMessage({
              content:
                'These messages did not leave. They wait on their card again, and the person decides whether to try again: ' +
                `do not send them yourself.\n${unsent.join('\n')}`,
              additional_kwargs: { role: 'system', source: 'hook' },
            }),
          ];
    return {
      messages: [
        ...back.map(
          (call) => new RemoveMessage({ id: results.get(call.id as string)?.id as string }),
        ),
        remade(last, {
          content: contentFor(last.content, kept),
          tool_calls: kept,
          additional_kwargs: { ...last.additional_kwargs, [STEP]: { of, original } },
        }),
        ...note,
        new AIMessage({
          id: `${of}~${randomUUID()}`,
          content: '',
          tool_calls: back,
          additional_kwargs: { [STEP]: { of, rest: step?.rest } },
        }),
      ],
    };
  }

  const [next, ...rest] = step?.rest ?? [];
  if (step == null || next == null) {
    return undefined;
  }
  const original = (messages.find((message) => message.id === step.of) as AIMessage | undefined)
    ?.additional_kwargs?.[STEP] as Step | undefined;
  const calls = original?.original?.tool_calls.filter((call) => next.includes(call.id as string));
  if (calls == null) {
    return undefined;
  }
  return {
    messages: [
      new AIMessage({
        id: `${step.of}~${randomUUID()}`,
        content: contentFor(original?.original?.content ?? '', calls),
        tool_calls: calls,
        additional_kwargs: { [STEP]: { of: step.of, rest } },
      }),
    ],
  };
}

/**
 * After the voice answered what the person wrote instead of deciding: a message still waiting that it did not replace is
 * proposed again, so its card goes on waiting. It moves out of the step that first called it.
 */
function waitAgain(messages: BaseMessage[], answer: AIMessage, turn: TurnMessages): BaseMessage[] {
  if (answer.tool_calls?.length) {
    return [];
  }
  const waits = (message: BaseMessage): message is ToolMessage =>
    message.getType() === 'tool' &&
    turn.held.has((message as ToolMessage).tool_call_id) &&
    isHeld(message as ToolMessage, ANSWER_FIRST_REASON);
  const from = messages.findIndex(waits);
  if (from < 0) {
    return [];
  }
  const later = messages.slice(from);
  const held = later.filter(waits);
  const ids = new Set(held.map((result) => result.tool_call_id));
  turn.held.clear();
  /** A message called since replaces the card. */
  const replaced = later.some(
    (message) =>
      message.getType() === 'ai' &&
      (message as AIMessage).tool_calls?.some((call) => turn.describe(call.name) != null),
  );
  if (replaced) {
    return [];
  }
  const moved: ToolCall[] = [];
  const changes: BaseMessage[] = held.map(
    (result) => new RemoveMessage({ id: result.id as string }),
  );
  for (const message of messages) {
    if (message.getType() !== 'ai') {
      continue;
    }
    const step = stepOf(message);
    const own = (message as AIMessage).tool_calls ?? [];
    const written = step?.original?.tool_calls ?? [];
    if (![...own, ...written].some((call) => ids.has(call.id as string))) {
      continue;
    }
    const kept = own.filter((call) => !ids.has(call.id as string));
    moved.push(...own.filter((call) => ids.has(call.id as string)));
    const original = step?.original && {
      ...step.original,
      content: contentFor(
        step.original.content,
        step.original.tool_calls.filter((call) => !ids.has(call.id as string)),
      ),
      tool_calls: step.original.tool_calls.filter((call) => !ids.has(call.id as string)),
    };
    const empty =
      kept.length === 0 && !original?.tool_calls.length && textOf(message.content).trim() === '';
    changes.push(
      empty
        ? new RemoveMessage({ id: message.id as string })
        : remade(message as AIMessage, {
            content: contentFor((message as AIMessage).content, kept),
            tool_calls: kept,
            additional_kwargs: {
              ...message.additional_kwargs,
              ...(step != null && { [STEP]: { ...step, original } }),
            },
          }),
    );
  }
  changes.push(
    new AIMessage({ id: `${answer.id}~${randomUUID()}`, content: '', tool_calls: moved }),
  );
  return changes;
}

function cutAnswer(
  result: Partial<t.AgentSubgraphState>,
  messages: BaseMessage[],
  turn: TurnMessages,
): Partial<t.AgentSubgraphState> {
  const produced = result.messages;
  if (!Array.isArray(produced)) {
    return result;
  }
  let at = produced.length - 1;
  while (at >= 0 && produced[at].getType() !== 'ai') {
    at--;
  }
  const answer = produced[at] as AIMessage | undefined;
  if (answer == null) {
    return result;
  }
  const again = waitAgain(messages, answer, turn);
  if (again.length > 0) {
    return { ...result, messages: [...produced, ...again] };
  }
  const calls = (answer.tool_calls ?? []).filter(
    (call) => !call.id?.startsWith(Constants.ANTHROPIC_SERVER_TOOL_PREFIX),
  );
  /** A malformed call and a handoff are answered by the SDK as one step. */
  if (
    calls.length < 2 ||
    answer.invalid_tool_calls?.length ||
    calls.some((call) => call.name.startsWith(Constants.LC_TRANSFER_TO_))
  ) {
    return result;
  }
  const parts = cutStep(calls, turn);
  if (parts.length < 2) {
    return result;
  }
  const [first, ...rest] = parts;
  const id = answer.id ?? randomUUID();
  const cut = remade(answer, {
    id,
    content: contentFor(answer.content, first),
    tool_calls: first,
    additional_kwargs: {
      ...answer.additional_kwargs,
      [STEP]: {
        of: id,
        original: {
          content: answer.content,
          tool_calls: answer.tool_calls ?? [],
          additional_kwargs: answer.additional_kwargs,
        },
        rest: rest.map((part) => part.map((call) => call.id as string)),
      },
    },
  });
  return {
    ...result,
    messages: produced.map((message, index) => (index === at ? cut : message)),
  };
}

const createCallModel = StandardGraph.prototype.createCallModel;

StandardGraph.prototype.createCallModel = function (this: StandardGraph, agentId?: string) {
  const callModel = createCallModel.call(this, agentId);
  return async (state: t.AgentSubgraphState, config?: RunnableConfig) => {
    const turn = this.hookRegistry == null ? undefined : turns.get(this.hookRegistry);
    if (turn == null) {
      return callModel(state, config);
    }
    if (config?.signal?.aborted !== true) {
      const next = nextPart(state.messages, turn);
      if (next != null) {
        return next;
      }
    }
    const result = await callModel({ ...state, messages: asWritten(state.messages) }, config);
    return cutAnswer(result, state.messages, turn);
  };
};
