jest.mock('~/server/services/TenantEscalationClient', () => ({
  announcePause: jest.fn(async () => ({ status: 200 })),
  closePausePush: jest.fn(async () => ({ status: 200 })),
}));

jest.mock('~/models', () => ({ getConvo: jest.fn(async () => null) }));

const db = require('~/models');
const { announcePause, closePausePush } = require('~/server/services/TenantEscalationClient');
const { notifyPauseAsked, notifyPauseAnswered } = require('./chatPauseNotify');

const user = { id: 'user-1', email: 'owner@example.com' };
const approval = {
  actionId: 'action-1',
  payload: {
    type: 'tool_approval',
    subagent: { agent_id: 'agent_voice' },
    action_requests: [{ tool_call_id: 'toolu_1' }, { tool_call_id: 'toolu_2' }],
  },
};

describe('the push of a paused chat', () => {
  const key = process.env.BROWSER_GATE_KEY;
  beforeEach(() => {
    process.env.BROWSER_GATE_KEY = `key-${'k'.repeat(36)}`;
    jest.clearAllMocks();
  });
  afterAll(() => {
    process.env.BROWSER_GATE_KEY = key;
  });

  it('reports the calls a subagent waits on, and takes them back when answered', async () => {
    const pause = { user, conversationId: 'convo-1', pendingAction: approval };

    await notifyPauseAsked(pause);
    await notifyPauseAnswered(pause);

    const reported = {
      conversationId: 'convo-1',
      actionId: 'action-1',
      toolUseIds: ['toolu_1', 'toolu_2'],
      kind: 'approval',
    };
    expect(announcePause).toHaveBeenCalledWith(user, { ...reported, what: '' });
    expect(closePausePush).toHaveBeenCalledWith(user, reported);
  });

  it('reports a question with no call of its own, and never fails the run', async () => {
    announcePause.mockRejectedValueOnce(new Error('unreachable'));

    await expect(
      notifyPauseAsked({
        user,
        conversationId: 'convo-1',
        pendingAction: { actionId: 'action-2', payload: { type: 'ask_user_question' } },
      }),
    ).resolves.toBeUndefined();

    expect(announcePause).toHaveBeenCalledWith(
      user,
      expect.objectContaining({ toolUseIds: ['action-2'], kind: 'question' }),
    );
  });

  it('names the chat and what is approved, and neither for a temporary chat or one it cannot read', async () => {
    const pendingAction = {
      actionId: 'action-5',
      payload: {
        type: 'tool_approval',
        action_requests: [{ tool_call_id: 'toolu_5', name: 'send_message_mcp_mail' }],
      },
    };
    const pause = { user, conversationId: 'convo-1', pendingAction };

    db.getConvo.mockResolvedValueOnce({ title: 'Demo with Ada' });
    await notifyPauseAsked(pause);
    db.getConvo.mockResolvedValueOnce({ title: 'Secret plan', isTemporary: true });
    await notifyPauseAsked(pause);
    db.getConvo.mockRejectedValueOnce(new Error('down'));
    await notifyPauseAsked(pause);

    const [named, temporary, unread] = announcePause.mock.calls.map((call) => call[1]);
    expect(named).toMatchObject({ title: 'Demo with Ada', what: 'send message (mail)' });
    for (const reported of [temporary, unread]) {
      expect(reported.temporary).toBe(true);
      expect(reported).not.toHaveProperty('title');
      expect(reported).not.toHaveProperty('what');
    }
  });

  it('says messages as messages, in the person’s language, never by a tool or an address', async () => {
    const request = (chatId) => ({
      tool_call_id: chatId,
      name: 'MessageSendText_mcp_openwa',
      arguments: { chatId },
      message: {
        label: 'WhatsApp',
        channel: 'whatsapp',
        fields: { to: ['chatId'] },
        names: { 'a@c.us': 'Ada Rossi' },
      },
    });
    const pause = (ids) =>
      notifyPauseAsked({
        user,
        conversationId: 'convo-1',
        language: 'it',
        pendingAction: {
          actionId: 'action-6',
          payload: { type: 'tool_approval', action_requests: ids.map(request) },
        },
      });

    await pause(['a@c.us']);
    await pause(['a@c.us', 'b@c.us', 'c@c.us']);

    expect(announcePause.mock.calls.map((call) => call[1].what)).toEqual([
      'Messaggio a Ada Rossi su WhatsApp',
      '3 messaggi su WhatsApp',
    ]);
  });

  it('reports the first 20 calls of a longer batch', async () => {
    const calls = Array.from({ length: 25 }, (_, i) => ({ tool_call_id: `toolu_${i}` }));

    await notifyPauseAsked({
      user,
      conversationId: 'convo-1',
      pendingAction: {
        actionId: 'action-3',
        payload: { type: 'tool_approval', action_requests: calls },
      },
    });

    expect(announcePause.mock.calls[0][1].toolUseIds).toHaveLength(20);
  });

  it('sends a question’s schema when it is asked and its answer when it is resumed', async () => {
    const pause = {
      user,
      conversationId: 'convo-1',
      pendingAction: {
        actionId: 'action-4',
        payload: {
          type: 'ask_user_question',
          question: { question: 'Which day?' },
          questions: [{ id: 'day', question: 'Which day?' }],
        },
      },
    };

    await notifyPauseAsked(pause);
    await notifyPauseAnswered({ ...pause, resumeValue: { answers: { day: 'Tuesday' } } });

    expect(announcePause.mock.calls[0][1].requestedSchema.properties.day.title).toBe('Which day?');
    expect(closePausePush.mock.calls[0][1].answer).toEqual({
      action: 'accept',
      content: { day: 'Tuesday' },
    });
  });
});
