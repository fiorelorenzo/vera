const http = require('http');

const {
  MemoryQuestionsError,
  isQuestionsConfigured,
  listQuestions,
  answerQuestion,
  undoSettlement,
  readPause,
  setPause,
} = require('../memoryQuestions');

const owner = { id: '65f0c0ffee0123456789abcd', email: 'owner@example.com', role: 'ADMIN' };
const member = { id: '65f0c0ffee0123456789abce', email: 'sam@example.com', role: 'USER' };
const admin = { id: '65f0c0ffee0123456789abcf', email: 'ada@example.com', role: 'ADMIN' };
const QUESTION = 'a1b2c3d4e5f60718';
let server;
let seen;
let answer;
const base = () => `http://127.0.0.1:${server.address().port}`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      seen = {
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: text === '' ? null : JSON.parse(text),
      };
      res.writeHead(answer.status, { 'Content-Type': 'application/json' });
      res.end(answer.raw ?? JSON.stringify(answer.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  seen = undefined;
  answer = { status: 200, body: { open: [] } };
  process.env.TENANT_MEMORY_GATE_URL = base();
  process.env.MEMORY_GATE_KEY = 'gate-key-not-a-secret';
  process.env.TENANT_GROUP_MEMORY_URL =
    'http://hindsight.example.test/v1/default/banks/team-memory';
  process.env.TENANT_ACCESS = JSON.stringify({
    owner: 'owner@example.com',
    ownerUserId: owner.id,
    memoryServer: { name: 'hindsight', identity: 'luca' },
  });
});
afterEach(() => {
  delete process.env.TENANT_MEMORY_GATE_URL;
  delete process.env.MEMORY_GATE_KEY;
  delete process.env.TENANT_GROUP_MEMORY_URL;
  delete process.env.TENANT_ACCESS;
});

