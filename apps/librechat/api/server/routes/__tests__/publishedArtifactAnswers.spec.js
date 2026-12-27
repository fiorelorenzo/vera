const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');

let mockSignedIn = true;
let mockUser = { id: 'user-1', role: 'USER' };
const mockPostNote = jest.fn();

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockSignedIn) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = mockUser;
    next();
  },
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
/** The in-process poster of `routes/tenant.js`: its own spec covers what it writes. */
jest.mock('../tenant', () => ({ postNote: (...args) => mockPostNote(...args) }));

const router = require('../publishedArtifactAnswers');
const { IDENTITY_ENV } = require('../../../test/identity');

const CONVERSATION = 'c0ffee00-1111-4222-8333-444455556666';
const QUESTIONS = [
  { id: 'layout', text: 'Which layout?', kind: 'choice', options: ['list first', 'page first'] },
  { id: 'why', text: 'Anything else?', kind: 'open' },
];

const app = express();
app.use('/api/artifacts', router);

function publish(root, slug, over = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>sketch</h1>');
  fs.writeFileSync(
    path.join(dir, 'artifact.json'),
    JSON.stringify({
      slug,
      title: `Title of ${slug}`,
      project: 'vera',
      question: 'Which layout?',
      createdAt: '2026-10-19T08:00:00Z',
      by: 'omp',
      userId: 'user-1',
      questions: QUESTIONS,
      conversationId: CONVERSATION,
      ...over,
    }),
  );
  return dir;
}

const manifestOf = (root, slug) =>
  JSON.parse(fs.readFileSync(path.join(root, slug, 'artifact.json'), 'utf8'));

