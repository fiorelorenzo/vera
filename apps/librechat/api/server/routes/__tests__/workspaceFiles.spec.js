const http = require('http');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

let mockUser = { id: 'user-1', email: 'Alice@Example.com', role: 'USER' };

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = mockUser;
    next();
  },
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const workspaceRouter = require('../workspaceFiles');
const { IDENTITY_ENV, verifiedClaims } = require('../../../test/identity');

const API_KEY = 'workspace-bearer';
const app = express();
app.set('query parser', 'extended');
app.use(express.json());
app.use('/api/workspace', workspaceRouter);

const claimsOf = (header) =>
  JSON.parse(Buffer.from(String(header).split('.')[1], 'base64url').toString('utf8'));
const signatureOk = (header) => verifiedClaims(header) !== null;

/** The workspace service's person routes, as a stub that keeps what it was asked and answers what the test set. */
let service;
let calls;
let answer;
const startService = () =>
  new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        calls.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const { status = 200, headers = { 'content-type': 'application/json' }, body } = answer;
        res.writeHead(status, headers);
        res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body ?? {}));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });

const ACCESS = {
  owner: 'owner@example.com',
  member: { grants: [], voices: ['*'], connectors: ['*'], sections: ['skills'] },
  roles: [
    {
      name: 'ops',
      admin: false,
      members: ['ops@example.com'],
      grants: [],
      voices: ['*'],
      connectors: ['*'],
      sections: ['files'],
    },
  ],
};

beforeAll(async () => {
  service = await startService();
});
afterAll(() => new Promise((resolve) => service.close(resolve)));

beforeEach(() => {
  calls = [];
  answer = { body: { path: '', entries: [] } };
  mockUser = { id: 'user-1', email: 'Alice@Example.com', role: 'USER' };
  process.env.TENANT_WORKSPACE_URL = `http://127.0.0.1:${service.address().port}`;
  process.env.WORKSPACE_API_KEY = API_KEY;
  Object.assign(process.env, IDENTITY_ENV);
  delete process.env.TENANT_ACCESS;
});

afterEach(() => {
  delete process.env.TENANT_WORKSPACE_URL;
  delete process.env.WORKSPACE_API_KEY;
  delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
  delete process.env.TENANT_ACCESS;
});

describe('an upload', () => {
  const upload = (url) =>
    request(app).post(url).set('Content-Type', 'application/octet-stream').send(Buffer.from('a,b'));

  it('sends the bytes to the service as the session’s person, and says a taken name is taken', async () => {
    answer = { status: 409, body: { error: 'already exists', code: 'taken' } };
    const res = await upload('/api/workspace/upload?path=chat/a.csv');

    expect([res.status, res.body]).toEqual([409, { code: 'WORKSPACE_TAKEN' }]);
    expect(calls[0].url).toBe('/v1/person/upload?path=chat%2Fa.csv');
    expect(calls[0].body).toBe('a,b');
    expect(claimsOf(calls[0].headers['x-vera-identity']).uid).toBe('user-1');
  });

  it('refuses a path that steps out and a file over the cap without calling the service', async () => {
    expect((await upload('/api/workspace/upload?path=../a.csv')).status).toBe(400);
    const large = await request(app)
      .post('/api/workspace/upload?path=chat/big.bin')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(25 * 1024 * 1024 + 1));
    expect([large.status, large.body]).toEqual([413, { code: 'WORKSPACE_TOO_LARGE' }]);
    expect(calls).toHaveLength(0);
  });
});

