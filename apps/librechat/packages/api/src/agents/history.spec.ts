import { formatAgentMessages } from '@librechat/agents';
import { Constants, ContentTypes, presentSurface } from 'librechat-data-provider';
import { AIMessage, ToolMessage } from '@librechat/agents/langchain/messages';
import { getBufferString } from '@langchain/core/messages';
import type { TPayload } from '@librechat/agents';
import { checkPresented, presentAsQuestions, presentToolSchema } from './hitl/present';
import {
  attachAskUserQuestionAnswer,
  attachAskUserQuestionAnswers,
  attachAskUserQuestionArgs,
  buildResolvedAskUserQuestion,
} from './hitl/resume';
import { collectRetainedAnswers } from './hitl/answers';
import { withShortCards, withWrittenPresentCalls } from './hitl/presentHistory';
import { buildRunToolSet } from './tools';

describe('agent tool history formatting', () => {
  it('preserves handoff and destination-agent calls as structured pairs', () => {
    const primary = {
      edges: [{ from: 'primary', to: 'researcher', edgeType: 'handoff' as const }],
      toolDefinitions: [{ name: 'primary_tool' }],
    };
    const researcher = {
      toolDefinitions: [{ name: 'research_database' }],
    };
    const transferName = `${Constants.LC_TRANSFER_TO_}researcher`;
    const payload: TPayload = [
      { role: 'user', content: 'Research this topic' },
      {
        role: 'assistant',
        content: [
          {
            type: ContentTypes.TEXT,
            text: 'I delegated the research.',
            tool_call_ids: ['transfer-1', 'research-1'],
          },
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              id: 'transfer-1',
              name: transferName,
              args: '{}',
              output: '',
            },
          },
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              id: 'research-1',
              name: 'research_database',
              args: '{}',
              output: '{"result":"verified"}',
            },
          },
        ],
      },
    ];

    const toolSet = buildRunToolSet(primary, [researcher]);
    const { messages } = formatAgentMessages(payload, undefined, toolSet);
    const assistant = messages[1] as AIMessage;
    const toolMessages = messages.filter(
      (message) => message instanceof ToolMessage,
    ) as ToolMessage[];

    expect(assistant.tool_calls?.map(({ name }) => name)).toEqual([
      transferName,
      'research_database',
    ]);
    expect(JSON.stringify(assistant.content)).not.toContain('Tool:');
    expect(toolMessages.map(({ name }) => name)).toEqual([transferName, 'research_database']);
  });

  /** TENANT-ONLY: the tools `run.ts` adds beside the voice's definitions (`graphTools.ts`). */
  it('keeps a presented card, what was pressed on it and the run file tools', () => {
    const voice = { toolDefinitions: [{ name: 'ask_user_question' }] };
    const pressed = JSON.stringify({
      surface: 'Reply to the plumber',
      pressed: { id: 'send', label: 'Send', action: 'answer' },
      values: { draft: 'Thursday at nine works.' },
    });
    const call = (id: string, name: string, output: string) => ({
      type: ContentTypes.TOOL_CALL,
      tool_call: { id, name, args: '{"questions":[]}', output },
    });
    const payload: TPayload = [
      { role: 'user', content: 'Draft a reply' },
      {
        role: 'assistant',
        content: [
          call('card-1', 'present', pressed),
          /** A pause nobody answered: left, expired or stopped. */
          call('card-2', 'present', ''),
          call('files-1', 'list_run_files', '[]'),
          call('files-2', 'publish_artifact', '{"file_id":"f","filename":"a.txt"}'),
        ],
      },
      { role: 'user', content: 'What did I just send?' },
    ];

    const { messages } = formatAgentMessages(payload, undefined, buildRunToolSet(voice));
    const results = messages.filter((message) => message instanceof ToolMessage) as ToolMessage[];

    expect(results.map(({ tool_call_id }) => tool_call_id)).toEqual([
      'card-1',
      'card-2',
      'files-1',
      'files-2',
    ]);
    expect(results[0].content).toBe(pressed);
    const calls = messages.flatMap((message) => (message as AIMessage).tool_calls ?? []);
    expect(calls.map(({ name }) => name)).toEqual([
      'present',
      'present',
      'list_run_files',
      'publish_artifact',
    ]);
  });

  /** TENANT-ONLY: the rows are the ones the pause and the resume write (`attachAskUserQuestionArgs`, `…Answer`). */
  it('gives the model a paused card as the tool takes it, and the memory agent its outcome', () => {
    const written = {
      title: 'Reply',
      components: [
        { id: 'root', component: 'Column', children: ['note', 'draft'] },
        { id: 'note', component: 'Text', text: { '@path': '/note' } },
        { id: 'draft', component: 'TextField', label: 'Note', value: '' },
      ],
      data: { note: 'Nine works for me. '.repeat(20) },
      questions: [{ label: 'When?', options: ['Now', 'Later'] }],
    };
    const checked = checkPresented(written, new Set());
    const request = presentAsQuestions(checked);
    const part = (id: string) => ({
      type: ContentTypes.TOOL_CALL,
      tool_call: { id, name: 'present', args: '', output: '' },
    });
    /** What the resume route stamps: the answer the person posted, not the tool's words. */
    const output = JSON.stringify({
      answers: { card: '_send', form: JSON.stringify({ draft: 'Now' }) },
      answeredAt: '2026-12-25T10:00:00.000Z',
    });
    const content = attachAskUserQuestionAnswer(
      attachAskUserQuestionArgs([part('sent'), part('left')], request, 'left'),
      request,
      output,
      'sent',
    );
    const stored = JSON.stringify(content);

    const prompt = withWrittenPresentCalls(content);
    const { messages } = formatAgentMessages(
      [{ role: 'assistant', content: prompt }],
      undefined,
      buildRunToolSet({ toolDefinitions: [{ name: 'ask_user_question' }] }),
    );

    const calls = messages.flatMap((message) => (message as AIMessage).tool_calls ?? []);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const args = presentToolSchema.parse(call.args);
      expect(presentSurface(args)?.document).toEqual(checked.document);
    }
    expect(JSON.stringify(content)).toBe(stored);
    const answered = messages.find((message) => message instanceof ToolMessage) as ToolMessage;
    expect(JSON.parse(String(answered.content))).toMatchObject({
      pressed: { label: 'Send', action: 'answer' },
      values: { draft: 'Now' },
    });

    const memory = getBufferString(withShortCards(messages));
    expect(memory).toContain('"pressed":');
    expect(memory).toContain('Now');
    expect(memory).not.toContain('Nine works');
    expect(memory).not.toContain('components');
  });

  /** TENANT-ONLY: the row the resume route writes for a pressed card holds the posted answer, not the tool's words. */
  it('reads what was pressed on a stored card with and without a summary', () => {
    const request = presentAsQuestions(
      checkPresented(
        {
          title: 'Day',
          components: [
            { id: 'root', component: 'Column', children: ['note', 'go'] },
            { id: 'note', component: 'TextField', label: 'Note', value: '' },
            {
              id: 'go',
              component: 'Button',
              child: 'label',
              action: { event: { name: 'answer' } },
            },
            { id: 'label', component: 'Text', text: 'Friday' },
          ],
        },
        new Set(),
      ),
    );
    const stamp = buildResolvedAskUserQuestion(
      {
        payload: { type: 'ask_user_question', tool_call_id: 'card-1', ...request },
      } as unknown as Parameters<typeof buildResolvedAskUserQuestion>[0],
      { answers: { card: 'go', form: JSON.stringify({ note: 'early' }) } },
    );
    const content = attachAskUserQuestionAnswers(
      [{ type: ContentTypes.TOOL_CALL, tool_call: { id: 'card-1', name: 'present' } }],
      stamp == null ? [] : [stamp],
    );
    const outcome = {
      surface: 'Day',
      pressed: { label: 'Friday', action: 'answer' },
      values: { note: 'early' },
    };

    expect(collectRetainedAnswers([{ content }])[0].answers).toEqual([
      { question: 'Card "Day"', answer: 'pressed "Friday", with values {"note":"early"}' },
    ]);
    const { messages } = formatAgentMessages(
      [{ role: 'assistant', content: withWrittenPresentCalls(content) }],
      undefined,
      buildRunToolSet({ toolDefinitions: [{ name: 'ask_user_question' }] }),
    );
    const result = messages.find((message) => message instanceof ToolMessage) as ToolMessage;
    expect(JSON.parse(String(result.content))).toEqual(outcome);
    /** The memory agent reads the stored row, not the prompt's copy. */
    const stored = formatAgentMessages([{ role: 'assistant', content }]).messages;
    expect(getBufferString(withShortCards(stored))).toContain('"pressed":"Friday"');
  });

  it('preserves an authorized MCP wildcard call without a live catalog', () => {
    const primary = {
      historicalToolNames: [`${Constants.mcp_all}${Constants.mcp_delimiter}warehouse`],
    };
    const payload: TPayload = [
      { role: 'user', content: 'Run the saved query' },
      {
        role: 'assistant',
        content: [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              id: 'subagent-1',
              name: `${Constants.SUBAGENT}`,
              args: '{}',
              output: 'Finished the query',
              subagent_content: [
                {
                  type: ContentTypes.TOOL_CALL,
                  tool_call: {
                    id: 'query-1',
                    name: 'run_query_mcp_warehouse',
                    args: '{}',
                    output: '{"rows":1}',
                  },
                },
              ],
            },
          },
        ],
      },
    ];

    const toolSet = buildRunToolSet(primary, null, null, payload);
    const { messages } = formatAgentMessages(payload, undefined, toolSet);

    expect(toolSet).toContain('run_query_mcp_warehouse');
    expect(JSON.stringify(messages)).not.toContain('Tool:');
    expect(messages.some((message) => message instanceof ToolMessage)).toBe(true);
  });
});