describe('POST /api/artifacts/items/:slug/answers', () => {
  let tmp;
  let root;
  let fetchSpy;
  let serviceCalls;
  const saved = [
    'TENANT_ARTIFACTS_DIR',
    'TENANT_ARTIFACTS_URL',
    'ARTIFACTS_API_KEY',
    'TENANT_ACCESS',
    'VERA_IDENTITY_SIGNING_KEY_FILE',
    'VERA_TENANT_ID',
  ].map((name) => [name, process.env[name]]);

  /** The artifacts service, just enough of it: it files answers and the post record in the manifest the head reads. */
  function fakeService(url, init) {
    const [, slug, action] = new URL(url).pathname.match(/^\/artifacts\/([^/]+)\/([^/]+)$/);
    const file = path.join(root, slug, 'artifact.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    const body = JSON.parse(init.body);
    serviceCalls.push({ slug, action, body, headers: init.headers });
    const reply = (status, json) => ({ ok: status < 300, status, json: async () => json });
    if (manifest.posted && action === 'answers') {
      return reply(409, { error: { code: 'already_posted', message: 'final' } });
    }
    if (action === 'answers') {
      manifest.questions = manifest.questions.map((q) =>
        body.answers[q.id] === undefined
          ? q
          : { ...q, answer: { value: body.answers[q.id], at: '2026-10-19T09:00:00Z' } },
      );
    } else if (action === 'posted' && !manifest.posted) {
      manifest.posted = { at: '2026-10-19T09:01:00Z', messageId: body.messageId };
    }
    fs.writeFileSync(file, JSON.stringify(manifest));
    return reply(200, {});
  }

  beforeEach(() => {
    mockSignedIn = true;
    mockUser = { id: 'user-1', email: 'user-1@example.com', role: 'USER' };
    mockPostNote.mockReset().mockResolvedValue({ status: 'posted' });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'published-artifact-answers-'));
    root = path.join(tmp, 'root');
    fs.mkdirSync(root);
    process.env.TENANT_ARTIFACTS_DIR = root;
    process.env.TENANT_ARTIFACTS_URL = 'http://127.0.0.1:8327';
    process.env.ARTIFACTS_API_KEY = 'key-for-the-tests';
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: 'user-1@example.com',
      member: { grants: [], voices: ['*'], connectors: ['*'] },
      roles: [],
    });
    Object.assign(process.env, IDENTITY_ENV);
    serviceCalls = [];
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async (url, init) => fakeService(url, init));
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  const answer = (slug, answers, extra = {}) =>
    request(app)
      .post(`/api/artifacts/items/${slug}/answers`)
      .send({ answers, ...extra });

  it('refuses a request with no session, and ignores paths it does not own', async () => {
    publish(root, 'asks-two');
    mockSignedIn = false;
    expect((await answer('asks-two', { layout: 'list first' })).status).toBe(401);
    expect(serviceCalls).toEqual([]);
    expect((await request(app).get('/api/artifacts/items')).status).toBe(404);
    expect((await request(app).post('/api/artifacts/elsewhere')).status).toBe(404);
    const methods = router.stack.flatMap((layer) => Object.keys(layer.route?.methods ?? {}));
    expect(new Set(methods)).toEqual(new Set(['post']));
  });

  it('records the first answer at the service as the head, says "1 of 2", and posts nothing yet', async () => {
    publish(root, 'asks-two');
    const res = await answer('asks-two', { layout: 'page first' });
    expect(res.status).toBe(200);
    expect([res.body.answered, res.body.total, res.body.complete, res.body.delivery]).toEqual([
      1,
      2,
      false,
      'pending',
    ]);
    expect(serviceCalls).toHaveLength(1);
    expect(serviceCalls[0]).toMatchObject({
      slug: 'asks-two',
      action: 'answers',
      body: { answers: { layout: 'page first' } },
    });
    expect(serviceCalls[0].headers.authorization).toBe('Bearer key-for-the-tests');
    expect(mockPostNote).not.toHaveBeenCalled();
  });

  it('posts the answers into the conversation once the last one is in, and has the service record it', async () => {
    publish(root, 'asks-two');
    await answer('asks-two', { layout: 'page first' });
    const res = await answer('asks-two', { why: 'keep the old one too' });
    expect(res.status).toBe(200);
    expect([res.body.complete, res.body.delivery]).toEqual([true, 'sent']);
    expect(res.body.postedAt).toBeTruthy();
    expect(mockPostNote).toHaveBeenCalledTimes(1);
    const post = mockPostNote.mock.calls[0][0];
    expect(post).toMatchObject({
      userId: 'user-1',
      conversationId: CONVERSATION,
      once: true,
      from: 'Artifacts',
    });
    expect(post.text).toContain('Answers to "Title of asks-two" (artifact asks-two):');
    expect(post.text).toContain('1. Which layout?\n   → page first');
    expect(post.text).toContain('2. Anything else?\n   → keep the old one too');
    expect(post.messageId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const recorded = serviceCalls.filter((c) => c.action === 'posted');
    expect(recorded).toHaveLength(1);
    expect(recorded[0].body.messageId).toBe(post.messageId);
    expect(manifestOf(root, 'asks-two').posted.messageId).toBe(post.messageId);
  });

  it('posts once: a retry after the post was recorded is refused by the service and posts nothing', async () => {
    publish(root, 'asks-two');
    await answer('asks-two', { layout: 'page first', why: 'x' });
    expect(mockPostNote).toHaveBeenCalledTimes(1);
    const retry = await answer('asks-two', { why: 'x' });
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('already_posted');
    const resend = await request(app).post('/api/artifacts/items/asks-two/postback').send({});
    expect([resend.status, resend.body.delivery]).toEqual([200, 'sent']);
    expect(mockPostNote).toHaveBeenCalledTimes(1);
  });

  it('posts under the same message id when the first try could not be recorded, so the conversation holds it once', async () => {
    publish(root, 'asks-two');
    fetchSpy.mockImplementation(async (url, init) =>
      url.endsWith('/posted')
        ? { ok: false, status: 500, json: async () => ({}) }
        : fakeService(url, init),
    );
    const first = await answer('asks-two', { layout: 'page first', why: 'x' });
    expect(first.body.delivery).toBe('failed');
    fetchSpy.mockImplementation(async (url, init) => fakeService(url, init));
    const resend = await request(app).post('/api/artifacts/items/asks-two/postback').send({});
    expect([resend.status, resend.body.delivery]).toEqual([200, 'sent']);
    expect(mockPostNote).toHaveBeenCalledTimes(2);
    expect(mockPostNote.mock.calls[1][0].messageId).toBe(mockPostNote.mock.calls[0][0].messageId);
    expect(mockPostNote.mock.calls[1][0].once).toBe(true);
  });

  it('keeps the answers and says so when the conversation is gone, or the post fails, or none was named', async () => {
    publish(root, 'asks-gone');
    mockPostNote.mockResolvedValueOnce({ status: 'gone' });
    const gone = await answer('asks-gone', { layout: 'page first', why: 'x' });
    expect([gone.status, gone.body.delivery, gone.body.answered]).toEqual([200, 'gone', 2]);
    expect(serviceCalls.some((c) => c.action === 'posted')).toBe(false);
    expect(manifestOf(root, 'asks-gone').posted).toBeUndefined();

    publish(root, 'asks-failing');
    mockPostNote.mockRejectedValueOnce(new Error('db down'));
    const failed = await answer('asks-failing', { layout: 'page first', why: 'x' });
    expect([failed.status, failed.body.delivery]).toEqual([200, 'failed']);

    publish(root, 'asks-nowhere', { conversationId: undefined });
    const none = await answer('asks-nowhere', { layout: 'page first', why: 'x' });
    expect([none.status, none.body.delivery]).toEqual([200, 'none']);
    expect(mockPostNote).toHaveBeenCalledTimes(2);
  });

  describe('with an optional question', () => {
    const OPTIONAL = [QUESTIONS[0], { ...QUESTIONS[1], optional: true }];

    it('does not post when only the required ones are answered, counts them apart, and posts on the explicit send with the skipped one marked', async () => {
      publish(root, 'asks-optional', { questions: OPTIONAL });
      const res = await answer('asks-optional', { layout: 'page first' });
      expect([res.body.answered, res.body.total, res.body.complete, res.body.allAnswered]).toEqual([
        1,
        1,
        true,
        false,
      ]);
      expect([res.body.optionalAnswered, res.body.optionalTotal, res.body.delivery]).toEqual([
        0,
        1,
        'pending',
      ]);
      expect(res.body.questions[1].optional).toBe(true);
      expect(mockPostNote).not.toHaveBeenCalled();

      const sent = await request(app).post('/api/artifacts/items/asks-optional/postback').send({});
      expect([sent.status, sent.body.delivery]).toEqual([200, 'sent']);
      expect(mockPostNote).toHaveBeenCalledTimes(1);
      const post = mockPostNote.mock.calls[0][0];
      expect(post.text).toContain('1. Which layout?\n   → page first');
      expect(post.text).toContain('2. Anything else?\n   → (optional, skipped)');
      const again = await request(app).post('/api/artifacts/items/asks-optional/postback').send({});
      expect(again.body.delivery).toBe('sent');
      expect(mockPostNote).toHaveBeenCalledTimes(1);
      expect(serviceCalls.filter((c) => c.action === 'posted')).toHaveLength(1);
    });

    it('still posts by itself when every question, the optional one too, is answered', async () => {
      publish(root, 'asks-optional', { questions: OPTIONAL });
      await answer('asks-optional', { layout: 'page first' });
      const res = await answer('asks-optional', { why: 'one more thing' });
      expect([res.body.allAnswered, res.body.delivery]).toEqual([true, 'sent']);
      expect(mockPostNote).toHaveBeenCalledTimes(1);
      expect(mockPostNote.mock.calls[0][0].text).toContain('→ one more thing');
    });

    it('refuses the explicit send while a required question is open', async () => {
      publish(root, 'asks-optional', { questions: OPTIONAL });
      const res = await request(app).post('/api/artifacts/items/asks-optional/postback').send({});
      expect(res.status).toBe(409);
      expect(mockPostNote).not.toHaveBeenCalled();
    });
  });

  it('words the posted message in the language of the page', async () => {
    publish(root, 'asks-two');
    await answer('asks-two', { layout: 'page first', why: 'x' }, { locale: 'it-IT' });
    const post = mockPostNote.mock.calls[0][0];
    expect(post.from).toBe('Artefatti');
    expect(post.text).toContain('Risposte a "Title of asks-two" (artefatto asks-two):');
  });

  it('reports a service that is down without losing the artifact, and rejects a body that is not answers', async () => {
    publish(root, 'asks-two');
    fetchSpy.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const down = await answer('asks-two', { layout: 'page first' });
    expect([down.status, down.body.code]).toEqual([502, 'ARTIFACTS_UNAVAILABLE']);
    expect((await request(app).post('/api/artifacts/items/asks-two/answers').send({})).status).toBe(
      400,
    );
    expect(
      (
        await request(app)
          .post('/api/artifacts/items/asks-two/answers')
          .send({ answers: ['x'] })
      ).status,
    ).toBe(400);
    expect((await answer('missing-one', { layout: 'x' })).status).toBe(404);
    expect(
      (await request(app).post('/api/artifacts/items/asks-two/postback').send({})).status,
    ).toBe(409);
  });

  describe('several users', () => {
    const ACCESS = {
      owner: 'owner@example.com',
      ownerUserId: 'uOwner',
      member: { grants: [], voices: ['*'], connectors: ['*'] },
      roles: [],
    };
    const A = { id: 'uA', email: 'a@example.com' };
    const B = { id: 'uB', email: 'b@example.com' };

    beforeEach(() => {
      process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
      Object.assign(process.env, IDENTITY_ENV);
    });

    it("answers another person's artifact exactly as one that does not exist, and calls nothing", async () => {
      publish(root, 'a-asks', { userId: 'uA' });
      mockUser = B;
      const missing = await answer('never-was', { layout: 'page first' });
      const theirs = await answer('a-asks', { layout: 'page first' });
      expect([theirs.status, theirs.body]).toEqual([missing.status, missing.body]);
      expect(theirs.status).toBe(404);
      expect(
        (await request(app).post('/api/artifacts/items/a-asks/postback').send({})).status,
      ).toBe(404);
      expect(serviceCalls).toEqual([]);
      expect(mockPostNote).not.toHaveBeenCalled();
      expect(manifestOf(root, 'a-asks').questions[0].answer).toBeUndefined();
    });

    it('answers as the person, with their signed identity, and posts into their own conversation', async () => {
      publish(root, 'a-asks', { userId: 'uA' });
      mockUser = A;
      const res = await answer('a-asks', { layout: 'page first', why: 'x' });
      expect(res.body.delivery).toBe('sent');
      const claims = JSON.parse(
        Buffer.from(
          serviceCalls[0].headers['x-vera-identity'].split('.')[1],
          'base64url',
        ).toString(),
      );
      expect(claims).toMatchObject({ uid: 'uA', aud: 'artifacts' });
      expect(mockPostNote.mock.calls[0][0].userId).toBe('uA');
      expect(JSON.stringify(res.body)).not.toContain('userId');
    });
  });
});
