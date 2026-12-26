/**
 * Messages leave first, over a real run: `createRun`, the SDK's graph, its subagent executor, its approval pause and resume,
 * and a checkpointer. Only the models are scripted, and they decide from the history they are handed.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { HumanMessage } from '@langchain/core/messages';
import { FakeChatModel, GraphEvents } from '@librechat/agents';
import { messageState } from 'librechat-data-provider';
import type { ApprovalMessage } from 'librechat-data-provider';
import type { ToolExecuteBatchRequest, EventHandler } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import type { BaseMessage } from '@langchain/core/messages';
import { buildToolApprovalExecutionConfig } from '../hitl/runtime';
import { resolveToolApprovalResume } from '../hitl/resume';
import { createMessageDescriber } from './describe';
import { bindRunMessages, describePausedMessages, nameMessages, stampMessages } from './pause';
import { createTurnMessages } from './index';
import { editedCalls } from '../hitl/edited';
import { createRun } from '../run';
import { isGoAhead } from './held';
import { sendInOrder } from './send';

jest.setTimeout(60000);

const SEND = 'MessageSendText_mcp_chat';
const PIGEON = 'release_mcp_pigeon';
const READ = 'read_item_mcp_notes';
const WRITE = 'create_item_mcp_notes';
const CHILD = 'agent_worker';

const object = (properties: string[]) => ({
  type: 'object' as const,
  properties: Object.fromEntries(properties.map((name) => [name, { type: 'string' }])),
  required: properties,
});

const definitions = [
  { name: SEND, description: 'Send', parameters: object(['chatId', 'text']) },
  { name: PIGEON, description: 'Release a pigeon', parameters: object(['roost', 'note']) },
  { name: READ, description: 'Read', parameters: object(['key']) },
  { name: WRITE, description: 'Create', parameters: object(['key']) },
];

const appConfig = {
  endpoints: {
    agents: {
      checkpointer: { type: 'mongo' },
      toolApproval: {
        enabled: true,
        allow: ['subagent', READ],
        ask: [SEND, PIGEON, WRITE],
      },
    },
  },
  mcpConfig: {
    chat: {
      messageTools: {
        MessageSendText: {
          channel: 'chat',
          label: 'Chat',
          fields: { to: ['chatId'], text: 'text' },
        },
      },
    },
    /** A channel nobody wrote code for: this entry is all of it. */
    pigeon: {
      messageTools: {
        release: { channel: 'pigeon', label: 'Pigeon', fields: { to: ['roost'], text: 'note' } },
      },
    },
  },
};

type Call = { name: string; args: Record<string, unknown>; id: string; type: 'tool_call' };
const call = (name: string, id: string, args: Record<string, unknown>): Call => ({
  name,
  id,
  args,
  type: 'tool_call',
});
const send = (id: string, text: string) => call(SEND, id, { chatId: 'c1', text });
const subagent = call('subagent', 'tc_sub', { description: 'Look', subagent_type: CHILD });

interface Turn {
  text?: string;
  toolCalls?: Call[];
}
type Script = (history: BaseMessage[]) => Turn;

class ScriptedModel extends FakeChatModel {
  constructor(
    private readonly script: Script,
    private readonly seen: BaseMessage[][],
  ) {
    super({ responses: [''] });
  }

  async *_streamResponseChunks(
    ...[messages, options, manager]: Parameters<FakeChatModel['_streamResponseChunks']>
  ) {
    this.seen.push(messages);
    const { text = '', toolCalls = [] } = this.script(messages);
    const inner = new FakeChatModel({ responses: [text], toolCalls });
    yield* inner._streamResponseChunks(messages, options, manager);
  }
}

/** What ran, in the order it ran, and what the parent's model was handed. */
let ran: string[] = [];
let seen: BaseMessage[][] = [];
let failing = new Set<string>();
/** The sends whose answer is lost on the way back. */
let timingOut = new Set<string>();
let chats = 0;

