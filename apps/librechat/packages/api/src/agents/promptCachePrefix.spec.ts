/**
 * TENANT-ONLY (LOR-1617). What the prompt cache sees: two consecutive requests of a chat and the one after a skill load or a
 * `tool_search`, sent by a real run to a provider double and rearranged the way the subscription proxy does it (the system prompt
 * moves after the leading user messages). The request up to and including the system prompt has to be byte for byte the same.
 */
import { createServer } from 'http';
import {
  Providers,
  GraphEvents,
  formatAgentMessages,
  ToolSearchToolDefinition,
} from '@librechat/agents';
import { AIMessage, HumanMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import type { ToolExecuteBatchRequest, ToolExecuteResult, LCTool } from '@librechat/agents';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { AddressInfo } from 'net';
import { createRun } from '~/agents/run';

interface Block {
  cache_control?: unknown;
  [key: string]: unknown;
}

interface Request {
  system: Block[];
  tools: Block[];
  messages: Array<{ role: string; content: string | Block[] }>;
}

interface Call {
  name: string;
  input: Record<string, unknown>;
}

const LOOKUP = 'lookup_mcp_docs';

/** What the provider double answers next: a tool call, or text when the script is empty. */
let script: Call[] = [];
const requests: Request[] = [];
/** The double answers like a gateway that does not take deferred tools. */
let refuseDeferred = false;
let skillBody = 'File each invoice by month.';

function events(call: Call | undefined, id: number): string {
  const block = call
    ? { type: 'tool_use', id: `toolu_${id}`, name: call.name, input: {} }
    : { type: 'text', text: '' };
  const delta = call
    ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) }
    : { type: 'text_delta', text: 'Done.' };
  return [
    {
      type: 'message_start',
      message: {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    if (refuseDeferred && body.includes('"defer_loading"')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"invalid_request_error","message":"no"}}');
      return;
    }
    requests.push(JSON.parse(body) as Request);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events(script.shift(), requests.length));
  });
});

beforeAll(async () => {
  /** The double stands for the subscription proxy: a `baseURL` of its own that takes deferred tools. */
  const served = { providerKind: 'subscription' };
  process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
    anthropic: { 'claude-sonnet-4-5': served, 'claude-3-5-haiku-20241022': served },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  delete process.env.TENANT_MODEL_PROVIDERS;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  requests.length = 0;
  script = [];
  refuseDeferred = false;
  skillBody = 'File each invoice by month.';
});

const handler = {
  handle: (_event: string, data: unknown) => {
    const batch = data as ToolExecuteBatchRequest;
    batch.resolve(
      batch.toolCalls.map((call): ToolExecuteResult => {
        if (call.name === 'tool_search') {
          return {
            toolCallId: call.id,
            status: 'success',
            content: JSON.stringify({ found: 1, tools: [{ name: LOOKUP }] }),
            artifact: { tool_references: [{ tool_name: LOOKUP }] },
          };
        }
        return {
          toolCallId: call.id,
          status: 'success',
          content: 'Skill loaded.',
          injectedMessages: [{ role: 'user', content: skillBody, isMeta: true }],
        };
      }),
    );
  },
};

/** A chat voice with one tool behind `tool_search`, listed first so that loading it can move the others. */
function voice(extra: Record<string, unknown> = {}) {
  const parameters = { type: 'object', properties: {} } as const;
  const definitions: LCTool[] = [
    { name: LOOKUP, description: 'Look up a document', parameters, defer_loading: true },
    { name: 'skill', description: 'Load a skill', parameters },
    { ...ToolSearchToolDefinition },
  ];
  return {
    id: 'agent_chat',
    provider: Providers.ANTHROPIC,
    endpoint: Providers.ANTHROPIC,
    instructions: 'You are the chat voice.',
    additional_instructions: 'Skills you can load: filing.',
    turnTimeInstruction: `Current date and time: ${requests.length}`,
    dynamicToolContextMap: { web_search: `Conversation Date & Time: ${requests.length}` },
    model_parameters: {
      model: 'claude-sonnet-4-5',
      promptCache: true,
      apiKey: 'test-key',
      anthropicApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    },
    tools: [],
    hasDeferredTools: true,
    toolDefinitions: definitions,
    toolRegistry: new Map(definitions.map((definition) => [definition.name, definition])),
    maxContextTokens: 100_000,
    ...extra,
  };
}

