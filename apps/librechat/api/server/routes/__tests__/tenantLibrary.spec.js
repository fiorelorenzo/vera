const express = require('express');
const request = require('supertest');

/** The session is a header: `id:email`. */
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    const raw = req.headers['x-test-user'];
    if (!raw) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    const [id, email, role = 'USER'] = String(raw).split(':');
    req.user = { id, email, role };
    return next();
  },
}));
const mockSections = { allowed: true };
jest.mock('~/server/services/tenantAccess', () => ({
  tenantActive: () => true,
  requireSection: (section) => (_req, res, next) =>
    mockSections.allowed ? next() : res.status(403).json({ code: 'SECTION_NOT_GRANTED', section }),
}));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../tenantLibrary');
const { IDENTITY_ENV } = require('../../../test/identity');

const ADA = { id: '65f0c0ffee0123456789abcd', email: 'ada@example.com' };
const SAM = { id: '65f0c0ffee0123456789abce', email: 'sam@example.com' };
const asUser = (user) => ({ 'x-test-user': `${user.id}:${user.email}` });
const ENV = { ...process.env };
const COMMIT = 'a'.repeat(40);

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

/** What the skills service was asked, newest last. */
let asked;
/** What the service answers next (a function of the request, or a reply). */
let answer;
const realFetch = global.fetch;

const claimsOf = (headers) =>
  JSON.parse(Buffer.from(headers['x-vera-identity'].split('.')[1], 'base64url').toString());

let app;
beforeAll(() => {
  app = express();
  app.use('/api/tenant/library', router);
});

beforeEach(() => {
  process.env.TENANT_SKILLS_URL = 'http://127.0.0.1:8330';
  process.env.SKILLS_API_KEY = 'bearer-key';
  process.env.DEPLOYMENT_SKILLS_PEOPLE_DIR = '/skills/people';
  process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_a: 'chat', agent_b: 'work' });
  Object.assign(process.env, IDENTITY_ENV);
  process.env.TENANT_ACCESS = JSON.stringify({ owner: 'ada@example.com' });
  mockSections.allowed = true;
  asked = [];
  answer = () => reply(200, { ok: true });
  global.fetch = jest.fn(async (url, init) => {
    asked.push({ url, init, headers: init.headers });
    return typeof answer === 'function' ? answer(url, init) : answer;
  });
});