const executor: EventHandler = {
  handle: (_event, data) => {
    const batch = data as ToolExecuteBatchRequest;
    batch.resolve(
      batch.toolCalls.map((tc) => {
        const what = String(tc.args.text ?? tc.args.note ?? tc.args.key);
        ran.push(`${tc.name.split('_mcp_')[0]}:${what}`);
        const error =
          (failing.delete(what) && 'no network') ||
          (timingOut.delete(what) && 'MCP error -32001: Request timed out');
        return error
          ? { toolCallId: tc.id, status: 'error' as const, content: '', errorMessage: error }
          : { toolCallId: tc.id, status: 'success' as const, content: `done:${what}` };
      }),
    );
  },
};

const agentDefaults = {
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'gpt-4o-mini',
  model_parameters: { model: 'gpt-4o-mini', apiKey: 'test-key' },
  maxContextTokens: 100_000,
  toolContextMap: {},
  tools: [],
  toolDefinitions: definitions,
};

const parent = {
  ...agentDefaults,
  id: 'agent_parent',
  name: 'Parent',
  instructions: 'You are the parent.',
  subagents: { enabled: true, allowSelf: false, agent_ids: [CHILD] },
  lazySubagentConfigs: [
    {
      ...agentDefaults,
      id: CHILD,
      name: 'Worker',
      description: 'Works.',
      configId: 'worker:1',
      resolve: async () => ({ ...agentDefaults, id: CHILD, name: 'Worker', instructions: 'Work.' }),
    },
  ],
};

/** A conversation of the parent over one scripted step, then whatever `after` says. */
function chat(step: Call[], after: Script = () => ({ text: 'Done.' })) {
  const conversationId = `messages-${++chats}`;
  const script: Script = (history) =>
    history.some((message) => message.getType() === 'tool') ? after(history) : { toolCalls: step };
  const childScript: Script = (history) =>
    history.some((message) => message.getType() === 'tool')
      ? { text: 'Found.' }
      : { toolCalls: [call(WRITE, 'tc_child', { key: 'child' })] };
  const config = {
    configurable: {
      thread_id: conversationId,
      checkpoint_ns: '',
      user_id: 'user-1',
      ...buildToolApprovalExecutionConfig('response-1', 1),
    },
    streamMode: 'values' as const,
    version: 'v2' as const,
  };

  /** What the answer's record was told ahead of each send. */
  const leaving: Array<{ after: number; outputs: Record<string, string> }> = [];

  async function build(
    approvedMessages?: string[],
    heldMessages?: string[],
    edited?: ReturnType<typeof editedCalls>,
  ) {
    const run = await createRun({
      agents: [parent] as unknown as Parameters<typeof createRun>[0]['agents'],
      appConfig: appConfig as unknown as Parameters<typeof createRun>[0]['appConfig'],
      runId: 'response-1',
      conversationId,
      messages: [],
      signal: new AbortController().signal,
      hitlCapable: true,
      approvedMessages,
      heldMessages,
      edited,
      onMessageLeaving: async (outputs) => {
        leaving.push({ after: ran.length, outputs: Object.fromEntries(outputs) });
      },
      user: { id: 'user-1' } as unknown as Parameters<typeof createRun>[0]['user'],
      requestBody: { conversationId },
      tokenCounter: (text) => String(text ?? '').length,
      indexTokenCountMap: {},
      customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: executor },
    });
    run.Graph!.overrideModel = new ScriptedModel(script, seen);
    run.Graph!.setSubagentModelOverride(new ScriptedModel(childScript, []));
    return run;
  }

  /** The pause as the client gets it, or nothing when the turn ended. */
  const pauseOf = (run: Awaited<ReturnType<typeof createRun>>) => {
    const interrupt = run.getInterrupt();
    return interrupt == null
      ? undefined
      : (describePausedMessages(
          run,
          interrupt.payload as Agents.ToolApprovalInterruptPayload,
        ) as Agents.ToolApprovalInterruptPayload);
  };

  return {
    leaving,
    async start() {
      const run = await build();
      await run.processStream({ messages: [new HumanMessage('go')] }, config);
      return pauseOf(run)!;
    },
    async decide(
      pause: Agents.ToolApprovalInterruptPayload,
      decisions: Agents.ToolApprovalResolution[],
      options?: { partial?: boolean; typed?: string },
    ) {
      const mapped = resolveToolApprovalResume(pause, decisions, options);
      if ('error' in mapped) {
        throw new Error(mapped.error);
      }
      const run = await build(
        mapped.approved,
        mapped.held,
        editedCalls(pause.action_requests, mapped.decisions),
      );
      await run.resume(mapped.resumeValue, config);
      return pauseOf(run);
    },
  };
}