async function turn(
  messages: BaseMessage[],
  calls: Call[],
  extra?: Record<string, unknown>,
): Promise<void> {
  script = [...calls];
  const run = await createRun({
    agents: [voice(extra)],
    conversationId: 'c1',
    runId: `run-${requests.length}`,
    messages,
    signal: new AbortController().signal,
    user: { id: 'user-1' },
    requestBody: { conversationId: 'c1' },
    tokenCounter: (message: unknown) => String(message ?? '').length,
    indexTokenCountMap: {},
    customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: handler },
    turnsCarryTime: true,
  } as never);
  await run.processStream({ messages }, {
    runName: 'AgentRun',
    configurable: { thread_id: `c1-${requests.length}`, user_id: 'user-1' },
    streamMode: 'values',
    version: 'v2',
  } as never);
}

/** As the provider reads a block: cache markers are not content, and a string is one text block. */
const bare = ({ cache_control: _marker, ...block }: Block): Block => block;
const content = (value: string | Block[]): Block[] =>
  typeof value === 'string' ? [{ type: 'text', text: value }] : value.map(bare);

/** The proxy's rule: the caller's system blocks go after the run of user messages that opens the history. */
function relocate(request: Request) {
  const messages = request.messages.map((m) => ({ role: m.role, content: content(m.content) }));
  let at = messages.findIndex((m) => m.role === 'user') + 1;
  while (messages[at]?.role === 'user') {
    at += 1;
  }
  const system = request.system.map((block) => ({ role: 'system', content: [bare(block)] }));
  return {
    /** A deferred tool is no part of what the provider caches. */
    tools: request.tools.filter((tool) => tool.defer_loading !== true).map(bare),
    messages: [...messages.slice(0, at), ...system, ...messages.slice(at)],
    cachedMessages: at + system.length,
  };
}

/** The bytes up to and including the system prompt of `earlier`, and the same span of `later`. */
function prefixes(earlier: Request, later: Request): [string, string] {
  const before = relocate(earlier);
  const after = relocate(later);
  const span = (request: ReturnType<typeof relocate>) =>
    JSON.stringify([request.tools, request.messages.slice(0, before.cachedMessages)]);
  return [span(before), span(after)];
}

/** The names a request lists as deferred. */
const deferred = (request: Request) =>
  request.tools.filter((tool) => tool.defer_loading === true).map((tool) => tool.name);

/** The content of each tool result of a request. */
const toolResults = (request: Request) =>
  request.messages
    .flatMap((message) => content(message.content))
    .filter((block) => block.type === 'tool_result')
    .map((block) => block.content);

const first = () => new HumanMessage('[Sent Monday, 10:00]\nfile the invoices');
const second = () => new HumanMessage('[Sent Monday, 10:02]\nand the receipts');

