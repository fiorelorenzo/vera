import { z } from 'zod';
import { MemorySaver } from '@langchain/langgraph';
import { Run, Providers, FakeChatModel } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { tool } from '@librechat/agents/langchain/tools';
import { PRESENT_TOOL_NAME } from 'librechat-data-provider';
import type { ToolInputValidationError } from '../toolValidation';
import { createPresentTool } from './present';
import { buildHITLRunWiring } from './runtime';
import { mapAskUserAnswers } from './resume';

/**
 * A real run with the approval gate on: a presented surface pauses on the ask interrupt, and what a press of its button asks for is an
 * ordinary call that meets the gate. The write tool counts its executions, so "the click approved nothing" is a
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

const CHAT = 'present-chat';
const config = {
  configurable: { thread_id: CHAT, user_id: 'user-1' },
  streamMode: 'values' as const,
  version: 'v2' as const,
};

const surfaceCall = (event: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  name: PRESENT_TOOL_NAME,
  args: {
    title: 'Send the report?',
    components: [
      { id: 'root', component: 'Column', children: ['note', 'go'] },
      { id: 'note', component: 'TextField', label: 'A note for them', value: '' },
      { id: 'go', component: 'Button', child: 'label', action: { event } },
      { id: 'label', component: 'Text', text: 'Yes, send it' },
    ],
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
      tools: [sendMail, createPresentTool(new Set(held), validationErrors)],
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

const toolResult = (run: Awaited<ReturnType<typeof build>>): string =>
  String((run.getRunMessages() ?? []).find((message) => message.getType() === 'tool')?.content);

test('a surface pauses on the ask interrupt, and the press resumes the run with what was pressed and typed', async () => {
  const saver = new MemorySaver();
  const first = await build({ saver, toolCalls: [surfaceCall({ name: 'answer' })] });
  await first.processStream({ messages: [new HumanMessage('report')] }, config);
  const payload = first.getInterrupt()?.payload;
  if (payload?.type !== 'ask_user_question') throw new Error('the run did not pause');
  expect(payload.tool_call_id).toBe('tc_card_1');
  expect(payload.questions?.map((question) => question.id)).toEqual(['card', 'form']);
  expect(payload.questions?.[0]).toMatchObject({
    header: 'Send the report?',
    kind: PRESENT_TOOL_NAME,
    options: [{ label: 'Yes, send it', value: 'go' }],
  });

  const resumed = await build({ saver });
  await resumed.resume(
    mapAskUserAnswers({ answers: { card: 'go', form: JSON.stringify({ note: 'thanks' }) } }),
    config,
  );
  expect(resumed.getInterrupt()).toBeUndefined();
  expect(JSON.parse(toolResult(resumed))).toMatchObject({
    pressed: { id: 'go', label: 'Yes, send it', action: 'answer' },
    values: { note: 'thanks' },
  });
  expect(sends).toBe(0);
});

test('a call_tool press runs nothing itself: the call the model then makes meets the approval and asks the person again', async () => {
  const saver = new MemorySaver();
  const first = await build({
    saver,
    toolCalls: [
      surfaceCall({
        name: 'call_tool',
        context: { tool: 'send_mail', arguments: { to: 'a@example.test' } },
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
  await resumed.resume(mapAskUserAnswers({ answers: { card: 'go', form: '{}' } }), config);
  expect(resumed.getInterrupt()?.payload.type).toBe('tool_approval');
  expect(sends).toBe(0);
});

test('an injected surface cannot approve: a button that names an approval is refused before it is drawn', async () => {
  for (const name of ['approve', 'decline', 'send_edited']) {
    const run = await build({ saver: new MemorySaver(), toolCalls: [surfaceCall({ name })] });
    await run.processStream({ messages: [new HumanMessage('report')] }, config);
    expect(run.getInterrupt()).toBeUndefined();
    expect(sends).toBe(0);
  }
});

test('a call_tool naming a tool the voice does not hold is refused: no pause, nothing runs', async () => {
  const run = await build({
    saver: new MemorySaver(),
    toolCalls: [surfaceCall({ name: 'call_tool', context: { tool: 'wire_money' } })],
  });
  await run.processStream({ messages: [new HumanMessage('report')] }, config);
  expect(run.getInterrupt()).toBeUndefined();
  expect(toolResult(run)).toContain('is not a tool you hold');
  expect(sends).toBe(0);
});

test('a surface that does not wait shows and the run goes on', async () => {
  const run = await build({
    saver: new MemorySaver(),
    toolCalls: [surfaceCall({ name: 'dismiss' }, { wait: false })],
  });
  await run.processStream({ messages: [new HumanMessage('report')] }, config);
  expect(run.getInterrupt()).toBeUndefined();
  expect(JSON.parse(toolResult(run))).toMatchObject({ shown: true });
});