const yes = (...ids: string[]): Agents.ToolApprovalResolution[] =>
  ids.map((id) => ({ tool_call_id: id, decision: 'approve' }));
const asked = (pause: Agents.ToolApprovalInterruptPayload | undefined) =>
  pause?.action_requests.map((request) => request.tool_call_id);
/** Every result the model is handed follows the one message that made its call. */
const resultsOf = (history: BaseMessage[]) => {
  const at = history.findIndex((message) => message.getType() === 'ai');
  const calls = (history[at] as BaseMessage & { tool_calls?: Call[] }).tool_calls ?? [];
  return {
    calls: calls.map((made) => made.id),
    results: history
      .slice(at + 1, at + 1 + calls.length)
      .map((message) => (message as BaseMessage & { tool_call_id?: string }).tool_call_id),
    assistants: history.filter((message) => message.getType() === 'ai').length,
  };
};

/** The pause and the resume are two runs: what joins them is the checkpointer the head uses. */
let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(() => {
  ran = [];
  seen = [];
  failing = new Set();
  timingOut = new Set();
});

it('sends on its own yes, before the reads and a subagent that asks in the same step', async () => {
  const { start, decide } = chat([send('tc_1', 'one'), call(READ, 'tc_r', { key: 'x' }), subagent]);

  const first = await start();
  expect(asked(first)).toEqual(['tc_1']);
  expect(first.action_requests[0].message).toMatchObject({ channel: 'chat', editable: ['text'] });

  const second = await decide(first, yes('tc_1'));
  /** The send left and the read ran before the subagent's own question, and no model call came between them. */
  expect(ran).toEqual(['MessageSendText:one', 'read_item:x']);
  expect(asked(second)).toEqual(['tc_child']);
  expect(seen).toHaveLength(1);

  expect(await decide(second!, yes('tc_child'))).toBeUndefined();
  expect(ran).toEqual(['MessageSendText:one', 'read_item:x', 'create_item:child']);
  const history = resultsOf(seen[1]);
  expect(history.assistants).toBe(1);
  expect(history.results.sort()).toEqual(history.calls.sort());
});

it('does not hold a read behind a question about something else', async () => {
  const { start } = chat([call(WRITE, 'tc_w', { key: 'w' }), call(READ, 'tc_r', { key: 'x' })]);

  /** Another server, or a read the model wrote first: here the read follows its server's write, so it waits for it. */
  await start();
  expect(ran).toEqual([]);

  const other = chat([call(READ, 'tc_r', { key: 'x' }), call(WRITE, 'tc_w', { key: 'w' })]);
  expect(asked(await other.start())).toEqual(['tc_w']);
  expect(ran).toEqual(['read_item:x']);
});

it('takes a decision for one of several messages and leaves the others waiting', async () => {
  const { start, decide } = chat([send('tc_1', 'one'), send('tc_2', 'two'), send('tc_3', 'three')]);
  const first = await start();
  expect(asked(first)).toEqual(['tc_1', 'tc_2', 'tc_3']);

  const second = await decide(
    first,
    [
      {
        tool_call_id: 'tc_2',
        decision: 'edit',
        editedArguments: { chatId: 'c1', text: 'two, edited' },
      },
    ],
    { partial: true },
  );
  expect(ran).toEqual(['MessageSendText:two, edited']);
  expect(asked(second)).toEqual(['tc_1', 'tc_3']);
  expect(seen).toHaveLength(1);

  const end = await decide(second!, [{ tool_call_id: 'tc_1', decision: 'reject' }, ...yes('tc_3')]);
  expect(end).toBeUndefined();
  expect(ran).toEqual(['MessageSendText:two, edited', 'MessageSendText:three']);
  const history = resultsOf(seen[1]);
  expect(history.assistants).toBe(1);
  expect(history.results.sort()).toEqual(['tc_1', 'tc_2', 'tc_3']);
});

