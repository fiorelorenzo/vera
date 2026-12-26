import { markUnsent, unsentOnExpiry } from './unsent';

const send = (id: string, extra: object = {}) => ({
  type: 'tool_call',
  tool_call: { id, name: 'send_mcp_pigeon', message: { channel: 'pigeon' }, ...extra },
});
const outputsOf = (parts: unknown): (string | undefined)[] =>
  (parts as { tool_call?: { output?: string; subagent_content?: unknown } }[]).flatMap((part) => [
    part.tool_call?.output,
    ...(part.tool_call?.subagent_content ? outputsOf(part.tool_call.subagent_content) : []),
  ]);

describe('markUnsent', () => {
  test('marks the waiting messages, a delegated one too, and leaves what has a result', () => {
    const content = [
      send('left', { output: 'ok' }),
      send('waits'),
      { type: 'tool_call', tool_call: { id: 'read', name: 'read_mcp_pigeon' } },
      {
        type: 'tool_call',
        tool_call: { id: 'run', name: 'subagent', subagent_content: [send('nested')] },
      },
    ];
    const [left, waits, read, , nested] = outputsOf(markUnsent(content, 'stopped'));
    expect(left).toBe('ok');
    expect(waits).toBe('[message not sent] Not sent: stopped.');
    expect(read).toBeUndefined();
    expect(nested).toBe('[message not sent] Not sent: stopped.');
  });

  test('knows a message by the pause when the part says nothing of it', () => {
    const content = [{ type: 'tool_call', tool_call: { id: 'a', name: 'send_mcp_pigeon' } }];
    const marked = markUnsent(content, 'stopped', {
      type: 'tool_approval',
      action_requests: [
        {
          name: 'send_mcp_pigeon',
          tool_call_id: 'a',
          arguments: {},
          message: { channel: 'pigeon', label: 'Pigeon', fields: { to: ['loft'] }, editable: [] },
        },
      ],
      review_configs: [],
    });
    expect(outputsOf(marked)[0]).toContain('[message not sent]');
  });

  test('hands back the same answer when nothing waits', () => {
    const content = [send('left', { output: 'ok' })];
    expect(markUnsent(content, 'stopped')).toBe(content);
  });
});

it('saves an expired question as not sent, then settles what else the pause owed', async () => {
  const getMessages = jest.fn().mockResolvedValue([{ content: [send('waits')] }]);
  const updateMessage = jest.fn().mockResolvedValue(undefined);
  const then = jest.fn();
  const job = { userId: 'u1', responseMessageId: 'm1' } as Parameters<
    ReturnType<typeof unsentOnExpiry>
  >[1];

  await unsentOnExpiry({ getMessages, updateMessage }, then)('s1', job);

  expect(getMessages).toHaveBeenCalledWith({ user: 'u1', messageId: 'm1' }, 'content');
  expect(outputsOf(updateMessage.mock.calls[0][1].content)[0]).toContain('[message not sent]');
  expect(then).toHaveBeenCalledWith('s1', job);
});
