jest.mock('~/server/services/TenantEscalationClient', () => ({
  reportReplyEnded: jest.fn(async () => ({ status: 200 })),
}));
jest.mock('~/models', () => ({ getConvo: jest.fn() }));

const { reportReplyEnded } = require('~/server/services/TenantEscalationClient');
const { bus } = require('~/server/services/tenantEvents');
const db = require('~/models');
const { notifyReplyEnded } = require('./tenantReplyNotify');

const req = { user: { id: 'user-1' }, headers: { cookie: 'lang=it-IT' } };
const answer = [
  { type: 'think', think: 'private' },
  { type: 'tool_call', tool_call: { name: 'search_mail', args: '{"q":"x"}', output: 'mail' } },
  { type: 'text', text: 'Thursday at 3.' },
];

describe('the report of a reply that ended', () => {
  const key = process.env.BROWSER_GATE_KEY;
  let seen;
  const listen = (event) => seen.push(event);
  beforeEach(() => {
    process.env.BROWSER_GATE_KEY = `key-${'k'.repeat(36)}`;
    jest.clearAllMocks();
    db.getConvo.mockResolvedValue({ title: 'Demo with Marta' });
    seen = [];
    bus.on('reply', listen);
  });
  afterEach(() => bus.off('reply', listen));
  afterAll(() => {
    process.env.BROWSER_GATE_KEY = key;
  });

  it('reports the chat’s title and the answer’s text and steps, then tells the open pages', async () => {
    await notifyReplyEnded({ req, conversationId: 'convo-1', content: answer });

    expect(reportReplyEnded).toHaveBeenCalledWith(req.user, {
      conversationId: 'convo-1',
      title: 'Demo with Marta',
      failed: false,
      parts: [
        { type: 'tool_call', tool_call: { name: 'search_mail' } },
        { type: 'text', text: 'Thursday at 3.' },
      ],
      language: 'it',
    });
    expect(seen).toEqual([
      expect.objectContaining({ userId: 'user-1', conversationId: 'convo-1' }),
    ]);
  });

  it('reads the title once a first turn has saved it, and sends none for an unnamed chat', async () => {
    let title = 'New Chat';
    db.getConvo.mockImplementation(async () => ({ title }));
    const titled = Promise.resolve().then(() => {
      title = 'Named after the turn';
    });

    await notifyReplyEnded({ req, conversationId: 'convo-1', content: answer, titled });
    db.getConvo.mockResolvedValue({ title: 'New Chat' });
    await notifyReplyEnded({ req, conversationId: 'convo-2', content: answer });

    expect(reportReplyEnded.mock.calls.map(([, reply]) => reply.title)).toEqual([
      'Named after the turn',
      null,
    ]);
  });

  it('reports a turn that threw, or that saved an error, as failed and sends no answer', async () => {
    await notifyReplyEnded({ req, conversationId: 'convo-1', failed: true });
    await notifyReplyEnded({
      req,
      conversationId: 'convo-1',
      content: [
        { type: 'text', text: 'Half an answer' },
        { type: 'error', error: 'upstream' },
      ],
    });

    for (const [, reply] of reportReplyEnded.mock.calls) {
      expect(reply).toEqual(expect.objectContaining({ failed: true }));
      expect(reply).not.toHaveProperty('parts');
    }
    expect(reportReplyEnded).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the chat is temporary', { title: 'Words of the chat', isTemporary: true }, {}],
    ['the turn is temporary', { title: 'Words of the chat' }, { body: { isTemporary: true } }],
  ])('sends neither a title nor words when %s', async (_case, convo, turn) => {
    db.getConvo.mockResolvedValue(convo);

    await notifyReplyEnded({
      req: { ...req, ...turn },
      conversationId: 'convo-1',
      content: answer,
    });

    expect(reportReplyEnded).toHaveBeenCalledTimes(1);
    const [, reply] = reportReplyEnded.mock.calls[0];
    expect(reply).toEqual(expect.objectContaining({ temporary: true, title: null }));
    expect(JSON.stringify(reply)).not.toMatch(/Words of the chat|Thursday/);
  });

  it('says nothing of an event’s child conversation, of a chat that is gone or without the service’s key', async () => {
    await notifyReplyEnded({
      req: { ...req, _agentEventBindingParentConversationId: 'parent' },
      conversationId: 'child',
    });
    db.getConvo.mockResolvedValueOnce(null);
    await notifyReplyEnded({ req, conversationId: 'gone' });
    delete process.env.BROWSER_GATE_KEY;
    await notifyReplyEnded({ req, conversationId: 'convo-1' });

    expect(reportReplyEnded).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('never fails the run', async () => {
    reportReplyEnded.mockRejectedValueOnce(new Error('unreachable'));

    await expect(notifyReplyEnded({ req, conversationId: 'convo-1' })).resolves.toBeUndefined();
  });
});
