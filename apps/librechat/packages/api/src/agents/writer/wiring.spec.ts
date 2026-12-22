import { z } from 'zod';
import { MemorySaver } from '@langchain/langgraph';
import { Run, Providers, FakeChatModel } from '@librechat/agents';
import { tool } from '@librechat/agents/langchain/tools';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { TextWriter, WriterRequest } from './writer';
import { buildHITLRunWiring } from '../hitl/runtime';
import { createPresentTool } from '../hitl/present';
import { mapAskUserAnswers } from '../hitl/resume';
import { createTextWriter } from './writer';

/**
 * A real run with the gate on: the text a person approves on the card, or reads on a draft surface, is the writing model's, and it is
 * the same bytes that run after the pause, with the writing model asked once.
 */
const SEND = 'send_gmail_message_mcp_google';
const DRAFTED = 'hi sam, friday works';
const WRITTEN = 'Hi Sam, Friday works for me.';

const sent: string[] = [];
const sendMail = tool(
  async ({ body }: { to: string; body: string }) => {
    sent.push(body);
    return 'sent';
  },
  {
    name: SEND,
    description: 'Send a mail',
    schema: z.object({ to: z.string(), body: z.string() }),
  },
);

const asked: WriterRequest[] = [];
const writerFor = (carried: Partial<Parameters<typeof createTextWriter>[0]> = {}) =>
  createTextWriter({
    target: async () => 'plan/claude-opus-5',
    complete: async (request) => {
      asked.push(request);
      return JSON.stringify({
        fields: Object.fromEntries(
          Object.keys(JSON.parse(request.user).draft).map((key) => [key, WRITTEN]),
        ),
      });
    },
    history: async () => [{ isCreatedByUser: true, text: 'tell Sam that Friday works' }],
    ...carried,
  });

type Call = { name: string; args: Record<string, unknown>; id: string; type: 'tool_call' };

async function build(chat: string, saver: MemorySaver, writer: TextWriter, toolCalls?: Call[]) {
  const wiring = buildHITLRunWiring(
    { enabled: true, mode: 'bypass', ask: [SEND] },
    {},
    [],
    [],
    new Set(),
    undefined,
    writer,
  )!;
  const run = await Run.create({
    runId: `run-${chat}`,
    graphConfig: {
      type: 'standard',
      llmConfig: {
        provider: Providers.OPENAI,
        model: 'gpt-4o-mini',
        apiKey: 'test-placeholder',
        streaming: true,
        streamUsage: false,
      },
      instructions: 'Use the tools.',
      tools: [sendMail, createPresentTool(new Set([SEND]))],
      compileOptions: { checkpointer: saver },
    },
    returnContent: true,
    customHandlers: {},
    tokenCounter: (text) => String(text ?? '').length,
    indexTokenCountMap: {},
    humanInTheLoop: wiring.humanInTheLoop,
    hooks: wiring.hooks,
  });
  if (!run.Graph) throw new Error('The test run did not initialize its graph.');
  run.Graph.overrideModel = new FakeChatModel({ responses: ['Done.'], toolCalls });
  return run;
}

const config = (chat: string) => ({
  configurable: { thread_id: chat, user_id: 'user-1' },
  streamMode: 'values' as const,
  version: 'v2' as const,
});

beforeEach(() => {
  sent.length = 0;
  asked.length = 0;
});

test('the card and the send carry the writing model’s text, written once across the pause', async () => {
  const saver = new MemorySaver();
  const writer = writerFor();
  const first = await build('card', saver, writer, [
    { name: SEND, args: { to: 'sam@example.com', body: DRAFTED }, id: 'send-1', type: 'tool_call' },
  ]);
  await first.processStream({ messages: [new HumanMessage('run')] }, config('card'));

  const payload = first.getInterrupt()?.payload;
  if (payload?.type !== 'tool_approval') throw new Error('no approval pause');
  expect(payload.action_requests[0].arguments).toEqual({ to: 'sam@example.com', body: WRITTEN });
  expect(sent).toEqual([]);

  /** Another process: nothing in memory but what the pause carried. */
  const resumed = await build(
    'card',
    saver,
    writerFor({ written: writer.written(), settled: ['send-1'] }),
  );
  await resumed.resume({ 'send-1': { type: 'approve' } }, config('card'));
  expect(sent).toEqual([WRITTEN]);
  expect(asked).toHaveLength(1);
});

test('a draft surface shows the written text and answers with it, without writing it again', async () => {
  const saver = new MemorySaver();
  const writer = writerFor();
  const first = await build('surface', saver, writer, [
    {
      name: 'present',
      args: {
        title: 'Send it?',
        components: [
          { id: 'root', component: 'Column', children: ['draft', 'go'] },
          {
            id: 'draft',
            component: 'vera.MessageDraft',
            channel: 'email',
            to: 'sam@example.com',
            body: DRAFTED,
            editable: true,
          },
          {
            id: 'go',
            component: 'Button',
            child: 'label',
            action: { event: { name: 'answer' } },
          },
          { id: 'label', component: 'Text', text: 'Send' },
        ],
      },
      id: 'draft-1',
      type: 'tool_call',
    },
  ]);
  await first.processStream({ messages: [new HumanMessage('run')] }, config('surface'));

  const payload = first.getInterrupt()?.payload;
  if (payload?.type !== 'ask_user_question') {
    throw new Error(`no ask pause: ${JSON.stringify(first.getRunMessages() ?? [])}`);
  }
  expect(JSON.stringify(payload)).toContain(WRITTEN);
  expect(JSON.stringify(payload)).not.toContain(DRAFTED);

  const resumed = await build(
    'surface',
    saver,
    writerFor({ written: writer.written(), settled: ['draft-1'] }),
  );
  await resumed.resume(
    mapAskUserAnswers({ answers: { card: 'go', form: '{}' } }),
    config('surface'),
  );
  const result = resumed.getRunMessages()?.find((message) => message.getType() === 'tool');
  expect(JSON.parse(String(result?.content))).toMatchObject({
    drafts: [{ to: 'sam@example.com', body: WRITTEN }],
  });
  expect(asked).toHaveLength(1);
});
