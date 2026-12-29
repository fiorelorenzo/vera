const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');

let mockUser;
const mockPostNote = jest.fn();
const mockFindUsers = jest.fn();
const mockSearchPrincipals = jest.fn();
const mockClaim = jest.fn();

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (mockUser == null) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = mockUser;
    next();
  },
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../tenant', () => ({ postNote: (...args) => mockPostNote(...args) }));
jest.mock('~/server/services/tenantGuests', () => ({
  defaultGuests: () => ({ claimForShare: (...args) => mockClaim(...args) }),
}));
jest.mock('~/models', () => ({
  findUsers: (...args) => mockFindUsers(...args),
  searchPrincipals: (...args) => mockSearchPrincipals(...args),
}));

const reads = require('../publishedArtifacts');
const answers = require('../publishedArtifactAnswers');
const share = require('../publishedArtifactShare');
const { IDENTITY_ENV } = require('../../../test/identity');

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16),
]);
const OWNER = { id: 'uOwner', email: 'owner@example.com', name: 'Owner' };
const BEA = { id: 'uBea', email: 'bea@example.com', name: 'Bea' };
const CAL = { id: 'uCal', email: 'cal@example.com', name: 'Cal' };
const PEOPLE = [OWNER, BEA, CAL];
const QUESTIONS = [
  { id: 'layout', text: 'Which layout?', kind: 'choice', options: ['list first', 'page first'] },
  { id: 'why', text: 'Anything else?', kind: 'open' },
];

const app = express();
app.use('/api/artifacts', reads);
app.use('/api/artifacts', answers);
app.use('/api/artifacts', share);

