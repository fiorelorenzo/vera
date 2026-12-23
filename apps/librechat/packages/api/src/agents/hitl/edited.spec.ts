import type { Agents } from 'librechat-data-provider';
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
