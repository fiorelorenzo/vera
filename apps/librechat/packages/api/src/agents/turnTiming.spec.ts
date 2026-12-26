/**
 * TENANT-ONLY (LOR-1622). A real run that delegates to a subagent, against a provider double: every model call of the answer is
 * timed, the subagent's marked as such, and a paused answer keeps its calls and gains the wait when it resumes.
 */
import { createServer } from 'http';
import { Providers } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { AddressInfo } from 'net';
import {
  createTurnTimer,
  markTurnStartup,
  timeTurnPhase,
  describeSlowTurn,
} from '~/agents/turnTiming';
import { createRun } from '~/agents/run';
import { buildAbortedResponseMetadata } from '~/agents/usage';

/** What the provider double answers next: a delegation, or text when the script is empty. */
const script: Array<Record<string, unknown> | undefined> = [];

function events(delegation: Record<string, unknown> | undefined, id: number): string {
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
    {
      type: 'content_block_start',
      index: 0,
      content_block: delegation
        ? { type: 'tool_use', id: `toolu_${id}`, name: 'subagent', input: {} }
        : { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: delegation
        ? { type: 'input_json_delta', partial_json: JSON.stringify(delegation) }
        : { type: 'text_delta', text: 'Done.' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: delegation ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

let answered = 0;
const server = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events(script.shift(), ++answered));
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function voice(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    description: id,
    provider: Providers.ANTHROPIC,
    endpoint: Providers.ANTHROPIC,
    instructions: 'You answer.',
    model_parameters: {
      model: 'claude-sonnet-4-5',
      apiKey: 'test-key',
      anthropicApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    },
    tools: [],
    toolDefinitions: [],
    maxContextTokens: 100_000,
    ...extra,
  };
}

it('times each model call of an answer, a subagent’s among them', async () => {
  script.push({ description: 'file it', subagent_type: 'agent_worker' }, undefined, undefined);
  const worker = voice('agent_worker');
  const timer = createTurnTimer({ startedAt: Date.now() });
  const run = await createRun({
    agents: [
      voice('agent_chat', {
        subagents: { enabled: true, allowSelf: false, agent_ids: [worker.id] },
        subagentAgentConfigs: [worker],
      }),
    ],
    conversationId: 'c1',
    runId: 'run-1',
    messages: [],
    signal: new AbortController().signal,
    user: { id: 'user-1' },
    requestBody: { conversationId: 'c1' },
    tokenCounter: (text: unknown) => String(text ?? '').length,
    indexTokenCountMap: {},
    turnTimer: timer,
  } as never);
  await run.processStream({ messages: [new HumanMessage('file the invoices')] }, {
    runName: 'AgentRun',
    configurable: { thread_id: 'c1', user_id: 'user-1' },
    streamMode: 'values',
    version: 'v2',
  } as never);

  const timing = timer.snapshot()!;
  expect(timing.calls.map((call) => call.subagent === true)).toEqual([false, true, false]);
  for (const call of timing.calls) {
    expect(call.firstTokenAt).toBeGreaterThanOrEqual(call.sentAt);
    expect(call.endedAt).toBeGreaterThanOrEqual(call.firstTokenAt!);
  }
  expect(timing.waits).toEqual([]);
});

it('keeps a paused answer’s calls and records how long it waited', () => {
  const earlier = {
    startedAt: 1_000,
    calls: [{ sentAt: 1_100, firstTokenAt: 1_200, endedAt: 1_300 }],
    waits: [],
  };
  const resumed = createTurnTimer({
    startedAt: 9_000,
    paused: { timing: earlier, askedAt: 1_400 },
  }).snapshot()!;

  expect(resumed.startedAt).toBe(1_000);
  expect(resumed.calls).toEqual(earlier.calls);
  expect(resumed.waits).toEqual([{ askedAt: 1_400, answeredAt: expect.any(Number) }]);
});

it('keeps how long each step before the first call took, the first time it ends', () => {
  jest.spyOn(Date, 'now').mockReturnValueOnce(1_400).mockReturnValueOnce(1_900);
  const req: { turnStartedAt: number; turnStartup?: Record<string, number> } = {
    turnStartedAt: 1_000,
  };
  markTurnStartup(req, 'history');
  markTurnStartup(req, 'run');
  markTurnStartup(req, 'history');

  expect(req.turnStartup).toEqual({ history: 400, run: 900 });
  jest.restoreAllMocks();
});

it('reports the calls as they go, for an answer stopped half way', () => {
  const seen: number[] = [];
  const timer = createTurnTimer({
    startedAt: 1,
    onChange: (timing) => seen.push(timing.calls.length),
  });
  const callback = timer.callback(false);
  callback.handleChatModelStart(null, null, 'run-1');
  callback.handleLLMNewToken('a', null, 'run-1');
  callback.handleLLMNewToken('b', null, 'run-1');

  expect(seen).toEqual([1, 1]);
  const stopped = buildAbortedResponseMetadata({ turnTiming: JSON.stringify(timer.snapshot()) });
  expect(stopped?.timing?.calls[0].firstTokenAt).toEqual(expect.any(Number));
});

it('says once when the first model call has answered', () => {
  const onFirstAnswer = jest.fn();
  const callback = createTurnTimer({ startedAt: Date.now(), onFirstAnswer }).callback(false);

  callback.handleChatModelStart({} as never, [], 'one');
  expect(onFirstAnswer).not.toHaveBeenCalled();
  callback.handleLLMNewToken('a', {} as never, 'one');
  callback.handleLLMEnd({} as never, 'one');

  expect(onFirstAnswer).toHaveBeenCalledTimes(1);
});

describe('the line of a slow turn', () => {
  const req = { turnStartedAt: 1_000_000, turnStartup: { initialized: 2500, run: 2800 } };

  it('says where the time went, in numbers only', async () => {
    const turn: typeof req & { turnPhases?: Record<string, number> } = { ...req };
    await timeTurnPhase(turn, 'memory', Promise.resolve());

    expect(describeSlowTurn(turn, { sentAt: 1_003_000, firstTokenAt: 1_004_500 })).toMatch(
      /^Slow turn: 4\.5 s to the model's first answer \(tools 2\.5 s, of which definitions n\/a, run built at 2\.8 s, memory 0\.0 s, instructions n\/a, model 1\.5 s\)$/,
    );
  });

  it('is not written for a turn answered within three seconds', () => {
    expect(describeSlowTurn(req, { sentAt: 1_002_000, firstTokenAt: 1_003_000 })).toBeUndefined();
  });
});