it('stops at a failure, brings back what did not leave and never sends twice', async () => {
  const { start, decide } = chat([send('tc_1', 'one'), send('tc_2', 'two'), send('tc_3', 'three')]);
  failing.add('two');

  const first = await start();
  const second = await decide(first, yes('tc_1', 'tc_2', 'tc_3'));
  expect(ran).toEqual(['MessageSendText:one', 'MessageSendText:two']);
  expect(asked(second)).toEqual(['tc_2', 'tc_3']);
  /** The server's reason alone: the card is what says how many left. */
  expect(second!.action_requests[0].message?.failed).toBe('no network');
  expect(second!.action_requests[1].message?.stopped).toBe(true);
  expect(seen).toHaveLength(1);

  expect(await decide(second!, yes('tc_2', 'tc_3'))).toBeUndefined();
  expect(ran).toEqual([
    'MessageSendText:one',
    'MessageSendText:two',
    'MessageSendText:two',
    'MessageSendText:three',
  ]);
});

it('keeps what the person wrote when a message they changed has to be tried again', async () => {
  const { start, decide } = chat([send('tc_1', 'one'), send('tc_2', 'two')]);
  failing.add('two, mine');

  const second = await decide(await start(), [
    ...yes('tc_1'),
    {
      tool_call_id: 'tc_2',
      decision: 'edit',
      editedArguments: { chatId: 'c2', text: 'two, mine' },
    },
  ]);
  expect(second!.action_requests[0].arguments).toEqual({ chatId: 'c2', text: 'two, mine' });

  expect(await decide(second!, yes('tc_2'))).toBeUndefined();
  expect(ran).toEqual([
    'MessageSendText:one',
    'MessageSendText:two, mine',
    'MessageSendText:two, mine',
  ]);
  const step = seen[1].find((message) => message.getType() === 'ai') as BaseMessage & {
    tool_calls?: Call[];
  };
  expect(step.tool_calls?.[1].args).toEqual({ chatId: 'c2', text: 'two, mine' });
});

it('holds a send that may have left until a press that says it may arrive twice', async () => {
  const { start, decide, leaving } = chat([send('tc_1', 'one'), send('tc_2', 'two')]);
  timingOut.add('one');

  const second = await decide(await start(), yes('tc_1', 'tc_2'));
  expect(second!.action_requests[0].message?.unknown).toContain('timed out');
  expect(second!.action_requests[1].message?.stopped).toBe(true);
  /** Before the first left, the record was told what a restart would leave: one maybe out, one not tried. */
  expect(leaving[0].after).toBe(0);
  expect(messageState(leaving[0].outputs.tc_1)).toBe('unknown');
  expect(messageState(leaving[0].outputs.tc_2)).toBe('not_sent');

  await expect(decide(second!, yes('tc_1', 'tc_2'))).rejects.toThrow('arrive twice');
  const third = await decide(second!, yes('tc_1', 'tc_2'), { typed: 'manda' });
  expect(ran).toEqual(['MessageSendText:one', 'MessageSendText:two']);
  expect(asked(third)).toEqual(['tc_1']);

  expect(
    await decide(third!, [{ tool_call_id: 'tc_1', decision: 'approve', twice: true }]),
  ).toBeUndefined();
  expect(ran).toEqual(['MessageSendText:one', 'MessageSendText:two', 'MessageSendText:one']);
});

