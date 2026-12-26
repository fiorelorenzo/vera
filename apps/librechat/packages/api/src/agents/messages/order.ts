/**
 * TENANT-ONLY. Messages leave first (docs/develop/head/approvals.md, "Messages leave first").
 *
 * The SDK runs one step's calls as one batch: the graph's own tools (a subagent, a question) first, then everything else after
 * one question for all that needs one. So a send waited for a subagent's questions, and a read for any question. A step is
 * therefore cut before the graph sees it, into steps of its own that run one after the other with no model call in between:
 * the messages, then what cannot ask, then what may ask. Each is checkpointed on its own, so nothing a pause interrupts runs
 * again. The model is shown the step it wrote, not the cut.
 */
import type { MessageNames } from './directory';
import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { RemoveMessage } from '@langchain/core/messages';
import { Constants, StandardGraph } from '@librechat/agents';
import { AIMessage, HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import {
  messageState,
  PRESENT_TOOL_NAME,
  MESSAGE_FAILED_MARK,
  MESSAGE_NOT_SENT_MARK,
  MESSAGE_UNKNOWN_MARK,
} from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { AgentSubgraphState, HookRegistry } from '@librechat/agents';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { MessageDescriber } from './describe';
import type { EditedCall } from '../hitl/edited';
import { ASK_USER_QUESTION_TOOL_NAME } from '../hitl/askUserQuestionTool';
import { ANSWER_FIRST_REASON, HELD_REASON } from './held';
import { splitToolName } from '../hitl/toolWords';

type ToolCall = NonNullable<AIMessage['tool_calls']>[number];

/** Why a message that was approved waits again. */
export interface ReturnedMessage {
  failed?: string;
  /** It may have left. */
  unknown?: string;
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
  /** Who each message is for, by call id, and the lookups that said it (`directory.ts`). */
  named: Map<string, MessageNames>;
  read: Map<string, Promise<string | undefined>>;
  /** Whether a voice of the run has the tool. */
  holds: (toolName: string) => boolean;
  /** The calls the person changed on their card: what they wrote is what stays, a second try included. */
  edited: ReadonlyMap<string, EditedCall>;
  /** An edited call is about to wait again: nothing writes its text once more. */
  keep?: (toolCallId: string) => void;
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

/**
 * Why a call waits again, on the message that asks for it: checkpointed with the call, so that what may have left is never
 * proposed as fresh, however many pauses, answers and questions come between.
 */
const RETURNED = 'vera_returned';

type Returned = Record<string, ReturnedMessage>;

const returnedOn = (message: BaseMessage): Returned | undefined =>
  message.additional_kwargs?.[RETURNED] as Returned | undefined;

const withReturned = (returned: Returned) =>
  Object.keys(returned).length > 0 ? { [RETURNED]: returned } : {};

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
    const server = splitToolName(call.name).slice(-1)[0]?.server;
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
    .replaceAll(MESSAGE_UNKNOWN_MARK, '')
    .replace(MESSAGE_FAILED_MARK, '')
    .replace(MESSAGE_NOT_SENT_MARK, '')
    .replace(/\s*Please fix your mistakes\.?\s*$/, '')
    /** How many left is the voice's to know; the card shows each. */
    .replace(/\s*\(\d+ of the \d+ left before it;[^)]*\)/, '')
    .trim();

/** The calls with the arguments the person left them with. */
const asEdited = (calls: ToolCall[], edited: TurnMessages['edited']): ToolCall[] =>
  calls.map((call) => {
    const args = edited.get(call.id as string)?.args;
    return args == null ? call : { ...call, args };
  });

/** The same for the `tool_use` blocks of a content that carries its calls. */
function contentAsEdited(
  content: AIMessage['content'],
  edited: TurnMessages['edited'],
): AIMessage['content'] {
  if (!Array.isArray(content)) {
    return content;
  }
  return content.map((block) => {
    const args = block.type === 'tool_use' ? edited.get(block.id as string)?.args : undefined;
    return args == null ? block : { ...block, input: args };
  });
}

/** What the voice is told of the messages that did not go, and of those that may have. */
function unsentNote(unsent: string[], unproven: string[]): HumanMessage[] {
  const said = [
    unsent.length > 0 &&
      `These messages did not leave. They wait on their card again, and the person decides whether to try again: do not send them yourself.\n${unsent.join('\n')}`,
    unproven.length > 0 &&
      `These messages may have left: check the chat with what reads it, and do not send them again. Their card asks the person to check too.\n${unproven.join('\n')}`,
  ].filter(Boolean);
  return said.length === 0
    ? []
    : [
        new HumanMessage({
          content: said.join('\n\n'),
          additional_kwargs: { role: 'system', source: 'hook' },
        }),
      ];
}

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
  const unproven: string[] = [];
  const back = last.tool_calls.filter((call) => {
    const id = call.id as string;
    const result = results.get(id) as ToolMessage;
    if (turn.held.has(id) && isHeld(result, HELD_REASON)) {
      const before = returnedOn(last)?.[id];
      if (before != null) {
        turn.returned.set(id, before);
      }
      return true;
    }
    if (!turn.approved.has(id) || turn.describe(call.name) == null) {
      return false;
    }
    const output = textOf(result.content);
    const state = messageState(output);
    if (state !== 'failed' && state !== 'not_sent' && state !== 'unknown') {
      return false;
    }
    const why = whyNot(output);
    const args = turn.edited.get(id)?.args ?? call.args;
    const line = `${turn.describe(call.name)?.label}, ${JSON.stringify(args)}: ${why}`;
    if (state === 'unknown') {
      turn.returned.set(id, { unknown: why });
      unproven.push(line);
    } else {
      turn.returned.set(id, state === 'failed' ? { failed: why } : { stopped: true });
      unsent.push(line);
    }
    return true;
  });

  if (back.length > 0) {
    const changed = new Map(
      back.flatMap((call) => {
        const edit = turn.edited.get(call.id as string);
        return edit == null ? [] : [[call.id as string, edit] as const];
      }),
    );
    for (const call of back) {
      /** Run again only on a new yes. */
      turn.approved.delete(call.id as string);
      turn.held.delete(call.id as string);
    }
    for (const id of changed.keys()) {
      turn.keep?.(id);
    }
    const of = step?.of ?? (last.id as string);
    const kept = last.tool_calls.filter((call) => !back.includes(call));
    /** The step as written is on its first part: what the person changed is changed there too. */
    const rewritten = (original: NonNullable<Step['original']>) => ({
      ...original,
      content: contentAsEdited(original.content, changed),
      tool_calls: asEdited(original.tool_calls, changed),
    });
    const original =
      step == null
        ? {
            content: last.content,
            tool_calls: last.tool_calls,
            additional_kwargs: last.additional_kwargs,
          }
        : step.original;
    const first =
      changed.size === 0 || step == null || step.of === last.id
        ? undefined
        : (messages.find((message) => message.id === step.of) as AIMessage | undefined);
    const firstStep = first == null ? undefined : stepOf(first);
    return {
      messages: [
        ...back.map(
          (call) => new RemoveMessage({ id: results.get(call.id as string)?.id as string }),
        ),
        ...(first != null && firstStep?.original != null
          ? [
              remade(first, {
                content: first.content,
                tool_calls: first.tool_calls ?? [],
                additional_kwargs: {
                  ...first.additional_kwargs,
                  [STEP]: { ...firstStep, original: rewritten(firstStep.original) },
                },
              }),
            ]
          : []),
        remade(last, {
          content: contentFor(last.content, kept),
          tool_calls: kept,
          additional_kwargs: {
            ...last.additional_kwargs,
            [STEP]: { of, original: original && rewritten(original) },
          },
        }),
        ...unsentNote(unsent, unproven),
        new AIMessage({
          id: `${of}~${randomUUID()}`,
          content: '',
          tool_calls: asEdited(back, changed),
          additional_kwargs: {
            [STEP]: { of, rest: step?.rest },
            ...withReturned(
              Object.fromEntries(
                back.flatMap((call) => {
                  const state = turn.returned.get(call.id as string);
                  return state == null ? [] : [[call.id as string, state] as const];
                }),
              ),
            ),
          },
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

/** The channel and the people a message goes to: a later one to the same takes its place. None where it names nobody. */
function addressee(call: ToolCall, turn: TurnMessages): string | undefined {
  const message = turn.describe(call.name);
  if (message == null) {
    return undefined;
  }
  const { to, reply } = message.fields;
  const args = (call.args ?? {}) as Record<string, unknown>;
  const named = to.flatMap((field) => [args[field] ?? []].flat()).map(String);
  const people = named.length > 0 || reply == null ? named : [args[reply] ?? []].flat().map(String);
  return people.length > 0 ? JSON.stringify([message.channel, people.sort()]) : undefined;
}

/**
 * After the voice answered what the person wrote instead of deciding: a message still waiting that it did not write again,
 * to the same people, is proposed once more, so its card goes on waiting. It moves out of the step that first called it,
 * into the answer (`moved`): beside a message the answer writes, both wait. `returned` is what the answer's calls bring
 * with them: the state of each moved one, and the doubt of one that may have left on what takes its place.
 */
function waitAgain(
  messages: BaseMessage[],
  answer: AIMessage,
  turn: TurnMessages,
): { changes: BaseMessage[]; moved: ToolCall[]; returned: Returned } | undefined {
  const asks = answer.tool_calls ?? [];
  /** It is still working: reading, say. The waiting ones come back with its words. */
  if (asks.length > 0 && !asks.some((call) => turn.describe(call.name) != null)) {
    return undefined;
  }
  const waits = (message: BaseMessage): message is ToolMessage =>
    message.getType() === 'tool' &&
    turn.held.has((message as ToolMessage).tool_call_id) &&
    isHeld(message as ToolMessage, ANSWER_FIRST_REASON);
  const from = messages.findIndex(waits);
  if (from < 0) {
    return undefined;
  }
  const later = messages.slice(from);
  const held = later.filter(waits);
  const ids = new Set(held.map((result) => result.tool_call_id));
  turn.held.clear();
  const written = new Set(
    [
      ...later.flatMap((message) =>
        message.getType() === 'ai' ? ((message as AIMessage).tool_calls ?? []) : [],
      ),
      ...asks,
    ]
      .filter((call) => !ids.has(call.id as string))
      .map((call) => addressee(call, turn))
      .filter(Boolean),
  );
  const returned: Returned = {};
  for (const message of messages) {
    for (const call of message.getType() === 'ai'
      ? ((message as AIMessage).tool_calls ?? [])
      : []) {
      const people = ids.has(call.id as string) ? addressee(call, turn) : undefined;
      if (people == null || !written.has(people)) {
        continue;
      }
      ids.delete(call.id as string);
      const unknown = returnedOn(message)?.[call.id as string]?.unknown;
      if (unknown == null) {
        continue;
      }
      /** The same message written again carries the doubt; a rewrite does, where none is the same. */
      const takers = asks.filter((other) => addressee(other, turn) === people);
      const same = takers.filter((other) => isDeepStrictEqual(other.args, call.args));
      for (const taker of same.length > 0 ? same : takers) {
        returned[taker.id as string] = { unknown };
      }
    }
  }
  const moved: ToolCall[] = [];
  const changes: BaseMessage[] = held
    .filter((result) => ids.has(result.tool_call_id))
    .map((result) => new RemoveMessage({ id: result.id as string }));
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
    for (const call of own.filter((other) => ids.has(other.id as string))) {
      moved.push(call);
      const state = returnedOn(message)?.[call.id as string];
      if (state != null) {
        returned[call.id as string] = state;
      }
    }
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
  for (const [id, state] of Object.entries(returned)) {
    turn.returned.set(id, state);
  }
  return { changes, moved, returned };
}

/** The answer, asking for the calls that wait as well: one turn of the assistant, its thinking first. */
function proposing(answer: AIMessage, moved: ToolCall[], returned: Returned): AIMessage {
  const blocks = Array.isArray(answer.content)
    ? [
        ...answer.content,
        ...moved.map((call) => ({
          type: 'tool_use',
          id: call.id as string,
          name: call.name,
          input: call.args,
        })),
      ]
    : answer.content;
  return remade(answer, {
    id: answer.id ?? randomUUID(),
    content: blocks,
    tool_calls: [...moved, ...(answer.tool_calls ?? [])],
    additional_kwargs: { ...answer.additional_kwargs, ...withReturned(returned) },
  });
}

function cutAnswer(
  result: Partial<AgentSubgraphState>,
  messages: BaseMessage[],
  turn: TurnMessages,
): Partial<AgentSubgraphState> {
  const produced = result.messages;
  if (!Array.isArray(produced)) {
    return result;
  }
  let at = produced.length - 1;
  while (at >= 0 && produced[at].getType() !== 'ai') {
    at--;
  }
  const said = produced[at] as AIMessage | undefined;
  if (said == null) {
    return result;
  }
  const again = waitAgain(messages, said, turn);
  const answer = again == null ? said : proposing(said, again.moved, again.returned);
  const put = (message: BaseMessage) => ({
    ...result,
    messages: [
      ...(again?.changes ?? []),
      ...produced.map((other, index) => (index === at ? message : other)),
    ],
  });
  const calls = (answer.tool_calls ?? []).filter(
    (call) => !call.id?.startsWith(Constants.ANTHROPIC_SERVER_TOOL_PREFIX),
  );
  /** A malformed call and a handoff are answered by the SDK as one step. */
  const whole =
    calls.length < 2 ||
    answer.invalid_tool_calls?.length ||
    calls.some((call) => call.name.startsWith(Constants.LC_TRANSFER_TO_));
  const parts = whole ? [] : cutStep(calls, turn);
  if (parts.length < 2) {
    return again == null ? result : put(answer);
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
  return put(cut);
}

const createCallModel = StandardGraph.prototype.createCallModel;

StandardGraph.prototype.createCallModel = function (this: StandardGraph, agentId?: string) {
  const callModel = createCallModel.call(this, agentId);
  return async (state: AgentSubgraphState, config?: RunnableConfig) => {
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
