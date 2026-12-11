const {
  RETURNED_HEADER,
  parseResume,
  latestTurnUsed,
  resumeConversation,
} = require('../tenantResume');

const call = (name) => ({ type: 'tool_call', tool_call: { name, args: '{}' } });

const thread = [
  { messageId: 'u1', parentMessageId: null, isCreatedByUser: true, content: [] },
  {
    messageId: 'a1',
    parentMessageId: 'u1',
    isCreatedByUser: false,
    content: [call('click_mcp_browser')],
  },
  { messageId: 'u2', parentMessageId: 'a1', isCreatedByUser: true, content: [] },
  {
    messageId: 'a2',
    parentMessageId: 'u2',
    isCreatedByUser: false,
    content: [call('request_handoff_mcp_dispatch'), { type: 'text', text: 'Take the screen' }],
  },
];

function deps({ convo = { agent_id: 'agent-chat' }, messages = thread } = {}) {
  const enqueued = [];
  return {
    enqueued,
    getConvo: async () => convo,
    getMessages: async () => messages,
    leafOf: (list) => list[list.length - 1] ?? null,
    getUser: async () => ({ role: 'USER', tenantId: 't1' }),
    enqueue: async (envelope, options) => enqueued.push({ envelope, options }),
    createEnvelope: (input) => input,
  };
}

const request = (over = {}) =>
  parseResume({
    kind: 'handoff',
    conversationId: 'conv-1',
    requestedBy: 'assistant',
    profile: 'personal',
    handoffId: 'h-1',
    mount: 'browser',
    label: 'personale',
    answer: 'Ho finito',
    ...over,
  });

describe('parseResume', () => {
  it('refuses a malformed conversation, an unknown requester and a take-control with no mount', () => {
    expect(request({ conversationId: '../x' }).error).toBeDefined();
    expect(request({ requestedBy: 'worker:run-1' }).error).toBeDefined();
    expect(request({ requestedBy: 'person', mount: undefined }).error).toBeDefined();
  });

  it("keeps the host's own line for a held resume that does not start", () => {
    expect(request({ fallback: '  Handoff chiuso. Scrivimi qui per riprendere.  ' }).fallback).toBe(
      'Handoff chiuso. Scrivimi qui per riprendere.',
    );
    expect(request().fallback).toBeNull();
  });
});

describe('latestTurnUsed', () => {
  it('reads only the turn after the person last wrote', () => {
    expect(latestTurnUsed(thread, thread[3], 'dispatch')).toBe(true);
    expect(latestTurnUsed(thread, thread[3], 'browser')).toBe(false);
    expect(latestTurnUsed(thread.slice(0, 2), thread[1], 'browser')).toBe(true);
  });
});

describe('resumeConversation', () => {
  it('admits a continue under the leaf, as the person, with the system line as input', async () => {
    const d = deps();
    await expect(resumeConversation('user-1', request(), d)).resolves.toEqual({ resumed: true });
    const [{ envelope, options }] = d.enqueued;
    expect(envelope).toMatchObject({
      mode: 'continue',
      deliveryId: 'handoff-h-1',
      principal: { id: 'user-1', role: 'USER', tenantId: 't1' },
      target: { agentId: 'agent-chat', conversationId: 'conv-1', parentMessageId: 'a2' },
      event: { id: 'handoff-h-1', source: { id: 'handoff', type: 'tenant' } },
    });
    const [header, payload] = envelope.input.split('\n');
    expect(header).toBe(RETURNED_HEADER);
    expect(JSON.parse(payload)).toEqual({
      kind: 'browser_returned',
      browser: 'personale',
      profile: 'personal',
      answer: 'Ho finito',
    });
    expect(options).toEqual({ orderingKey: 'conv-1' });
  });

  it('resumes a take-control only when the latest turn used that browser', async () => {
    const unused = deps();
    await expect(
      resumeConversation('user-1', request({ requestedBy: 'person', mount: 'browser' }), unused),
    ).resolves.toMatchObject({ resumed: false, status: 200 });
    expect(unused.enqueued).toHaveLength(0);

    const used = deps({ messages: thread.slice(0, 2) });
    await expect(
      resumeConversation('user-1', request({ requestedBy: 'person', mount: 'browser' }), used),
    ).resolves.toEqual({ resumed: true });
  });

  it('does not resume a conversation that is gone or has no agent', async () => {
    await expect(resumeConversation('user-1', request(), deps({ convo: null }))).resolves.toEqual(
      expect.objectContaining({ resumed: false, status: 404 }),
    );
    await expect(resumeConversation('user-1', request(), deps({ convo: {} }))).resolves.toEqual(
      expect.objectContaining({ resumed: false, status: 409 }),
    );
  });
});