describe('memory questions gate client', () => {
  it('is configured only with the gate and its key', () => {
    expect(isQuestionsConfigured()).toBe(true);
    delete process.env.MEMORY_GATE_KEY;
    expect(isQuestionsConfigured()).toBe(false);
  });

  it("asks for the session user's own bank with the head's key, a page at a time", async () => {
    await listQuestions({ user: member, archive: 'mine', offset: 25, limit: 10 });

    expect(seen.method).toBe('GET');
    expect(seen.auth).toBe(`Bearer ${process.env.MEMORY_GATE_KEY}`);
    expect(seen.url).toBe(`/conflicts/luca-${member.id}?offset=25&limit=10`);
    await listQuestions({ user: owner, archive: 'mine' });
    expect(seen.url).toBe('/conflicts/luca?offset=0&limit=25');
  });

  it('gives the group archive to an administrator and to nobody else', async () => {
    await listQuestions({ user: owner, archive: 'group' });
    expect(seen.url).toMatch(/^\/conflicts\/team-memory\?/);

    seen = undefined;
    await expect(listQuestions({ user: member, archive: 'group' })).rejects.toMatchObject({
      status: 403,
      code: 'MEMORY_QUESTIONS_FORBIDDEN',
    });
    await expect(
      answerQuestion({ user: member, archive: 'group', id: QUESTION, answer: { kind: 'keep_a' } }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      undoSettlement({ user: member, archive: 'group', id: QUESTION }),
    ).rejects.toMatchObject({ status: 403 });
    expect(seen).toBeUndefined();
  });

  it('sends the answer under the session user, never a person the request names', async () => {
    answer = { status: 200, body: { id: QUESTION, openCount: 2 } };

    await answerQuestion({
      user: member,
      archive: 'mine',
      id: QUESTION,
      answer: { kind: 'both', applyRewrite: true, by: 'someone-else', bank: 'luca' },
    });

    expect(seen.method).toBe('POST');
    expect(seen.url).toBe(`/conflicts/luca-${member.id}/${QUESTION}/answer`);
    expect(seen.body).toEqual({ answer: { kind: 'both', applyRewrite: true }, by: member.id });
  });

  it('a rewrite is applied only when the person said yes', async () => {
    await answerQuestion({ user: member, archive: 'mine', id: QUESTION, answer: { kind: 'both' } });
    expect(seen.body.answer).toEqual({ kind: 'both', applyRewrite: false });
    await answerQuestion({
      user: member,
      archive: 'mine',
      id: QUESTION,
      answer: { kind: 'both', applyRewrite: 'yes' },
    });
    expect(seen.body.answer.applyRewrite).toBe(false);
  });

  it.each([
    [{ kind: 'delete_everything' }],
    [{ kind: 'own' }],
    [{ kind: 'own', text: '   ' }],
    [{ kind: 'own', text: 'x'.repeat(4001) }],
    [null],
  ])('refuses the answer %j before the gate is asked', async (given) => {
    await expect(
      answerQuestion({ user: member, archive: 'mine', id: QUESTION, answer: given }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_MEMORY_ANSWER' });
    await expect(
      answerQuestion({ user: member, archive: 'mine', id: '../keys', answer: { kind: 'later' } }),
    ).rejects.toBeInstanceOf(MemoryQuestionsError);
    expect(seen).toBeUndefined();
  });

  it('passes the answers about a rule or a skill through, for a person whose role may change them', async () => {
    answer = { status: 200, body: { id: QUESTION, openCount: 0 } };
    for (const kind of ['update_rule', 'update_skill', 'memory_wrong']) {
      await answerQuestion({ user: owner, archive: 'mine', id: QUESTION, answer: { kind } });
      expect(seen.body).toEqual({ answer: { kind }, by: owner.id });
    }
    await answerQuestion({
      user: owner,
      archive: 'group',
      id: QUESTION,
      answer: { kind: 'update_skill' },
    });
    expect(seen.url).toBe(`/conflicts/team-memory/${QUESTION}/answer`);
  });

  it('refuses changing a rule or a skill to a role that does not hold the capability, before the gate is asked, and lets the person put their own memory away', async () => {
    for (const kind of ['update_rule', 'update_skill']) {
      await expect(
        answerQuestion({ user: member, archive: 'mine', id: QUESTION, answer: { kind } }),
      ).rejects.toMatchObject({ status: 403, code: 'CAPABILITY_NOT_GRANTED' });
    }
    expect(seen).toBeUndefined();
    answer = { status: 200, body: { id: QUESTION, openCount: 0 } };
    await answerQuestion({
      user: member,
      archive: 'mine',
      id: QUESTION,
      answer: { kind: 'memory_wrong' },
    });
    expect(seen.body.answer).toEqual({ kind: 'memory_wrong' });
  });

  it('says the skill change was refused when the gate answers 422', async () => {
    answer = {
      status: 422,
      body: { error: 'the skill could not be changed: the edit was refused' },
    };
    await expect(
      answerQuestion({
        user: owner,
        archive: 'mine',
        id: QUESTION,
        answer: { kind: 'update_skill' },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'SKILL_CHANGE_REFUSED' });
  });

  it('undoes a settlement for the session user', async () => {
    await undoSettlement({ user: admin, archive: 'mine', id: QUESTION });

    expect(seen.url).toBe(`/conflicts/luca-${admin.id}/${QUESTION}/undo`);
    expect(seen.body).toEqual({ by: admin.id });
  });

  it.each([
    [404, 'QUESTION_NOT_FOUND'],
    [409, 'QUESTION_CLOSED'],
    [400, 'INVALID_MEMORY_ANSWER'],
  ])("passes the gate's %s on as a code", async (status, code) => {
    answer = { status, body: { error: 'the gate words are not shown' } };

    await expect(
      answerQuestion({ user: member, archive: 'mine', id: QUESTION, answer: { kind: 'keep_a' } }),
    ).rejects.toMatchObject({ status, code });
  });

  it.each([401, 403, 500, 502])('a %s from the gate is unavailable', async (status) => {
    answer = { status, body: {} };

    await expect(listQuestions({ user: member, archive: 'mine' })).rejects.toThrow(
      'memory gate answered',
    );
  });

  it('reads and sets the pause of the session person alone', async () => {
    answer = { status: 200, body: { paused: false } };
    await readPause(member);
    expect(seen).toMatchObject({ method: 'GET', url: `/pause/luca-${member.id}` });

    await setPause(member, true);
    expect(seen).toMatchObject({ method: 'PUT', url: `/pause/luca-${member.id}` });
    expect(seen.body).toEqual({ paused: true, by: member.id });
    await setPause(owner, false);
    expect(seen.url).toBe('/pause/luca');
    expect(seen.body.paused).toBe(false);
  });
});
