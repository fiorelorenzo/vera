jest.mock('~/server/services/TenantEscalationClient', () => ({
  announcePause: jest.fn(async () => ({ status: 200 })),
  closePausePush: jest.fn(async () => ({ status: 200 })),
}));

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
    expect(announcePause).toHaveBeenCalledWith(user, reported);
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
