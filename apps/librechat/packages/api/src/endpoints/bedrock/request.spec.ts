import http from 'node:http';
import { z } from 'zod';
import { Run, Providers } from '@librechat/agents';
import { tool } from '@langchain/core/tools';
import { fromUtf8, toUtf8 } from '@smithy/util-utf8';
import { EModelEndpoint } from 'librechat-data-provider';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { EventStreamCodec } from '@smithy/eventstream-codec';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { AIMessage, HumanMessage } from '@librechat/agents/langchain/messages';
import type { BaseInitializeParams } from '~/types';
import { initializeBedrock } from './initialize';

/**
 * What a turn of a Claude voice on Bedrock puts on the wire, against a local double of Converse
 * (`POST /model/{modelId}/converse-stream`). The fields are AWS's: `additionalModelRequestFields.thinking`
 * and `.output_config.effort` (adaptive thinking), `top_k`, and `cachePoint` blocks in `tools`,
 * `system` and `messages` (prompt caching). Whether AWS then reads the cache is AWS's to show.
 */
const MODEL = 'eu.anthropic.claude-sonnet-4-6';

const USAGE = {
  inputTokens: 12,
  outputTokens: 5,
  cacheReadInputTokens: 2048,
  cacheWriteInputTokens: 30,
  totalTokens: 2095,
};

const codec = new EventStreamCodec(toUtf8, fromUtf8);
const header = (value: string) => ({ type: 'string' as const, value });
const frame = (type: string, body: object) =>
  Buffer.from(
    codec.encode({
      headers: {
        ':message-type': header('event'),
        ':event-type': header(type),
        ':content-type': header('application/json'),
      },
      body: fromUtf8(JSON.stringify(body)),
    }),
  );

const EVENTS: [string, object][] = [
  ['messageStart', { role: 'assistant' }],
  ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Done.' } }],
  ['contentBlockStop', { contentBlockIndex: 0 }],
  ['messageStop', { stopReason: 'end_turn' }],
  ['metadata', { usage: USAGE, metrics: { latencyMs: 1 } }],
];

interface Block {
  cachePoint?: object;
}

interface Sent {
  path: string;
  authorization: string;
  body: {
    additionalModelRequestFields?: Record<string, unknown>;
    toolConfig: { tools: Block[] };
    system: Block[];
    messages: { content: Block[] }[];
  };
}

interface Usage {
  input_tokens: number;
  input_token_details: Record<string, number>;
}

describe('a Claude voice on Bedrock', () => {
  const sent: Sent[] = [];
  let server: http.Server;
  let endpoint = '';

  const env = process.env;

  beforeAll(async () => {
    process.env = { ...env, BEDROCK_AWS_DEFAULT_REGION: 'eu-central-1' };
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        sent.push({
          path: decodeURIComponent(req.url ?? ''),
          authorization: String(req.headers.authorization),
          body: JSON.parse(Buffer.concat(chunks).toString()),
        });
        res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
        res.end(Buffer.concat(EVENTS.map(([type, body]) => frame(type, body))));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    process.env = env;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    sent.length = 0;
  });

  async function turn(model_parameters: Record<string, unknown>) {
    const params = {
      req: { config: {}, body: {}, user: { id: 'u1' } },
      endpoint: EModelEndpoint.bedrock,
      model_parameters,
      db: { getUserKey: jest.fn() },
    } as unknown as BaseInitializeParams;
    const { llmConfig } = await initializeBedrock(params);
    const client = new BedrockRuntimeClient({
      endpoint,
      region: 'eu-central-1',
      credentials: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'example' },
      requestHandler: new NodeHttpHandler(),
    });
    const usage: Usage[] = [];
    const run = await Run.create({
      runId: 'bedrock-request',
      graphConfig: {
        type: 'standard',
        llmConfig: {
          ...llmConfig,
          provider: Providers.BEDROCK,
          client,
        },
        instructions: 'You answer about homebase.',
        tools: [
          tool(async () => 'ok', {
            name: 'lookup',
            description: 'Looks something up.',
            schema: z.object({ query: z.string() }),
          }),
        ],
      },
      returnContent: true,
      customHandlers: {
        on_chat_model_end: {
          handle: (_event: string, data: { output: { usage_metadata: Usage } }) => {
            usage.push(data.output.usage_metadata);
          },
        },
      },
    } as never);
    await run.processStream(
      {
        messages: [
          new HumanMessage('What did I ask yesterday?'),
          new AIMessage('About the boiler.'),
          new HumanMessage('And what was the answer?'),
        ],
      },
      { configurable: { thread_id: 't1' }, version: 'v2', streamMode: 'values' },
    );
    return usage;
  }

  it('sends thinking, the effort and the three cache points without topK, and reports the cache read', async () => {
    const usage = await turn({ model: MODEL, effort: 'medium', topK: 40 });

    expect(sent).toHaveLength(1);
    const [{ path, authorization, body }] = sent;
    expect(path).toBe(`/model/${MODEL}/converse-stream`);
    expect(authorization).toMatch(/^AWS4-HMAC-SHA256 .*eu-central-1\/bedrock\/aws4_request/);
    expect(body.additionalModelRequestFields).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
    });
    /* Claude refuses `top_k` while it is thinking, so the voice's is left out. */
    expect(body.additionalModelRequestFields).not.toHaveProperty('top_k');
    const cachePoint = { cachePoint: expect.objectContaining({ type: 'default' }) };
    expect(body.toolConfig.tools).toContainEqual(cachePoint);
    expect(body.system).toContainEqual(cachePoint);
    expect(body.messages.flatMap((message) => message.content)).toContainEqual(cachePoint);
    expect(usage[0].input_token_details).toMatchObject({ cache_read: 2048, cache_creation: 30 });
    /* Additive, as the ledger counts Bedrock: the cache is not inside `input_tokens`. */
    expect(usage[0].input_tokens).toBe(12);
  });

  it('sends thinking off and no cache point when the voice says so', async () => {
    await turn({ model: MODEL, thinking: false, promptCache: false, topK: 40 });

    const [{ body }] = sent;
    expect(body.additionalModelRequestFields?.thinking).toBeUndefined();
    expect(body.additionalModelRequestFields?.top_k).toBe(40);
    expect(JSON.stringify(body)).not.toContain('cachePoint');
  });
});
