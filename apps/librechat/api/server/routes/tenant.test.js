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

  it('writes nothing for a notice, and tells the person’s open pages of it', async () => {
    setTokens({ 'token-a': 'user-a' });
    const { bus } = require('~/server/services/tenantEvents');
    const told = jest.fn();
    bus.once('notice', told);
    const res = await request(app)
      .post('/api/tenant/inbox')
      .set('x-tenant-token', 'token-a')
      .send({ notice: true, conversationId: 'convo-1', preview: 'Brief: Two replies' });
    expect(res.status).toBe(202);
    expect(mockSaveMessage).not.toHaveBeenCalled();
    expect(told).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-a',
        conversationId: 'convo-1',
        preview: 'Brief: Two replies',
      }),
    );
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

describe('POST /api/tenant/inbox with a notice token (a person with no sender of their own)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const { execFileSync } = require('node:child_process');
  const PERSON = '65f0c0ffee0123456789abcd';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-'));
  let served;

  /** Keys as `render` makes them and tokens as the sender signs them (`notice-key.mjs`), by the module itself: the two halves cannot drift. */
  const host = (script) =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(
          pathToFileURL(path.resolve(__dirname, '../../../../../src/secrets/notice-key.mjs')).href,
        )}); process.stdout.write(String(${script}));`,
      ],
      { env: { ...process.env, VERA_NOTICE_SERVICE: 'watch', HOME: dir }, encoding: 'utf8' },
    );
  const hostToken = (userId, options = '') =>
    host(
      `m.noticeToken(${JSON.stringify(userId)}, 'homebase', { env: { VERA_NOTICE_SERVICE: 'watch', VERA_IDENTITY_SIGNING_KEY_FILE: m.noticeKeyFile('homebase', 'watch', ${JSON.stringify(dir)}) }${options} })`,
    );

  beforeAll(() => {
    process.env.VERA_NOTICE_KEYS = host(
      `m.ensureNoticeKeys('homebase', { home: ${JSON.stringify(dir)} })`,
    );
    jest.isolateModules(() => {
      served = express();
      served.use('/api/tenant', require('./tenant'));
    });
  });
  beforeEach(() => jest.clearAllMocks());
  afterAll(() => {
    delete process.env.VERA_NOTICE_KEYS;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const post = (route, token, body = { text: 'Run done', conversationId: 'convo-1' }) =>
    request(served).post(`/api/tenant/${route}`).set('x-tenant-token', token).send(body);

  it('posts into that person’s own conversation and nobody else’s', async () => {
    const res = await post('inbox', hostToken(PERSON));
    expect(res.status).toBe(201);
    expect(mockGetConvo).toHaveBeenCalledWith(PERSON, 'convo-1');
    expect(mockSaveMessage.mock.calls[0][0]).toMatchObject({ userId: PERSON });
  });

  it('refuses a token made for one person and presented as another, and never starts a turn', async () => {
    setTokens({ 'token-a': 'user-a' });
    const [version, claims, signature] = hostToken(PERSON).split('.');
    const other = Buffer.from(
      Buffer.from(claims, 'base64url').toString().replace(PERSON, '65f0c0ffee0123456789abce'),
    ).toString('base64url');
    expect((await post('inbox', `${version}.${other}.${signature}`)).status).toBe(401);
    // A token lives two minutes.
    expect((await post('inbox', hostToken(PERSON, ', now: Date.now() - 3600_000'))).status).toBe(
      401,
    );
    expect((await post('resume', hostToken(PERSON), { conversationId: 'convo-1' })).status).toBe(
      401,
    );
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
