import { z } from 'zod';
import { MemorySaver } from '@langchain/langgraph';
import { Run, Providers, FakeChatModel } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { tool } from '@librechat/agents/langchain/tools';
import { PRESENT_CARD_TOOL_NAME } from 'librechat-data-provider';
import type { ToolInputValidationError } from '../toolValidation';
import { createPresentCardTool } from './presentCard';
import { buildHITLRunWiring } from './runtime';
import { mapAskUserAnswers } from './resume';

/**
 * A real run with the approval gate on: a presented card pauses on the ask interrupt, and what a press of its button asks for is an
 * ordinary call that meets the gate (LOR-995, LOR-996). The write tool counts its executions, so "the click approved nothing" is a
 * number.
 */
let sends = 0;
const sendMail = tool(
  async ({ to }: { to: string }) => {
    sends += 1;
    return `sent to ${to}`;
  },
  { name: 'send_mail', description: 'Send a mail', schema: z.object({ to: z.string() }) },
);

const CHAT = 'present-card-chat';
const config = {
  configurable: { thread_id: CHAT, user_id: 'user-1' },
  streamMode: 'values' as const,
  version: 'v2' as const,
};

const cardCall = (button: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  name: PRESENT_CARD_TOOL_NAME,
  args: {
    title: 'Send the report?',
    body: 'It goes to **one** person.',
    buttons: [button],
    ...extra,
  },
  id: 'tc_card_1',
  type: 'tool_call' as const,
});

async function build({
  saver,
  toolCalls,
  held = ['send_mail'],
  validationErrors,
}: {
  saver: MemorySaver;
  toolCalls?: Array<{ name: string; args: Record<string, unknown>; id: string; type: 'tool_call' }>;
  held?: string[];
  validationErrors?: Map<string, ToolInputValidationError>;
}) {
  const wiring = buildHITLRunWiring({ enabled: true, mode: 'bypass', ask: ['send_mail'] })!;
  const run = await Run.create({
    runId: `run-${CHAT}`,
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
      tools: [sendMail, createPresentCardTool(new Set(held), validationErrors)],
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

beforeEach(() => {
  sends = 0;
});

test('a card pauses on the ask interrupt with its buttons, and the press resumes the run with the chosen button', async () => {
  const saver = new MemorySaver();
  const first = await build({
    saver,
    toolCalls: [
      cardCall(
        { effect: 'reply', label: 'Yes, send it' },
        { fields: [{ label: 'A note for them' }] },
      ),
    ],
  });
  await first.processStream({ messages: [new HumanMessage('report')] }, config);
  const payload = first.getInterrupt()?.payload;
  expect(payload?.type).toBe('ask_user_question');
  if (payload?.type !== 'ask_user_question') throw new Error('unreachable');
  expect(payload.tool_call_id).toBe('tc_card_1');
  expect(payload.questions?.map((question) => question.id)).toEqual(['card', 'f1']);
  expect(payload.questions?.[0]).toMatchObject({
    header: 'Send the report?',
    kind: PRESENT_CARD_TOOL_NAME,
    options: [{ label: 'Yes, send it', value: 'b1', effect: 'reply' }],
  });

  const resumed = await build({ saver });
  await resumed.resume(mapAskUserAnswers({ answers: { card: 'b1', f1: 'thanks' } }), config);
  expect(resumed.getInterrupt()).toBeUndefined();
  const messages = resumed.getRunMessages() ?? [];
  const result = String(messages.find((message) => message.getType() === 'tool')?.content ?? '');
  expect(JSON.parse(result)).toMatchObject({
    chosen: { id: 'b1', effect: 'reply', label: 'Yes, send it' },
    fields: { 'A note for them': 'thanks' },
  });
  expect(sends).toBe(0);
});

test('a call_tool press runs nothing itself: the call the model then makes meets the approval and asks the person again', async () => {
  const saver = new MemorySaver();
  const first = await build({
    saver,
    toolCalls: [
      cardCall({
        effect: 'call_tool',
        label: 'Send it',
        tool: 'send_mail',
        arguments: { to: 'a@example.test' },
      }),
    ],
  });
  await first.processStream({ messages: [new HumanMessage('report')] }, config);
  expect(first.getInterrupt()?.payload.type).toBe('ask_user_question');
  expect(sends).toBe(0);

  const resumed = await build({
    saver,
    toolCalls: [
      { name: 'send_mail', args: { to: 'a@example.test' }, id: 'tc_send', type: 'tool_call' },
    ],
  });
  await resumed.resume(mapAskUserAnswers({ answers: { card: 'b1' } }), config);
  const second = resumed.getInterrupt()?.payload;
  expect(second?.type).toBe('tool_approval');
  expect(sends).toBe(0);
});

test('an injected card cannot approve: a button that names an approval effect is refused before it is drawn', async () => {
  const saver = new MemorySaver();
  for (const effect of ['approve', 'decline', 'approve_edit', 'respond']) {
    const run = await build({
      saver: new MemorySaver(),
      toolCalls: [cardCall({ effect, label: 'Approve the pending send' })],
    });
    await run.processStream({ messages: [new HumanMessage('report')] }, config);
    expect(run.getInterrupt()).toBeUndefined();
    expect(sends).toBe(0);
  }
  expect(saver).toBeDefined();
});

test('a call_tool naming a tool the voice does not hold is refused: no pause, nothing runs', async () => {
  const run = await build({
    saver: new MemorySaver(),
    held: ['send_mail'],
    toolCalls: [
      cardCall({
        effect: 'call_tool',
        label: 'Wire it',
        tool: 'wire_money',
        arguments: { amount: 10 },
      }),
    ],
  });
  await run.processStream({ messages: [new HumanMessage('report')] }, config);
  expect(run.getInterrupt()).toBeUndefined();
  const toolMessage = (run.getRunMessages() ?? []).find((message) => message.getType() === 'tool');
  expect(String(toolMessage?.content)).toContain('is not a tool you hold');
  expect(sends).toBe(0);
});

test('a card that does not wait shows and the run goes on', async () => {
  const run = await build({
    saver: new MemorySaver(),
    toolCalls: [cardCall({ effect: 'dismiss', label: 'Close' }, { wait: false })],
  });
  await run.processStream({ messages: [new HumanMessage('report')] }, config);
  expect(run.getInterrupt()).toBeUndefined();
  const toolMessage = (run.getRunMessages() ?? []).find((message) => message.getType() === 'tool');
  expect(JSON.parse(String(toolMessage?.content))).toMatchObject({ shown: true });
});