afterEach(() => {
  global.fetch = realFetch;
  for (const key of [
    'TENANT_SKILLS_URL',
    'SKILLS_API_KEY',
    'DEPLOYMENT_SKILLS_PEOPLE_DIR',
    'TENANT_VOICE_AGENTS',
    'VERA_IDENTITY_SIGNING_KEY_FILE',
    'VERA_TENANT_ID',
    'TENANT_ACCESS',
  ]) {
    if (ENV[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = ENV[key];
    }
  }
});

describe('the Skills page’s routes into the person’s library', () => {
  it('answers 404 when the library is not enabled, and 401 without a session', async () => {
    const noSession = await request(app).get('/api/tenant/library/rules');
    expect(noSession.status).toBe(401);

    delete process.env.DEPLOYMENT_SKILLS_PEOPLE_DIR;
    const off = await request(app).get('/api/tenant/library/rules').set(asUser(ADA));
    expect(off.status).toBe(404);
    expect(asked).toEqual([]);
  });

  it('is behind the skills section', async () => {
    mockSections.allowed = false;
    const response = await request(app).get('/api/tenant/library/rules').set(asUser(ADA));
    expect(response.status).toBe(403);
    expect(asked).toEqual([]);
  });

  it('reads the rules of somebody only in a team with no section, signed as outside the installation', async () => {
    mockSections.allowed = false;
    const res = await request(app)
      .get('/api/tenant/library/rules')
      .set({ 'x-test-user': `${SAM.id}:${SAM.email}:PERSON` });
    expect(res.status).toBe(200);
    expect(asked[0].headers['x-vera-identity'].split('.')[0]).toBe('v3');
    expect(claimsOf(asked[0].headers)).toMatchObject({ uid: SAM.id, address: SAM.email });
  });

  it('lists the library with the tenant’s voices, for the session’s person', async () => {
    answer = () =>
      reply(200, {
        skills: [{ name: 'a-skill', origin: 'authored', audience: { voices: ['chat'] } }],
        canWrite: true,
      });
    const response = await request(app).get('/api/tenant/library/skills').set(asUser(ADA));
    expect(response.status).toBe(200);
    expect(response.body.skills[0].name).toBe('a-skill');
    expect(response.body.voices.sort()).toEqual(['chat', 'work']);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(asked[0].url).toBe('http://127.0.0.1:8330/v1/library/skills');
    expect(asked[0].headers.authorization).toBe('Bearer bearer-key');
    expect(claimsOf(asked[0].headers)).toMatchObject({
      uid: ADA.id,
      email: ADA.email,
      aud: 'skills',
    });
  });

  it('signs every call for the session’s person: no query, body or header names another', async () => {
    const forged = { 'x-vera-identity': 'v1.forged', 'x-vera-machine': 'devbox' };
    const calls = [
      request(app).get(`/api/tenant/library/rules?user=${SAM.id}&email=${SAM.email}`),
      request(app).get('/api/tenant/library/history?name=a-skill&machine=devbox&limit=5'),
      request(app).get('/api/tenant/library/proposals?state=open'),
      request(app).get('/api/tenant/library/machines/devbox/notes'),
      request(app)
        .put('/api/tenant/library/rules/rules.md')
        .send({ text: 'Never push to main.', user: SAM.id, email: SAM.email, uid: SAM.id }),
      request(app)
        .post('/api/tenant/library/undo')
        .send({ commit: COMMIT, user: SAM.id, person: SAM.email }),
    ];
    for (const call of calls) {
      const response = await call.set(asUser(ADA)).set(forged);
      expect(response.status).toBe(200);
    }
    expect(asked).toHaveLength(calls.length);
    for (const { headers, init } of asked) {
      expect(claimsOf(headers)).toMatchObject({ uid: ADA.id, email: ADA.email, aud: 'skills' });
      expect(headers['x-vera-identity']).not.toBe('v1.forged');
      expect(headers['x-vera-machine']).toBeUndefined();
      expect(headers.cookie).toBeUndefined();
      expect(String(init.body ?? '')).not.toContain(SAM.id);
      expect(String(init.body ?? '')).not.toContain(SAM.email);
    }
    const bySam = await request(app).get('/api/tenant/library/rules').set(asUser(SAM));
    expect(bySam.status).toBe(200);
    expect(claimsOf(asked[asked.length - 1].headers)).toMatchObject({ uid: SAM.id });
  });

  it('forwards the history with its name, machine and limit filters', async () => {
    answer = () => reply(200, { entries: [] });
    const response = await request(app)
      .get('/api/tenant/library/history?name=a-skill&machine=build-box&limit=7&other=1')
      .set(asUser(ADA));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ entries: [] });
    expect(asked[0].url).toBe(
      'http://127.0.0.1:8330/v1/library/history?name=a-skill&machine=build-box&limit=7',
    );

    await request(app).get('/api/tenant/library/history').set(asUser(ADA));
    expect(asked[1].url).toBe('http://127.0.0.1:8330/v1/library/history');

    // One rules file's, or one machine's notes', commits.
    await request(app)
      .get('/api/tenant/library/history?file=rules/rules.md&limit=10')
      .set(asUser(ADA));
    expect(asked[2].url).toBe(
      'http://127.0.0.1:8330/v1/library/history?file=rules%2Frules.md&limit=10',
    );
    await request(app)
      .get('/api/tenant/library/history?file=machines/build-box/notes.md')
      .set(asUser(ADA));
    expect(asked[3].url).toBe(
      'http://127.0.0.1:8330/v1/library/history?file=machines%2Fbuild-box%2Fnotes.md',
    );
  });

  it('forwards the usage window as the session’s person, and refuses a window that is not a number', async () => {
    answer = () => reply(200, { days: 30, since: null, skills: [] });
    expect((await request(app).get('/api/tenant/library/usage').set(asUser(ADA))).status).toBe(200);
    expect(asked[0].url).toBe('http://127.0.0.1:8330/v1/library/usage');
    expect(claimsOf(asked[0].headers)).toMatchObject({ uid: ADA.id, aud: 'skills' });
    await request(app).get(`/api/tenant/library/usage?days=7&user=${SAM.id}`).set(asUser(ADA));
    expect(asked[1].url).toBe('http://127.0.0.1:8330/v1/library/usage?days=7');

    for (const days of ['abc', '1000', '-1', '3.5']) {
      const refused = await request(app)
        .get(`/api/tenant/library/usage?days=${days}`)
        .set(asUser(ADA));
      expect(refused.status).toBe(400);
    }
    expect(asked).toHaveLength(2);
  });

  it('refuses a history filter that is not a name, a machine id or a number', async () => {
    for (const query of [
      'name=A..b',
      'name=has%20space',
      'machine=../x',
      'limit=abc',
      'file=skills/x/SKILL.md',
      'file=..%2Fx',
      'file=rules/other.md',
      'file=machines/Not_An_Id/notes.md',
    ]) {
      const response = await request(app)
        .get(`/api/tenant/library/history?${query}`)
        .set(asUser(ADA));
      expect([400, 404]).toContain(response.status);
    }
    expect(asked).toEqual([]);
  });

  it('writes the audience of one skill with the fields the service takes and nothing else', async () => {
    const response = await request(app)
      .post('/api/tenant/library/skills/a-skill/audience')
      .set(asUser(ADA))
      .send({
        voices: ['chat'],
        agents: true,
        machines: ['devbox'],
        why: 'Chosen on the Skills page',
        description: 'rewritten',
        body: 'rewritten',
        origin: 'learned',
      });
    expect(response.status).toBe(200);
    expect(asked[0].url).toBe('http://127.0.0.1:8330/v1/library/skills/a-skill/audience');
    expect(asked[0].init.method).toBe('POST');
    expect(JSON.parse(asked[0].init.body)).toEqual({
      voices: ['chat'],
      agents: true,
      machines: ['devbox'],
      why: 'Chosen on the Skills page',
    });

    await request(app)
      .post('/api/tenant/library/skills/a-skill/audience')
      .set(asUser(ADA))
      .send({ agents: false, machines: null });
    expect(JSON.parse(asked[1].init.body)).toEqual({ agents: false, machines: null });
  });

  it('refuses an audience that is not shaped as the service takes it', async () => {
    const send = (name, body) =>
      request(app).post(`/api/tenant/library/skills/${name}/audience`).set(asUser(ADA)).send(body);
    expect((await send('a-skill', { voices: 'chat' })).status).toBe(400);
    expect((await send('a-skill', { voices: [1] })).status).toBe(400);
    expect((await send('a-skill', { agents: 'yes' })).status).toBe(400);
    expect((await send('a-skill', { machines: ['../x'] })).status).toBe(400);
    expect((await send('A_Skill', { agents: true })).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it('undoes a commit by its id alone', async () => {
    const ok = await request(app)
      .post('/api/tenant/library/undo')
      .set(asUser(ADA))
      .send({ commit: COMMIT, why: 'Undone on the Skills page', extra: 'x' });
    expect(ok.status).toBe(200);
    expect(asked[0].url).toBe('http://127.0.0.1:8330/v1/library/undo');
    expect(JSON.parse(asked[0].init.body)).toEqual({
      commit: COMMIT,
      why: 'Undone on the Skills page',
    });
    const bad = await request(app)
      .post('/api/tenant/library/undo')
      .set(asUser(ADA))
      .send({ commit: 'HEAD~1' });
    expect(bad.status).toBe(400);
    expect(asked).toHaveLength(1);
  });

  it('reads the rules and writes one of the three files', async () => {
    answer = () =>
      reply(200, { files: { profile: '', rules: 'R', writing: '' }, tokens: 3, limit: 8000 });
    const read = await request(app).get('/api/tenant/library/rules').set(asUser(ADA));
    expect(read.body.limit).toBe(8000);
    expect(asked[0].url).toBe('http://127.0.0.1:8330/v1/library/rules');

    answer = () => reply(200, { ok: true, action: 'update', file: 'writing.md', commit: COMMIT });
    const saved = await request(app)
      .put('/api/tenant/library/rules/writing.md')
      .set(asUser(ADA))
      .send({ text: 'Write short.\n', why: 'Edited on the Skills page' });
    expect(saved.status).toBe(200);
    expect(asked[1].init.method).toBe('PUT');
    expect(asked[1].url).toBe('http://127.0.0.1:8330/v1/library/rules/writing.md');
    expect(JSON.parse(asked[1].init.body)).toEqual({
      text: 'Write short.\n',
      why: 'Edited on the Skills page',
    });

    expect(
      (
        await request(app)
          .put('/api/tenant/library/rules/other.md')
          .set(asUser(ADA))
          .send({ text: 'x' })
      ).status,
    ).toBe(404);
    expect(
      (await request(app).put('/api/tenant/library/rules/rules.md').set(asUser(ADA)).send({}))
        .status,
    ).toBe(400);
    expect(asked).toHaveLength(2);
  });

  it('reads and writes a machine’s notes by its id', async () => {
    await request(app).get('/api/tenant/library/machines/build-box/notes').set(asUser(ADA));
    expect(asked[0].url).toBe('http://127.0.0.1:8330/v1/library/machines/build-box/notes');
    await request(app)
      .put('/api/tenant/library/machines/build-box/notes')
      .set(asUser(ADA))
      .send({ text: 'Only 4 GB here.\n' });
    expect(asked[1].init.method).toBe('PUT');
    expect(JSON.parse(asked[1].init.body)).toEqual({ text: 'Only 4 GB here.\n' });
    expect(
      (await request(app).get('/api/tenant/library/machines/..%2Fx/notes').set(asUser(ADA))).status,
    ).toBe(404);
    expect(asked).toHaveLength(2);
  });

  it('lists the proposals by state and carries the person’s decision', async () => {
    await request(app).get('/api/tenant/library/proposals?state=open').set(asUser(ADA));
    expect(asked[0].url).toBe('http://127.0.0.1:8330/v1/library/proposals?state=open');
    await request(app).get('/api/tenant/library/proposals').set(asUser(ADA));
    expect(asked[1].url).toBe('http://127.0.0.1:8330/v1/library/proposals');
    expect(
      (await request(app).get('/api/tenant/library/proposals?state=all').set(asUser(ADA))).status,
    ).toBe(400);

    const decided = await request(app)
      .post('/api/tenant/library/proposals/0123456789ab')
      .set(asUser(ADA))
      .send({ decision: 'approve', why: 'Applied on the Skills page', by: SAM.id });
    expect(decided.status).toBe(200);
    expect(asked[2].url).toBe('http://127.0.0.1:8330/v1/library/proposals/0123456789ab');
    expect(JSON.parse(asked[2].init.body)).toEqual({
      decision: 'approve',
      why: 'Applied on the Skills page',
    });
    expect(
      (
        await request(app)
          .post('/api/tenant/library/proposals/0123456789ab')
          .set(asUser(ADA))
          .send({ decision: 'maybe' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/tenant/library/proposals/not-an-id')
          .set(asUser(ADA))
          .send({ decision: 'refuse' })
      ).status,
    ).toBe(404);
    expect(asked).toHaveLength(3);
  });

  it('answers a refusal as the service said it, with its problems', async () => {
    answer = () =>
      reply(400, {
        ok: false,
        code: 'refused',
        message: 'the proposal no longer applies',
        problems: [{ message: 'the text it replaces is no longer in the file' }],
      });
    const response = await request(app)
      .post('/api/tenant/library/proposals/0123456789ab')
      .set(asUser(ADA))
      .send({ decision: 'approve' });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      ok: false,
      code: 'refused',
      message: 'the proposal no longer applies',
      problems: [{ message: 'the text it replaces is no longer in the file' }],
    });
  });

  it('answers 403 and 404 as the service did, and never the service’s own 401 as the person’s', async () => {
    answer = () => reply(403, { ok: false, code: 'forbidden', message: 'skills.create is needed' });
    const denied = await request(app)
      .put('/api/tenant/library/rules/rules.md')
      .set(asUser(ADA))
      .send({ text: 'x' });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('forbidden');

    answer = () => reply(401, { ok: false, code: 'unauthorized', message: 'no' });
    const refused = await request(app).get('/api/tenant/library/rules').set(asUser(ADA));
    expect(refused.status).toBe(502);
  });

  it('answers 502 when the service does not answer, and nothing else of the route is open', async () => {
    global.fetch = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const down = await request(app).get('/api/tenant/library/rules').set(asUser(ADA));
    expect(down.status).toBe(502);
    expect(down.body.code).toBe('unreachable');

    for (const [method, path] of [
      ['post', '/api/tenant/library/proposals'],
      ['put', '/api/tenant/library/skills/a-skill'],
      ['delete', '/api/tenant/library/skills/a-skill'],
      ['get', '/api/tenant/library/sources'],
    ]) {
      const response = await request(app)[method](path).set(asUser(ADA)).send({});
      expect(response.status).toBe(404);
    }
  });
});
