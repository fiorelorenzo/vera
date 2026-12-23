import type { Agents } from 'librechat-data-provider';
import { createTextWriter } from '~/agents/writer';
import { buildHITLRunWiring } from './runtime';
import { editedCalls, recordEditedArguments } from './edited';

const request: Agents.ToolApprovalRequest = {
  name: 'send_message_mcp_telegram',
  tool_call_id: 'call-1',
  arguments: { chat_id: 42, message: 'at nine', reply_to: 7, intent: 'Say when' },
};

const edit = (editedArguments: Record<string, unknown>) =>
  editedCalls([request], [{ tool_call_id: 'call-1', decision: 'edit', editedArguments }]);

describe('editedCalls', () => {
  it('keeps what differs from the voice’s call, a removed field as null', () => {
    const call = edit({ chat_id: 42, message: 'at ten' }).get('call-1');
    expect(call?.changed).toEqual({ message: 'at ten', reply_to: null });
  });

  it('is empty for a yes and for an edit that changed nothing', () => {
    expect(edit({ chat_id: 42, message: 'at nine', reply_to: 7 }).size).toBe(0);
    expect(editedCalls([request], [{ tool_call_id: 'call-1', decision: 'approve' }]).size).toBe(0);
  });

  it('records what ran on the call, a subagent’s included', () => {
    const inner = { id: 'call-1', name: request.name, args: '{"message":"at nine"}' };
    const content = [
      {
        type: 'tool_call',
        tool_call: { id: 'parent', args: {}, subagent_content: [{ tool_call: inner }] },
      },
    ] as unknown as Agents.MessageContentComplex[];
    recordEditedArguments(content, edit({ message: 'at ten' }));
    expect(inner.args).toBe('{"message":"at ten"}');
  });
});

describe('an edited call whose text the writing model wrote', () => {
  it('tells the voice the whole text that ran, not the changed field alone', async () => {
    const name = 'send_gmail_message_mcp_google';
    const writer = createTextWriter({
      target: async () => null,
      complete: async () => '',
      history: async () => [],
      written: { 'call-1': { model: 'p/m', fields: { body: 'The written body.' } } },
    });
    const ran = { to: 'ada@example.com', subject: 'At ten', body: 'The written body.' };
    const wiring = buildHITLRunWiring(
      { enabled: true },
      {},
      [],
      undefined,
      undefined,
      undefined,
      writer,
      editedCalls(
        [{ name, tool_call_id: 'call-1', arguments: { ...ran, subject: 'At nine' } }],
        [{ tool_call_id: 'call-1', decision: 'edit', editedArguments: ran }],
      ),
    );
    const said: string[] = [];
    for (const matcher of wiring?.hooks.getMatchers('PostToolUse') ?? []) {
      for (const hook of matcher.hooks) {
        const out = await hook(
          {
            hook_event_name: 'PostToolUse',
            runId: 'run-1',
            toolName: name,
            toolInput: ran,
            toolOutput: 'Sent.',
            toolUseId: 'call-1',
          },
          new AbortController().signal,
        );
        said.push(String(out.updatedOutput ?? ''), String(out.additionalContext ?? ''));
      }
    }
    expect(said.join(' ')).toContain('{"subject":"At ten"}');
    expect(said.join(' ')).toContain('The written body.');
  });
});