it('keeps the doubt of one that may have left, however long it goes on waiting', async () => {
  let again = false;
  const { start, decide } = chat([send('tc_1', 'one'), send('tc_2', 'two')], () => {
    if (!again) {
      return { text: 'It says one.' };
    }
    again = false;
    return { toolCalls: [send('tc_new', 'one')] };
  });
  timingOut.add('one');
  const second = await decide(await start(), yes('tc_1', 'tc_2'));
  const doubted = async (pause: Agents.ToolApprovalInterruptPayload | undefined, id: string) => {
    expect(asked(pause)).toEqual([id]);
    expect(pause!.action_requests[0].message?.unknown).toContain('timed out');
    await expect(decide(pause!, yes(id))).rejects.toThrow('arrive twice');
  };

  /** Only the other one is decided, then a question is written, then the voice writes the same message once more. */
  const third = await decide(second!, yes('tc_2'), { partial: true });
  await doubted(third, 'tc_1');
  const fourth = await decide(third!, [], { typed: 'what does it say?' });
  await doubted(fourth, 'tc_1');
  again = true;
  await doubted(await decide(fourth!, [], { typed: 'write it once more' }), 'tc_new');
  expect(ran).toEqual(['MessageSendText:one', 'MessageSendText:two']);
});

it.each([
  ['another person', 'c2', ['tc_1', 'tc_new']],
  ['the same person', 'c1', ['tc_new']],
])('a message written since, to %s', async (_who, chatId, waiting) => {
  let wrote = false;
  const { start, decide } = chat([send('tc_1', 'one')], (history) => {
    if (wrote || !history.some((message) => String(message.content).includes('message held'))) {
      return { text: 'Done.' };
    }
    wrote = true;
    return { toolCalls: [call(SEND, 'tc_new', { chatId, text: 'new' })] };
  });

  const second = await decide(await start(), yes('tc_1'), { typed: 'write to someone too' });
  expect(asked(second)).toEqual(waiting);
  expect(await decide(second!, yes(...waiting))).toBeUndefined();
  expect(ran).toEqual(waiting.map((id) => `MessageSendText:${id === 'tc_1' ? 'one' : 'new'}`));
});

it('names a recipient only from a record that is theirs', async () => {
  const run = {};
  const { turn } = createTurnMessages({
    servers: appConfig.mcpConfig,
    agents: [],
    asks: () => false,
  });
  bindRunMessages(run, turn);
  const read = JSON.stringify([
    { organizer: 'c1', name: 'Weekly sync' },
    { id: 'c2', name: 'Rossi', title: 'Manager' },
    { id: 'c3', title: 'Board' },
  ]);
  const sends: Array<{ id: string; name: string; args: object; message?: ApprovalMessage }> = [
    'c1',
    'c2',
    'c3',
  ].map((chatId) => ({ id: chatId, name: SEND, args: { chatId, text: 'x' } }));
  const parts = [
    { type: 'tool_call', tool_call: { id: 'r', name: 'list_mcp_chat', output: read } },
    ...sends.map((tool_call) => ({ type: 'tool_call', tool_call })),
  ];
  await nameMessages(run, parts, { servers: async () => ({}), call: async () => undefined });
  stampMessages(run, parts);
  expect(sends.map((made) => made.message?.names)).toEqual([undefined, { c2: 'Rossi' }, undefined]);
});

it('answers what is written instead of a yes, keeps the card, and takes a plain go-ahead', async () => {
  const { start, decide } = chat([send('tc_1', 'one'), send('tc_2', 'two')], (history) => ({
    text: history.some((message) => String(message.content).includes('message held'))
      ? 'It says hello.'
      : 'Done.',
  }));
  const first = await start();

  const second = await decide(first, yes('tc_1', 'tc_2'), { typed: 'what does the second say?' });
  expect(ran).toEqual([]);
  expect(seen).toHaveLength(2);
  expect(asked(second)).toEqual(['tc_1', 'tc_2']);

  expect(await decide(second!, yes('tc_1', 'tc_2'), { typed: 'Ok, manda!' })).toBeUndefined();
  expect(ran).toEqual(['MessageSendText:one', 'MessageSendText:two']);
});

it('gives an invented channel everything from its one entry', async () => {
  const release = (id: string, note: string) => call(PIGEON, id, { roost: 'r1', note });
  const { start, decide } = chat([release('tc_1', 'first'), release('tc_2', 'second'), subagent]);

  const first = await start();
  expect(asked(first)).toEqual(['tc_1', 'tc_2']);
  expect(first.action_requests[0].message).toEqual({
    channel: 'pigeon',
    label: 'Pigeon',
    fields: { to: ['roost'], text: 'note' },
    editable: ['note'],
  });
  await decide(first, yes('tc_1', 'tc_2'));
  expect(ran).toEqual(['release:first', 'release:second']);
});