describe('sharing an artifact', () => {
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
    'JWT_SECRET',
  ].map((name) => [name, process.env[name]]);

  const file = (slug) => path.join(root, slug, 'artifact.json');
  const manifestOf = (slug) => JSON.parse(fs.readFileSync(file(slug), 'utf8'));
  const callerOf = (init) =>
    JSON.parse(Buffer.from(init.headers['x-vera-identity'].split('.')[1], 'base64url')).uid;

  function publish(slug, over = {}) {
    const dir = path.join(root, slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>sketch</h1>');
    fs.writeFileSync(path.join(dir, 'thumb.png'), PNG);
    fs.writeFileSync(
      file(slug),
      JSON.stringify({
        slug,
        title: `Title of ${slug}`,
        project: 'vera',
        question: 'Which layout?',
        createdAt: '2026-10-19T08:00:00Z',
        by: 'omp',
        userId: OWNER.id,
        questions: QUESTIONS.map((q) =>
          q.id === 'layout'
            ? { ...q, answer: { value: 'page first', at: '2026-10-19T09:00:00Z' } }
            : q,
        ),
        ...over,
      }),
    );
  }

  /**
   * The artifacts service, just enough of it: what the head asks of it as a person and what it files in the manifest the head reads.
   * The owner's share and a reader's first opening are the two writes; every other refusal is the service's own and tested there.
   */
  function fakeService(url, init) {
    const [, slug, action] = new URL(url).pathname.match(/^\/artifacts\/([^/]+)\/([^/]+)$/);
    const body = init.body ? JSON.parse(init.body) : {};
    const caller = callerOf(init);
    serviceCalls.push({ slug, action, body, caller });
    const reply = (status, json = {}) => ({ ok: status < 300, status, json: async () => json });
    const manifest = manifestOf(slug);
    if (action === 'share') {
      if (caller !== manifest.userId) {
        return reply(403, { error: { code: 'read_only', message: 'only the owner' } });
      }
      const users = body.users ?? [];
      if (body.everyone || users.length) {
        manifest.share = { everyone: body.everyone === true, users };
      } else {
        delete manifest.share;
      }
      fs.writeFileSync(file(slug), JSON.stringify(manifest));
      return reply(200);
    }
    if (action === 'public') {
      if (caller !== manifest.userId) {
        return reply(403, { error: { code: 'read_only', message: 'only the owner' } });
      }
      if (body.enabled) {
        manifest.publicToken = manifest.publicToken ?? 'p'.repeat(32);
      } else {
        delete manifest.publicToken;
      }
      fs.writeFileSync(file(slug), JSON.stringify(manifest));
      return reply(200);
    }
    if (action === 'close') {
      if (caller !== manifest.userId) {
        return reply(403, { error: { code: 'read_only', message: 'only the owner' } });
      }
      fs.rmSync(path.join(root, slug), { recursive: true, force: true });
      return reply(200, { closed: slug });
    }
    if (action === 'seen') {
      if (caller === manifest.userId) {
        manifest.seenAt = manifest.seenAt ?? '2026-10-20T08:00:00Z';
      } else {
        manifest.seenBy = { ...manifest.seenBy, [caller]: '2026-10-20T08:00:00Z' };
      }
      fs.writeFileSync(file(slug), JSON.stringify(manifest));
      return reply(200);
    }
    return reply(500);
  }

  beforeEach(() => {
    mockUser = OWNER;
    mockPostNote.mockReset().mockResolvedValue({ status: 'posted' });
    mockFindUsers
      .mockReset()
      .mockImplementation(async (criteria) =>
        PEOPLE.filter((p) => criteria._id.$in.includes(p.id)).map((p) => ({ ...p, _id: p.id })),
      );
    mockSearchPrincipals.mockReset().mockResolvedValue(PEOPLE);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'published-artifact-share-'));
    root = path.join(tmp, 'root');
    fs.mkdirSync(root);
    process.env.TENANT_ARTIFACTS_DIR = root;
    process.env.TENANT_ARTIFACTS_URL = 'http://127.0.0.1:8327';
    process.env.ARTIFACTS_API_KEY = 'key-for-the-tests';
    process.env.JWT_SECRET = 'a-jwt-secret-for-the-tests';
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: OWNER.email,
      ownerUserId: OWNER.id,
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

  const as = (user) => {
    mockUser = user;
  };
  const slugsOf = async () =>
    (await request(app).get('/api/artifacts/items')).body.items.map((i) => i.slug);
  const put = (slug, body) => request(app).post(`/api/artifacts/items/${slug}/share`).send(body);

  describe('the public link', () => {
    const link = (slug, body) =>
      request(app).post(`/api/artifacts/items/${slug}/public`).send(body);

    it('turns on for the owner as the signed-in person, tells where it opens, shows in their ticket and never in the list or to a reader', async () => {
      publish('mine-one');
      const on = await link('mine-one', { enabled: true });
      expect([on.status, on.body]).toEqual([
        200,
        {
          publicPath: `/api/artifacts/public/mine-one/${'p'.repeat(32)}/`,
          publicExpiresAt: null,
          artifactExpiresAt: expect.any(String),
        },
      ]);
      expect(serviceCalls).toEqual([
        { slug: 'mine-one', action: 'public', body: { enabled: true }, caller: OWNER.id },
      ]);
      const ticket = (await request(app).get('/api/artifacts/items/mine-one/ticket')).body;
      expect(ticket.public).toBe(true);
      expect((await request(app).get('/api/artifacts/items/mine-one/share')).body.publicPath).toBe(
        on.body.publicPath,
      );
      const listed = (await request(app).get('/api/artifacts/items')).body.items[0];
      expect(JSON.stringify(listed)).not.toContain('p'.repeat(32));
      await put('mine-one', { everyone: true });
      as(BEA);
      const read = (await request(app).get('/api/artifacts/items/mine-one/ticket')).body;
      expect(read.role).toBe('reader');
      expect(JSON.stringify(read)).not.toContain('p'.repeat(32));
    });

    it('is listed and turned off by its owner without the artifacts section, and by nobody else', async () => {
      publish('mine-one');
      publish('quiet-one');
      await link('mine-one', { enabled: true });
      process.env.TENANT_ACCESS = JSON.stringify({
        owner: 'someone@example.com',
        member: { grants: [], voices: ['*'], connectors: ['*'] },
        roles: [{ name: 'staff', members: [OWNER.email, BEA.email], grants: [], sections: [] }],
      });
      expect((await request(app).get('/api/artifacts/items')).status).toBe(403);

      const mine = await request(app).get('/api/artifacts/public-links');
      expect(mine.body.items.map((item) => item.slug)).toEqual(['mine-one']);
      expect(JSON.stringify(mine.body)).not.toContain('p'.repeat(32));
      as(BEA);
      expect((await request(app).get('/api/artifacts/public-links')).body.items).toEqual([]);
      expect((await request(app).delete('/api/artifacts/items/mine-one/public')).status).toBe(404);
      as(OWNER);
      expect((await request(app).delete('/api/artifacts/items/mine-one/public')).status).toBe(200);
      expect(manifestOf('mine-one').publicToken).toBeUndefined();
    });

    it('keeps a linked artifact in the list however many newer ones there are', async () => {
      publish('old-linked', { createdAt: '2026-01-01T08:00:00Z', publicToken: 'p'.repeat(32) });
      publish('old-quiet', { createdAt: '2026-01-01T08:00:00Z' });
      for (let index = 0; index < 200; index += 1) {
        publish(`newer-${index}`);
      }
      const slugs = await slugsOf();
      expect(slugs).toHaveLength(201);
      expect(slugs).toContain('old-linked');
      expect(slugs).not.toContain('old-quiet');
    });

    it('turns off, and the share the dialog saves afterwards still says where it stands', async () => {
      publish('mine-one');
      await link('mine-one', { enabled: true });
      expect((await put('mine-one', { everyone: true })).body.publicPath).not.toBeNull();
      expect(await link('mine-one', { enabled: false })).toMatchObject({
        status: 200,
        body: { publicPath: null },
      });
    });

    it('is the owner’s alone: a person it is only shared with gets a 403 and another person a 404, and no call is made', async () => {
      publish('mine-one', { share: { everyone: true, users: [] } });
      as(BEA);
      expect((await link('mine-one', { enabled: true })).status).toBe(403);
      publish('private-one');
      expect((await link('private-one', { enabled: true })).status).toBe(404);
      expect(serviceCalls).toEqual([]);
    });

    it('refuses a body that does not say on or off', async () => {
      publish('mine-one');
      for (const body of [{}, { enabled: 'yes' }, { enabled: 1 }, []]) {
        expect((await link('mine-one', body)).status).toBe(400);
      }
      expect(serviceCalls).toEqual([]);
    });
  });

  it('is private by default: nobody else sees it, in the list, the ticket or the thumbnail', async () => {
    publish('mine-one');
    as(BEA);
    expect(await slugsOf()).toEqual([]);
    expect((await request(app).get('/api/artifacts/items/mine-one/ticket')).status).toBe(404);
    expect((await request(app).get('/api/artifacts/items/mine-one/thumb')).status).toBe(404);
  });

  it('shares with one person: it is in their list and opens, a third person still gets not found, and the owner is told who', async () => {
    publish('mine-one');
    const shared = await put('mine-one', { users: [BEA.id] });
    expect(shared.status).toBe(200);
    expect(shared.body).toEqual({
      everyone: false,
      people: [{ id: 'uBea', name: 'Bea', email: 'bea@example.com' }],
      publicPath: null,
    });
    expect(serviceCalls).toEqual([
      {
        slug: 'mine-one',
        action: 'share',
        body: { everyone: false, users: [BEA.id] },
        caller: OWNER.id,
      },
    ]);

    as(BEA);
    expect(await slugsOf()).toEqual(['mine-one']);
    const opened = await request(app).get('/api/artifacts/items/mine-one/ticket');
    expect(opened.status).toBe(200);
    expect(opened.body).toMatchObject({ role: 'reader', answered: 1, total: 2 });
    expect(opened.body.questions[0].answer.value).toBe('page first');
    expect((await request(app).get('/api/artifacts/items/mine-one/thumb')).status).toBe(200);

    as(CAL);
    expect(await slugsOf()).toEqual([]);
    const missing = await request(app).get('/api/artifacts/items/missing-one/ticket');
    const theirs = await request(app).get('/api/artifacts/items/mine-one/ticket');
    expect([theirs.status, theirs.body]).toEqual([missing.status, missing.body]);
    expect((await request(app).get('/api/artifacts/items/mine-one/thumb')).status).toBe(404);
  });

  it('shows a reader neither who else it is shared with nor the owner’s own state, and the owner both', async () => {
    publish('mine-one', {
      seenAt: '2026-10-19T10:00:00Z',
      conversationId: 'c0ffee00-1111-4222-8333-444455556666',
    });
    await put('mine-one', { users: [BEA.id, CAL.id] });
    as(BEA);
    const reader = await request(app).get('/api/artifacts/items/mine-one/ticket');
    expect(reader.body.share).toBeUndefined();
    expect(manifestOf('mine-one').seenAt).toBe('2026-10-19T10:00:00Z');
    expect(JSON.stringify(reader.body)).not.toContain(CAL.id);
    expect(JSON.stringify(reader.body)).not.toContain(OWNER.id);
    expect(reader.body.conversationId).toBeUndefined();
    const listed = (await request(app).get('/api/artifacts/items')).body.items[0];
    expect(listed).toMatchObject({ slug: 'mine-one', role: 'reader', seen: true });
    expect(listed.share).toBeUndefined();
    as(OWNER);
    const owner = (await request(app).get('/api/artifacts/items')).body.items[0];
    expect(owner).toMatchObject({ role: 'owner', shared: true, seen: true });
    const own = (await request(app).get('/api/artifacts/items/mine-one/ticket')).body;
    expect(own.conversationId).toBe('c0ffee00-1111-4222-8333-444455556666');
    expect(own.share).toEqual({
      everyone: false,
      users: [BEA.id, CAL.id],
    });
  });

  it('sharing with everyone opens it for all, and unsharing removes it on the next load', async () => {
    publish('mine-one');
    await put('mine-one', { everyone: true });
    for (const person of [BEA, CAL]) {
      as(person);
      expect(await slugsOf()).toEqual(['mine-one']);
    }
    as(OWNER);
    await put('mine-one', { everyone: false, users: [BEA.id] });
    as(CAL);
    expect(await slugsOf()).toEqual([]);
    expect((await request(app).get('/api/artifacts/items/mine-one/ticket')).status).toBe(404);
    as(BEA);
    expect(await slugsOf()).toEqual(['mine-one']);
    as(OWNER);
    await put('mine-one', {});
    as(BEA);
    expect(await slugsOf()).toEqual([]);
    expect((await request(app).get('/api/artifacts/items/mine-one/ticket')).status).toBe(404);
    expect(manifestOf('mine-one').share).toBeUndefined();
  });

  it('never serves the manifest under a ticket, to the owner or to a person it is shared with', async () => {
    publish('mine-one', { share: { everyone: true, users: [] } });
    for (const person of [OWNER, BEA]) {
      as(person);
      const { path: viewPath } = (await request(app).get('/api/artifacts/items/mine-one/ticket'))
        .body;
      expect((await request(app).get(`${viewPath}index.html`)).status).toBe(200);
      for (const name of ['artifact.json', 'artifact.json/']) {
        const res = await request(app).get(`${viewPath}${name}`);
        expect([person.id, name, res.status]).toEqual([person.id, name, 404]);
        expect(res.text).not.toContain(OWNER.id);
      }
    }
  });

  it('marks a reader’s opening as theirs: the service is called as the reader, and the owner’s own mark is untouched', async () => {
    publish('mine-one');
    await put('mine-one', { everyone: true });
    as(BEA);
    expect((await request(app).get('/api/artifacts/items')).body.items[0].seen).toBe(false);
    await request(app).get('/api/artifacts/items/mine-one/ticket');
    expect(serviceCalls.at(-1)).toMatchObject({ action: 'seen', caller: BEA.id });
    expect(manifestOf('mine-one').seenAt).toBeUndefined();
    expect(manifestOf('mine-one').seenBy).toEqual({ uBea: '2026-10-20T08:00:00Z' });
    expect((await request(app).get('/api/artifacts/items')).body.items[0].seen).toBe(true);
    as(CAL);
    expect((await request(app).get('/api/artifacts/items')).body.items[0].seen).toBe(false);
  });

  describe('what a person it is shared with cannot do', () => {
    beforeEach(async () => {
      publish('mine-one');
      await put('mine-one', { users: [BEA.id] });
      serviceCalls.length = 0;
      as(BEA);
    });

    it('answer, send the answers on, or change who it is shared with: a 403 that reaches no service', async () => {
      const answer = await request(app)
        .post('/api/artifacts/items/mine-one/answers')
        .send({ answers: { layout: 'list first' } });
      expect(answer.status).toBe(403);
      expect(answer.body).toEqual({ code: 'ARTIFACT_READ_ONLY' });
      expect(
        (await request(app).post('/api/artifacts/items/mine-one/postback').send({})).status,
      ).toBe(403);
      expect((await put('mine-one', { everyone: true })).status).toBe(403);
      expect((await request(app).get('/api/artifacts/items/mine-one/share')).status).toBe(403);
      expect((await request(app).get('/api/artifacts/items/mine-one/people?q=ca')).status).toBe(
        403,
      );
      expect(serviceCalls).toEqual([]);
      expect(manifestOf('mine-one').questions[0].answer.value).toBe('page first');
      expect(manifestOf('mine-one').share).toEqual({ everyone: false, users: [BEA.id] });
    });

    it('is not told anything by a third person’s attempt either: not found, the same as an artifact that does not exist', async () => {
      as(CAL);
      const answer = await request(app)
        .post('/api/artifacts/items/mine-one/answers')
        .send({ answers: { layout: 'list first' } });
      expect([answer.status, answer.body]).toEqual([404, { code: 'ARTIFACT_NOT_FOUND' }]);
      const shared = await put('mine-one', { everyone: true });
      const missing = await put('missing-one', { everyone: true });
      expect([shared.status, shared.body]).toEqual([missing.status, missing.body]);
      expect((await request(app).get('/api/artifacts/items/mine-one/share')).status).toBe(404);
      expect((await request(app).get('/api/artifacts/items/mine-one/people?q=be')).status).toBe(
        404,
      );
      expect(serviceCalls).toEqual([]);
    });
  });

  describe('the owner’s share, as the head checks it before the service does', () => {
    it('refuses an id that is not an account of this installation, and a share that is not a share, and calls nothing', async () => {
      publish('mine-one');
      const stranger = await put('mine-one', { users: ['uNobody'] });
      expect([stranger.status, stranger.body]).toEqual([400, { code: 'UNKNOWN_PERSON' }]);
      for (const body of [
        { users: 'uBea' },
        { users: [{ id: 'uBea' }] },
        { users: ['../x'] },
        { everyone: 'yes' },
        { users: Array.from({ length: 51 }, (_, i) => `u${i}`) },
      ]) {
        expect([(await put('mine-one', body)).status, body]).toEqual([400, body]);
      }
      expect(serviceCalls).toEqual([]);
    });

    it('passes on the teams that keep it, and only as team ids', async () => {
      publish('mine-one');
      const kept = 'c'.repeat(24);
      for (const teams of ['rebase', [{ id: kept }], ['not a team']]) {
        expect((await put('mine-one', { teams })).status).toBe(400);
      }
      expect(serviceCalls).toEqual([]);

      await put('mine-one', { users: [], teams: [kept] }).expect(200);
      await put('mine-one', { users: [] }).expect(200);
      expect(serviceCalls.map((call) => call.body)).toEqual([
        { everyone: false, users: [], teams: [kept] },
        { everyone: false, users: [] },
      ]);
    });

    describe('guests from outside', () => {
      const GWEN = { id: 'uGwen', email: 'gwen@outside.test', name: 'Gwen', role: 'GUEST' };
      beforeEach(() => {
        mockFindUsers
          .mockReset()
          .mockImplementation(async (filter) =>
            [...PEOPLE, GWEN].filter((person) => filter._id.$in.includes(person.id)),
          );
        mockClaim.mockReset().mockResolvedValue(true);
      });

      it('names a guest of the owner’s own, which the head asks the guests’ record about for artifacts, and shows it as a guest', async () => {
        publish('mine-one');
        const shared = await put('mine-one', { users: [BEA.id, GWEN.id] });
        expect(shared.status).toBe(200);
        expect(mockClaim).toHaveBeenCalledWith({
          inviter: expect.objectContaining({ id: OWNER.id }),
          ids: [GWEN.id],
          kind: 'artifacts',
        });
        expect(serviceCalls.at(-1).body.users).toEqual([BEA.id, GWEN.id]);
        expect(shared.body.people.find((p) => p.id === GWEN.id)).toMatchObject({ guest: true });
        expect(shared.body.people.find((p) => p.id === BEA.id).guest).toBeUndefined();
      });

      it('refuses another person’s guest, or one that is no longer active, and calls no service', async () => {
        publish('mine-one');
        mockClaim.mockResolvedValue(false);
        const refused = await put('mine-one', { users: [GWEN.id] });
        expect([refused.status, refused.body]).toEqual([400, { code: 'UNKNOWN_PERSON' }]);
        expect(serviceCalls).toEqual([]);
        // a share with no guest in it never asks
        mockClaim.mockClear();
        expect((await put('mine-one', { users: [BEA.id] })).status).toBe(200);
        expect(mockClaim).not.toHaveBeenCalled();
      });

      it('never offers a guest in the search: guests are shared with from the person’s own list', async () => {
        publish('mine-one');
        process.env.TENANT_ACCESS = JSON.stringify({
          owner: OWNER.email,
          ownerUserId: OWNER.id,
          member: { grants: [], voices: ['*'], connectors: ['*'] },
          roles: [],
        });
        mockSearchPrincipals.mockResolvedValue([BEA, GWEN]);
        const found = await request(app).get('/api/artifacts/items/mine-one/people?q=ea');
        expect(found.body.people.map((p) => p.id)).toEqual(['uBea']);
      });
    });

    it('never names the owner in the list it sends, and reads nothing else from the body', async () => {
      publish('mine-one');
      await put('mine-one', { users: [OWNER.id, BEA.id, BEA.id], userId: CAL.id, role: 'owner' });
      expect(serviceCalls).toEqual([
        {
          slug: 'mine-one',
          action: 'share',
          body: { everyone: false, users: [BEA.id] },
          caller: OWNER.id,
        },
      ]);
    });

    it('answers a service that refuses with its own code, and a service that is down with a 502', async () => {
      publish('mine-one');
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 413,
        json: async () => ({ error: { code: 'too_large', message: 'the manifest is full' } }),
      });
      const refused = await put('mine-one', { users: [BEA.id] });
      expect([refused.status, refused.body.code]).toEqual([413, 'too_large']);
      fetchSpy.mockRejectedValueOnce(new Error('down'));
      expect((await put('mine-one', { users: [BEA.id] })).status).toBe(502);
    });

    it('lists who it is shared with by name, and offers the people who can see the Artifacts page, not the owner', async () => {
      publish('mine-one');
      await put('mine-one', { everyone: false, users: [BEA.id] });
      const now = await request(app).get('/api/artifacts/items/mine-one/share');
      expect(now.body).toEqual({
        everyone: false,
        people: [{ id: 'uBea', name: 'Bea', email: 'bea@example.com' }],
        publicPath: null,
      });
      process.env.TENANT_ACCESS = JSON.stringify({
        owner: OWNER.email,
        ownerUserId: OWNER.id,
        member: { grants: [], voices: ['*'], connectors: ['*'], sections: ['artifacts'] },
        roles: [{ name: 'chat only', members: [CAL.email], sections: [] }],
      });
      const found = await request(app).get('/api/artifacts/items/mine-one/people?q=ea');
      expect(found.body.people.map((p) => p.id)).toEqual(['uBea']);
      expect(mockSearchPrincipals).toHaveBeenCalledWith('ea', 10, ['user']);
      mockSearchPrincipals.mockClear();
      expect((await request(app).get('/api/artifacts/items/mine-one/people?q=b')).body).toEqual({
        people: [],
      });
      expect(mockSearchPrincipals).not.toHaveBeenCalled();
    });
  });

  it('asks for a session on every route', async () => {
    publish('mine-one');
    mockUser = null;
    expect((await request(app).get('/api/artifacts/items/mine-one/share')).status).toBe(401);
    expect((await put('mine-one', { everyone: true })).status).toBe(401);
    expect((await request(app).get('/api/artifacts/items/mine-one/people?q=be')).status).toBe(401);
    expect(serviceCalls).toEqual([]);
  });

  describe('deleting an artifact', () => {
    const close = (slug) => request(app).post(`/api/artifacts/items/${slug}/close`).send({});

    it('passes the owner call to the service as the signed-in person and the artifact is gone', async () => {
      publish('mine-one');
      const done = await close('mine-one');
      expect([done.status, done.body]).toEqual([200, { closed: true }]);
      expect(serviceCalls).toEqual([
        { slug: 'mine-one', action: 'close', body: {}, caller: OWNER.id },
      ]);
      expect(await slugsOf()).toEqual([]);
    });

    it('is a 403 for a reader and leaves it, and a 404 for another person', async () => {
      publish('shared-one', { share: { everyone: true, users: [] } });
      publish('private-one');
      as(BEA);
      const refused = await close('shared-one');
      expect([refused.status, refused.body.code]).toEqual([403, 'ARTIFACT_READ_ONLY']);
      expect((await close('private-one')).status).toBe(404);
      expect(fs.existsSync(path.join(root, 'shared-one'))).toBe(true);
      expect(fs.existsSync(path.join(root, 'private-one'))).toBe(true);
    });

    it('passes the service refusal through when the service says no to a caller the head took for the owner', async () => {
      publish('mine-one');
      fetchSpy.mockImplementation(async () => ({
        ok: false,
        status: 403,
        json: async () => ({ error: { code: 'read_only', message: 'only the owner' } }),
      }));
      const refused = await close('mine-one');
      expect([refused.status, refused.body.code]).toEqual([403, 'read_only']);
    });
  });
});
