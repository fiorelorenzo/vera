/**
 * TENANT-ONLY. A voice delegates to a voice that hands on to its own helper (`tenant/helpers.mjs` of the host): an action of the helper that
 * asks for approval pauses the chat, and approved, runs once and its answer comes back up both levels.
 */
import { createServer } from 'http';
import { MemorySaver } from '@langchain/langgraph';
import { Providers, GraphEvents } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { ToolExecuteBatchRequest } from '@librechat/agents';
import type { AddressInfo } from 'net';
import { createRun, getRunSubagentTools, getRunSubagentDefinitions } from '~/agents/run';

const mockSaver = new MemorySaver();
jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn(async () => mockSaver),
}));

/** What the provider double answers next: a tool call, or text when it is `undefined`. */
const script: Array<{ name: string; input: Record<string, unknown> } | undefined> = [];
const requests: Array<{ system: unknown; messages: unknown }> = [];

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    requests.push(JSON.parse(body));
    const call = script.shift();
    const id = requests.length;
    const events = [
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
      {
        type: 'content_block_start',
        index: 0,
        content_block: call
          ? { type: 'tool_use', id: `toolu_${id}`, name: call.name, input: {} }
          : { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: call
          ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) }
          : { type: 'text_delta', text: `answer ${id}` },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const GATED = 'guarded_create';

function voice(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    description: id,
    provider: Providers.ANTHROPIC,
    endpoint: Providers.ANTHROPIC,
    instructions: `You are ${id}.`,
    model_parameters: {
      model: 'claude-sonnet-4-5',
      apiKey: 'test-key',
      anthropicApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    },
    tools: [],
    maxContextTokens: 100_000,
    ...extra,
  };
}

/** `id` delegating to the voice `child` builds, resolved only when it is spawned, as the head does. */
function delegating(id: string, childId: string, child: () => Record<string, unknown>) {
  return voice(id, {
    toolDefinitions: [],
    subagents: { enabled: true, allowSelf: false, agent_ids: [childId] },
    lazySubagentConfigs: [
      { ...voice(childId), configId: `${childId}:1`, resolve: async () => child() },
    ],
  });
}

const helper = () =>
  voice('agent_helper', {
    toolDefinitions: [
      { name: GATED, description: 'Create', parameters: { type: 'object', properties: {} } },
    ],
  });

const executed: string[] = [];

function build(resumed: Record<string, unknown> = {}) {
  return createRun({
    ...resumed,
    agents: [
      delegating('agent_chat', 'agent_client', () =>
        delegating('agent_client', 'agent_helper', helper),
      ),
    ],
    conversationId: 'nested',
    runId: 'run-nested',
    messages: [],
    signal: new AbortController().signal,
    hitlCapable: true,
    appConfig: {
      endpoints: {
        agents: { toolApproval: { enabled: true, allow: ['subagent'], ask: [GATED] } },
      },
    },
    user: { id: 'user-1' },
    requestBody: { conversationId: 'nested' },
    tokenCounter: (text: unknown) => String(text ?? '').length,
    indexTokenCountMap: {},
    customHandlers: {
      [GraphEvents.ON_TOOL_EXECUTE]: {
        handle: (_event: string, data: unknown) => {
          const batch = data as ToolExecuteBatchRequest;
          batch.resolve(
            batch.toolCalls.map((call) => {
              executed.push(call.name);
              return { toolCallId: call.id, status: 'success' as const, content: 'created' };
            }),
          );
        },
      },
    },
  } as never);
}

const config = {
  runName: 'AgentRun',
  configurable: { thread_id: 'nested', user_id: 'user-1' },
  streamMode: 'values',
  version: 'v2',
} as never;

it('approves an action two levels down and brings the answer back up', async () => {
  const delegate = (to: string) => ({
    name: 'subagent',
    input: { description: 'create it', subagent_type: to },
  });
  script.push(delegate('agent_client'), delegate('agent_helper'), { name: GATED, input: {} });

  const run = await build();
  await run.processStream({ messages: [new HumanMessage('delegate')] }, config);
  expect(run.getInterrupt()?.payload).toBeDefined();
  expect(executed).toEqual([]);

  const resumed = await build({
    subagentTools: getRunSubagentTools(run),
    subagentDefinitions: getRunSubagentDefinitions(run),
  });
  await resumed.resume([{ type: 'approve' }] as never, config);

  expect(executed).toEqual([GATED]);
  expect(resumed.getInterrupt()).toBeUndefined();
  /** The helper's answer, then the client voice's, then the chat's own: each sees the one below. */
  expect(requests).toHaveLength(6);
  expect(JSON.stringify(requests[4].messages)).toContain('answer 4');
  expect(JSON.stringify(requests[5].messages)).toContain('answer 5');
});