it('calls what a card shows in the words of the person’s language', () => {
  const servers = {
    chat: {
      messageTools: {
        release: {
          channel: 'chat',
          label: 'Chat',
          fields: { to: ['chatId'], details: ['silent'] },
          labels: { silent: { en: 'Without notification', it: 'Senza notifica' } },
        },
      },
    },
  };
  const labels = (language?: 'en' | 'it') =>
    createMessageDescriber(servers, undefined, language)('release_mcp_chat')?.labels;
  expect(labels('it')).toEqual({ silent: 'Senza notifica' });
  expect(labels()).toEqual({ silent: 'Without notification' });
});

describe('a connector nobody described', () => {
  const schema = (properties: Record<string, unknown>, required: string[]) => ({
    type: 'object',
    properties,
    required,
  });
  const text = { type: 'string' };
  const describer = (parameters: unknown) => createMessageDescriber(undefined, () => parameters);

  it('is a message when its name and schema prove it', () => {
    const found = describer(schema({ to: text, body: text, subject: text }, ['to', 'body']))(
      'send_email_mcp_acme',
    );
    expect(found?.fields).toEqual({ to: ['to'], text: 'body', subject: 'subject' });
    expect(found?.editable).toEqual(['body', 'subject']);
  });

  it.each([
    ['a name that sends nothing', 'create_message_mcp_acme', schema({ to: text, body: text }, [])],
    ['a draft', 'send_message_draft_mcp_acme', schema({ to: text, body: text }, [])],
    [
      'two candidates for the text',
      'send_message_mcp_acme',
      schema({ to: text, text, body: text }, []),
    ],
    ['no recipient', 'send_message_mcp_acme', schema({ body: text }, ['body'])],
    [
      'something else it needs',
      'send_message_mcp_acme',
      schema({ to: text, body: text, amount: text }, ['amount']),
    ],
    ['no schema', 'send_message_mcp_acme', undefined],
  ])('is an ordinary call for %s', (_what, name, parameters) => {
    expect(describer(parameters)(name)).toBeUndefined();
  });
});

it('reads a plain go-ahead and nothing else as a yes', () => {
  for (const yesWords of ['manda', 'Ok, manda!', 'sì, manda', 'send it', 'Invia.']) {
    expect(isGoAhead(yesWords)).toBe(true);
  }
  for (const other of [
    'non manda',
    'manda ❌',
    'manda 👎',
    'manda?',
    'manda solo il primo',
    'ok',
    'send it tomorrow',
    '',
  ]) {
    expect(isGoAhead(other)).toBe(false);
  }
});

it('sends nothing more once the turn is stopped, and says which left', async () => {
  const stop = new AbortController();
  const left: string[] = [];
  const handler = sendInOrder(
    {
      handle: (_event, data) => {
        const batch = data as ToolExecuteBatchRequest;
        left.push(batch.toolCalls[0].id);
        stop.abort();
        batch.resolve([{ toolCallId: batch.toolCalls[0].id, status: 'success', content: 'ok' }]);
      },
    },
    {
      describe: createMessageDescriber(appConfig.mcpConfig),
      asks: () => false,
      approved: new Set(),
      held: new Set(),
      edited: new Map(),
      returned: new Map(),
      named: new Map(),
      read: new Map(),
      holds: () => false,
    },
    { signal: stop.signal },
  );

  const results = await new Promise<{ errorMessage?: string }[]>((resolve, reject) => {
    void handler.handle(GraphEvents.ON_TOOL_EXECUTE, {
      toolCalls: [send('tc_1', 'one'), send('tc_2', 'two')],
      resolve,
      reject,
    } as unknown as ToolExecuteBatchRequest);
  });

  expect(left).toEqual(['tc_1']);
  expect(messageState(`Error: ${results[1].errorMessage}`)).toBe('not_sent');
  expect(results[1].errorMessage).toContain('1 of the 2 left');
});