describe('the prompt cache prefix of a chat', () => {
  it('holds after a skill load and on the second message', async () => {
    await turn([first()], [{ name: 'skill', input: { skillName: 'filing' } }]);
    await turn([first(), new AIMessage('Done.'), second()], []);

    const [opening, afterSkill, nextMessage] = requests;
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(afterSkill.messages)).toContain(skillBody);
    expect(prefixes(opening, afterSkill)[1]).toBe(prefixes(opening, afterSkill)[0]);
    expect(prefixes(opening, nextMessage)[1]).toBe(prefixes(opening, nextMessage)[0]);
  });

  it('adds a tool a skill names as deferred and refers to it', async () => {
    skillBody = `Look things up with ${LOOKUP}.`;
    await turn([first()], [{ name: 'skill', input: { skillName: 'filing' } }]);

    const [opening, afterSkill] = requests;
    expect(deferred(opening)).toEqual(['deferred_placeholder']);
    expect(deferred(afterSkill)).toEqual(['deferred_placeholder', LOOKUP]);
    expect(relocate(afterSkill).tools).toEqual(relocate(opening).tools);
    expect(toolResults(afterSkill)).toEqual([[{ type: 'tool_reference', tool_name: LOOKUP }]]);
  });

  it('appends the tool a skill names for a model without deferred loading', async () => {
    skillBody = `Look things up with ${LOOKUP}.`;
    await turn([first()], [{ name: 'skill', input: { skillName: 'filing' } }], {
      model_parameters: { ...voice().model_parameters, model: 'claude-3-5-haiku-20241022' },
    });

    const [opening, afterSkill] = requests.map(relocate);
    expect(opening.tools.map((tool) => tool.name)).not.toContain(LOOKUP);
    expect(afterSkill.tools.slice(0, -1)).toEqual(opening.tools);
    expect(afterSkill.tools[afterSkill.tools.length - 1].name).toBe(LOOKUP);
  });

  it('answers without deferred tools when the provider refuses them', async () => {
    refuseDeferred = true;
    await turn([first()], [{ name: 'tool_search', input: { query: 'docs' } }]);

    const [, found] = requests;
    expect(requests).toHaveLength(2);
    expect(found.tools.map((tool) => tool.name)).toContain(LOOKUP);
  });

  it('keeps the tool a skill named listed on the next message', async () => {
    skillBody = `Look things up with ${LOOKUP}.`;
    await turn([first()], [{ name: 'skill', input: { skillName: 'filing' } }]);
    /** The history as the next turn rebuilds it, the skill's body included. */
    const { messages } = formatAgentMessages(
      [
        { role: 'user', content: '[Sent Monday, 10:00]\nfile the invoices' },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              tool_call: {
                id: 'toolu_1',
                name: 'skill',
                args: { skillName: 'filing' },
                output: 'Skill loaded.',
              },
            },
            { type: 'text', text: 'Done.' },
          ],
        },
        { role: 'user', content: '[Sent Monday, 10:02]\nand the receipts' },
      ],
      {},
      undefined,
      new Map([['filing', skillBody]]),
    );
    await turn(messages, []);

    const [, afterSkill, nextMessage] = requests;
    expect(nextMessage.tools.map(bare)).toEqual(afterSkill.tools.map(bare));
    expect(deferred(nextMessage)).toContain(LOOKUP);
    expect(prefixes(afterSkill, nextMessage)[1]).toBe(prefixes(afterSkill, nextMessage)[0]);
  });

  it('tells a self-spawned subagent the time', async () => {
    await turn(
      [first()],
      [{ name: 'subagent', input: { description: 'sort them', subagent_type: 'self' } }],
      { subagents: { enabled: true, allowSelf: true } },
    );

    const [parent, child] = requests;
    expect(JSON.stringify(parent.system)).not.toContain('Current date and time');
    expect(JSON.stringify(child.system)).toContain('Current date and time: 0');
  });

  it('holds on the message after a tool was found', async () => {
    await turn([first()], [{ name: 'tool_search', input: { query: 'docs' } }]);
    await turn(
      [
        first(),
        new AIMessage({
          content: '',
          tool_calls: [{ id: 'toolu_1', name: 'tool_search', args: { query: 'docs' } }],
        }),
        new ToolMessage({
          name: 'tool_search',
          tool_call_id: 'toolu_1',
          content: JSON.stringify({ found: 1, tools: [{ name: LOOKUP }] }),
        }),
        new AIMessage('Done.'),
        second(),
      ],
      [],
    );

    const [opening, found, nextMessage] = requests;
    for (const request of [found, nextMessage]) {
      expect(deferred(request)).toEqual(['deferred_placeholder', LOOKUP]);
      expect(toolResults(request)).toEqual([[{ type: 'tool_reference', tool_name: LOOKUP }]]);
    }
    expect(prefixes(opening, found)[1]).toBe(prefixes(opening, found)[0]);
    expect(prefixes(opening, nextMessage)[1]).toBe(prefixes(opening, nextMessage)[0]);
  });
});
