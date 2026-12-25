const express = require('express');
const request = require('supertest');

let mockConvo = {
  conversationId: 'convo-1',
  endpoint: 'agents',
  model: 'claude',
  isTemporary: false,
};
const mockGetConvo = jest.fn(async () => mockConvo);
const mockGetMessages = jest.fn(async () => []);
const mockSaveMessage = jest.fn(async (_meta, message) => ({ ...message, _id: 'saved-id' }));
const mockSaveConvo = jest.fn(async () => mockConvo);

jest.mock('~/models', () => ({
  getConvo: (...args) => mockGetConvo(...args),
  getMessages: (...args) => mockGetMessages(...args),
  saveMessage: (...args) => mockSaveMessage(...args),
  saveConvo: (...args) => mockSaveConvo(...args),
}));

jest.mock('@librechat/api', () => ({
  GenerationJobManager: { getJob: jest.fn(async () => null) },
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'stream-user' };
    next();
  },
}));

const app = express();
app.use(express.json());
app.use('/api/tenant', require('./tenant'));

const originalEnv = { ...process.env };

function setTokens(map) {
  process.env.TENANT_INBOX_TOKENS = JSON.stringify(map);
  delete process.env.TENANT_INBOX_TOKENS_FILE;
}

describe('POST /api/tenant/inbox, multi-sender token map', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('delivers to the user mapped from token A, not token B', async () => {
    setTokens({ 'token-a': 'user-a', 'token-b': 'user-b' });

    const res = await request(app)
      .post('/api/tenant/inbox')
      .set('x-tenant-token', 'token-a')
      .send({ text: 'hello from A', conversationId: 'convo-1' });

    expect(res.status).toBe(201);
    expect(mockGetConvo).toHaveBeenCalledWith('user-a', 'convo-1');
    expect(mockSaveMessage.mock.calls[0][0]).toMatchObject({ userId: 'user-a' });
  });

  it('delivers to the user mapped from token B, not token A', async () => {
    setTokens({ 'token-a': 'user-a', 'token-b': 'user-b' });

    const res = await request(app)
      .post('/api/tenant/inbox')
      .set('x-tenant-token', 'token-b')
      .send({ text: 'hello from B', conversationId: 'convo-1' });

    expect(res.status).toBe(201);
    expect(mockGetConvo).toHaveBeenCalledWith('user-b', 'convo-1');
    expect(mockSaveMessage.mock.calls[0][0]).toMatchObject({ userId: 'user-b' });
  });

  it('writes a note that names no conversation, or one that is gone, into no conversation at all', async () => {
    setTokens({ 'token-a': 'user-a' });
    const post = (body) =>
      request(app).post('/api/tenant/inbox').set('x-tenant-token', 'token-a').send(body);

    expect((await post({ text: 'handoff closed' })).status).toBe(404);
    mockGetConvo.mockResolvedValueOnce(null);
    expect((await post({ text: 'handoff closed', conversationId: 'gone' })).status).toBe(404);
    expect(mockSaveMessage).not.toHaveBeenCalled();
  });

  it('answers 401 with no hint for a token that matches nobody', async () => {
    setTokens({ 'token-a': 'user-a', 'token-b': 'user-b' });

    const res = await request(app)
      .post('/api/tenant/inbox')
      .set('x-tenant-token', 'token-does-not-exist')
      .send({ text: 'hello' });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized' });
    expect(mockSaveMessage).not.toHaveBeenCalled();
  });

  it('answers 401 for a missing token, same as an unrecognized one', async () => {
    setTokens({ 'token-a': 'user-a' });

    const res = await request(app).post('/api/tenant/inbox').send({ text: 'hello' });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized' });
  });

  it('answers 503 when no tokens are configured at all: the old single-id env is gone, not replaced by a silent default', async () => {
    delete process.env.TENANT_INBOX_TOKENS;
    delete process.env.TENANT_INBOX_TOKENS_FILE;
    delete process.env.TENANT_INBOX_TOKEN;
    delete process.env.TENANT_INBOX_USER_ID;

    const res = await request(app)
      .post('/api/tenant/inbox')
      .set('x-tenant-token', 'token-a')
      .send({ text: 'hello' });

    expect(res.status).toBe(503);
    expect(mockSaveMessage).not.toHaveBeenCalled();
  });
});

describe('postNote, the in-process post the artifacts page makes', () => {
  const { postNote } = require('./tenant');
  const note = {
    userId: 'user-a',
    conversationId: 'convo-1',
    messageId: 'fixed-message-id',
    from: 'Artifacts',
    text: 'Answers',
    preview: 'Answers',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetMessages.mockImplementation(async () => []);
  });

  it('writes the message under the id it was given, as the assistant', async () => {
    expect(await postNote({ ...note, once: true })).toEqual({ status: 'posted' });
    expect(mockSaveMessage).toHaveBeenCalledTimes(1);
    expect(mockSaveMessage.mock.calls[0][1]).toMatchObject({
      messageId: 'fixed-message-id',
      conversationId: 'convo-1',
      isCreatedByUser: false,
      sender: 'Artifacts',
      metadata: { note: true },
    });
  });

  it('with `once`, a message already in the conversation under that id is not written again', async () => {
    mockGetMessages.mockImplementation(async (filter) =>
      filter.messageId === 'fixed-message-id' ? [{ messageId: 'fixed-message-id' }] : [],
    );
    expect(await postNote({ ...note, once: true })).toEqual({ status: 'posted' });
    expect(mockSaveMessage).not.toHaveBeenCalled();
  });

  it("says the conversation is gone when it is not that person's", async () => {
    mockGetConvo.mockResolvedValueOnce(null);
    expect(await postNote({ ...note, once: true })).toEqual({ status: 'gone' });
    expect(mockSaveMessage).not.toHaveBeenCalled();
  });
});