describe('who a call to the workspace service is for', () => {
  it('lets somebody only in a team through with no section, signed as outside the installation', async () => {
    mockUser = { id: 'user-2', email: 'sam@example.com', role: 'PERSON' };
    const res = await request(app).get('/api/workspace/list');
    expect(res.status).toBe(200);
    const identity = calls[0].headers['x-vera-identity'];
    expect(identity.split('.')[0]).toBe('v3');
    expect(claimsOf(identity)).toMatchObject({ uid: 'user-2', aud: 'workspace-files' });
  });

  it('signs the session’s person for the Files page audience, with no voice, and sends the service’s own bearer', async () => {
    const res = await request(app).get('/api/workspace/list?path=chat/reports');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.url).toBe('/v1/person/list?path=chat%2Freports');
    expect(call.headers.authorization).toBe(`Bearer ${API_KEY}`);
    const claims = claimsOf(call.headers['x-vera-identity']);
    expect(claims).toMatchObject({
      uid: 'user-1',
      email: 'alice@example.com',
      aud: 'workspace-files',
    });
    expect(claims).not.toHaveProperty('voice');
    expect(signatureOk(call.headers['x-vera-identity'])).toBe(true);
  });

  it.each([
    ['list', 'GET', '/api/workspace/list?path=chat', undefined],
    ['trash', 'GET', '/api/workspace/trash', undefined],
    ['move', 'POST', '/api/workspace/move', { from: 'chat/a.txt', to: 'research/a.txt' }],
    ['delete', 'POST', '/api/workspace/delete', { path: 'chat/a.txt' }],
    [
      'restore',
      'POST',
      '/api/workspace/restore',
      { id: '2026-12-19T10-00-00-000Z-ab12cd', voice: 'chat' },
    ],
  ])(
    '%s is made as the session’s person whoever the request names',
    async (_name, verb, url, body) => {
      mockUser = { id: 'user-9', email: 'nina@example.com', role: 'USER' };
      const asked = request(app)[verb.toLowerCase()](url);
      await (body ? asked.send(body) : asked);

      expect(calls).toHaveLength(1);
      expect(claimsOf(calls[0].headers['x-vera-identity']).uid).toBe('user-9');
    },
  );

  it('never forwards a user id, a voice or any other name the browser adds, and never calls the service for it', async () => {
    const queries = [
      '?path=chat&userId=user-2',
      '?path=chat&uid=user-2',
      '?path=chat&voice=research',
      '?path=chat&path=research',
      '?path[$ne]=x',
      '?user=user-2',
    ];
    for (const query of queries) {
      const res = await request(app).get(`/api/workspace/list${query}`);
      expect([query, res.status, res.body]).toEqual([
        query,
        400,
        { code: 'INVALID_WORKSPACE_PATH' },
      ]);
    }
    expect((await request(app).get('/api/workspace/trash?userId=user-2')).status).toBe(400);
    for (const [route, body] of [
      ['move', { from: 'chat/a.txt', to: 'research/a.txt', userId: 'user-2' }],
      ['move', { from: 'chat/a.txt', to: 'research/a.txt', voice: 'research' }],
      ['delete', { path: 'chat/a.txt', userId: 'user-2' }],
      ['delete', { path: ['chat/a.txt'] }],
      ['restore', { id: 'abc', voice: 'chat', userId: 'user-2' }],
      ['restore', { id: ['abc'], voice: 'chat' }],
      ['restore', { id: 'abc', voice: '../research' }],
      ['restore', { id: '../abc', voice: 'chat' }],
    ]) {
      const res = await request(app).post(`/api/workspace/${route}`).send(body);
      expect([route, body, res.status]).toEqual([route, body, 400]);
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses an absolute path, a parent step and a backslash before the service sees them', async () => {
    for (const path of [
      '/etc/passwd',
      '../chat/a.txt',
      'chat/../../x',
      'chat\\a.txt',
      'chat/a\u0000.txt',
      'a'.repeat(1025),
    ]) {
      const read = await request(app).get('/api/workspace/file').query({ path });
      expect([path.slice(0, 20), read.status]).toEqual([path.slice(0, 20), 400]);
      const moved = await request(app)
        .post('/api/workspace/move')
        .send({ from: path, to: 'research/a.txt' });
      expect([path.slice(0, 20), moved.status]).toEqual([path.slice(0, 20), 400]);
      const there = await request(app)
        .post('/api/workspace/move')
        .send({ from: 'chat/a.txt', to: path });
      expect([path.slice(0, 20), there.status]).toEqual([path.slice(0, 20), 400]);
    }
    expect((await request(app).get('/api/workspace/file')).status).toBe(400);
    expect((await request(app).post('/api/workspace/delete').send({ path: '' })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('hands the service the path cleaned of empty and dot steps, and the body it is allowed to have', async () => {
    await request(app)
      .post('/api/workspace/move')
      .send({ from: 'chat//./a.txt', to: 'research/b/' });

    expect(calls[0].url).toBe('/v1/person/move');
    expect(JSON.parse(calls[0].body)).toEqual({ from: 'chat/a.txt', to: 'research/b' });
  });
});

describe('what the page is told', () => {
  it('sends a file as an attachment that a browser never runs, and a vector picture or a page as plain bytes', async () => {
    answer = {
      headers: { 'content-type': 'image/svg+xml' },
      body: Buffer.from('<svg onload="alert(1)"/>'),
    };
    const svg = await request(app).get('/api/workspace/file?path=chat/a.svg');
    expect(svg.status).toBe(200);
    expect(svg.headers['content-type']).toBe('application/octet-stream');
    expect(svg.headers['x-content-type-options']).toBe('nosniff');
    expect(svg.headers['content-security-policy']).toContain('sandbox');
    expect(svg.headers['content-disposition']).toBe("attachment; filename*=UTF-8''a.svg");

    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(5000)]);
    answer = { headers: { 'content-type': 'application/pdf' }, body: pdf };
    const res = await request(app)
      .get('/api/workspace/file?path=chat/Fattura%20Wix.pdf')
      .buffer(true)
      .parse((r, done) => {
        const chunks = [];
        r.on('data', (chunk) => chunks.push(chunk));
        r.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toContain('Fattura%20Wix.pdf');
    expect(Buffer.compare(res.body, pdf)).toBe(0);
  });

  it.each([
    [409, { error: 'a run is in progress', code: 'busy' }, 409, 'WORKSPACE_BUSY'],
    [
      400,
      { error: 'something is already at the original place', code: 'taken' },
      400,
      'WORKSPACE_TAKEN',
    ],
    [404, { error: 'not found', code: 'not_found' }, 404, 'WORKSPACE_NOT_FOUND'],
    [413, { error: 'too big', code: 'too_large' }, 413, 'WORKSPACE_TOO_LARGE'],
    [400, { error: 'anything else' }, 400, 'WORKSPACE_REFUSED'],
    [400, { error: 'x', code: 'sql; drop' }, 400, 'WORKSPACE_REFUSED'],
  ])(
    'words a %s from the service as a code, never as its text',
    async (status, body, expected, code) => {
      answer = { status, body };
      const res = await request(app)
        .post('/api/workspace/move')
        .send({ from: 'chat/a.txt', to: 'research/a.txt' });
      expect([res.status, res.body]).toEqual([expected, { code }]);
    },
  );

  it.each([401, 403, 500, 503])(
    'hides a %s of the service behind one answer, and says nothing of its key',
    async (status) => {
      answer = { status, body: { error: `no: ${API_KEY}` } };
      const res = await request(app).get('/api/workspace/list');
      expect([res.status, res.body]).toEqual([502, { code: 'WORKSPACE_UNAVAILABLE' }]);
    },
  );

  it('answers 502 when the service cannot be reached', async () => {
    process.env.TENANT_WORKSPACE_URL = 'http://127.0.0.1:1';
    const res = await request(app).get('/api/workspace/list');
    expect([res.status, res.body]).toEqual([502, { code: 'WORKSPACE_UNAVAILABLE' }]);
  });

  it('is bound to nothing without a workspace, a key or an identity key', async () => {
    for (const name of [
      'TENANT_WORKSPACE_URL',
      'WORKSPACE_API_KEY',
      'VERA_IDENTITY_SIGNING_KEY_FILE',
      'VERA_TENANT_ID',
    ]) {
      const held = process.env[name];
      delete process.env[name];
      const res = await request(app).get('/api/workspace/list');
      expect([name, res.status, res.body]).toEqual([
        name,
        404,
        { code: 'WORKSPACE_NOT_CONFIGURED' },
      ]);
      process.env[name] = held;
    }
    expect(calls).toHaveLength(0);
  });

  it('answers the app’s own 404 for any other route or verb', async () => {
    expect((await request(app).post('/api/workspace/list')).status).toBe(404);
    expect((await request(app).get('/api/workspace/move')).status).toBe(404);
    expect((await request(app).put('/api/workspace/file')).status).toBe(404);
    expect((await request(app).get('/api/workspace/anything')).status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe('the files section', () => {
  beforeEach(() => {
    process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
  });

  it('refuses a member whose role lists no files section, and asks the service nothing', async () => {
    mockUser = { id: 'user-2', email: 'member@example.com', role: 'USER' };
    const res = await request(app).get('/api/workspace/list');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'files' });
    expect(calls).toHaveLength(0);
  });

  it('answers a role that lists it, and the owner', async () => {
    for (const email of ['ops@example.com', 'owner@example.com']) {
      mockUser = { id: 'user-3', email, role: 'USER' };
      const res = await request(app).get('/api/workspace/list');
      expect([email, res.status]).toEqual([email, 200]);
    }
  });
});
