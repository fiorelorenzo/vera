const express = require('express');
const request = require('supertest');

let mockUser;
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockUser) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = mockUser;
    return next();
  },
}));
let mockUsers = [];
const mockFind = jest.fn();
const mockPasskeyCount = jest.fn();
jest.mock('~/db/models', () => ({
  Passkey: { countDocuments: (...args) => mockPasskeyCount(...args) },
  User: {
    find: (...args) => {
      mockFind(...args);
      const query = {
        select: () => query,
        sort: () => query,
        limit: (n) => {
          query.max = n;
          return query;
        },
        lean: async () => mockUsers.slice(0, query.max ?? mockUsers.length),
      };
      return query;
    },
  },
}));
// The memory service reads a person's own bank by their user record; none is read here.
jest.mock('~/models', () => ({ getUserById: jest.fn() }));
jest.mock('@librechat/data-schemas', () => ({
  installationWork: (_reason, work) => work(),
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const mockEnd = jest.fn();
jest.mock('~/server/services/tenantEndAccess', () => ({
  defaultEndAccess: () => ({ end: (...args) => mockEnd(...args) }),
}));

const mockEndAllBy = jest.fn();
jest.mock('~/server/services/tenantGuests', () => ({
  defaultGuests: () => ({ endAllBy: (...args) => mockEndAllBy(...args) }),
}));
const mockTell = jest.fn();
jest.mock('../tenantGuests', () => ({ tellSettings: (...args) => mockTell(...args) }));

const mockChange = jest.fn();
jest.mock('~/server/services/tenantChangeAddress', () => ({
  defaultChangeAddress: (askSettings) => ({
    change: (...args) => mockChange(askSettings, ...args),
  }),
}));

const router = require('../tenantPeople');

const app = express();
app.use('/api/tenant/people', router);

const OWNER = { id: 'a'.repeat(24), email: 'owner@example.com' };
const VIEWER = { id: 'b'.repeat(24), email: 'viewer@example.com' };
const MEMBER = { id: 'c'.repeat(24), email: 'member@example.com' };
const ENV = { ...process.env };
const ACCESS = JSON.stringify({
  owner: OWNER.email,
  memoryServer: { identity: 'vera' },
  roles: [{ id: 'viewers', grants: ['settings.read'], members: [VIEWER.email] }],
  member: {},
});
const realFetch = global.fetch;

const row = (n, extra = {}) => ({
  _id: String(n).repeat(24).slice(0, 24),
  email: `Person${n}@Example.com`,
  name: `Person ${n}`,
  avatar: null,
  ...extra,
});

describe('/api/tenant/people', () => {
  beforeEach(() => {
    mockUser = OWNER;
    mockUsers = [];
    mockFind.mockClear();
    process.env.TENANT_ACCESS = ACCESS;
    delete process.env.TENANT_MEMORY_URL;
    delete process.env.TENANT_MEMORY_API_KEY;
  });
  afterEach(() => {
    process.env = { ...ENV };
    global.fetch = realFetch;
  });

  it('needs a session', async () => {
    mockUser = null;
    await request(app).get('/api/tenant/people/profiles').expect(401);
    await request(app).get('/api/tenant/people/memory-counts').expect(401);
  });

  describe('GET /passkeys', () => {
    it('answers the count to an administrator of the head and to whoever manages people, and to nobody else', async () => {
      mockPasskeyCount.mockResolvedValue(3);
      mockUser = MEMBER;
      await request(app).get('/api/tenant/people/passkeys').expect(403);
      mockUser = { ...MEMBER, role: 'ADMIN' };
      expect((await request(app).get('/api/tenant/people/passkeys').expect(200)).body).toEqual({
        count: 3,
      });
      mockUser = OWNER;
      await request(app).get('/api/tenant/people/passkeys').expect(200);
    });
  });

  describe('GET /profiles', () => {
    it('is refused without settings.read', async () => {
      mockUser = MEMBER;
      const res = await request(app).get('/api/tenant/people/profiles').expect(403);
      expect(res.body).toEqual({ code: 'FORBIDDEN' });
      expect(mockFind).not.toHaveBeenCalled();
    });

    it('answers name and avatar by lowercase email, uncached, to a read-only viewer', async () => {
      mockUser = VIEWER;
      mockUsers = [
        row(1, { avatar: 'https://cdn.example.com/a.png' }),
        row(2, { name: undefined, avatar: '/images/u/2.png' }),
      ];
      const res = await request(app).get('/api/tenant/people/profiles').expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({
        people: {
          'person1@example.com': { name: 'Person 1', avatar: 'https://cdn.example.com/a.png' },
          'person2@example.com': { name: null, avatar: '/images/u/2.png' },
        },
      });
    });

    it.each([
      ['a data URL', 'data:image/png;base64,AAAA'],
      ['a javascript URL', 'javascript:alert(1)'],
      ['plain http', 'http://cdn.example.com/a.png'],
      ['a protocol-relative address', '//cdn.example.com/a.png'],
      ['a bare string', 'avatar.png'],
      ['a non-string', 42],
      ['an empty string', ''],
    ])('passes %s as null', async (_label, avatar) => {
      mockUsers = [row(1, { avatar })];
      const res = await request(app).get('/api/tenant/people/profiles').expect(200);
      expect(res.body.people['person1@example.com']).toEqual({ name: 'Person 1', avatar: null });
    });

    it('keeps at most 500 people', async () => {
      mockUsers = Array.from({ length: 600 }, (_, i) => row(i + 1, { email: `p${i}@example.com` }));
      const res = await request(app).get('/api/tenant/people/profiles').expect(200);
      expect(Object.keys(res.body.people)).toHaveLength(500);
    });
  });

  describe('GET /memory-counts', () => {
    it('is refused to a read-only viewer: it takes users.manage', async () => {
      mockUser = VIEWER;
      const res = await request(app).get('/api/tenant/people/memory-counts').expect(403);
      expect(res.body).toEqual({ code: 'FORBIDDEN' });
    });

    it('says memory is not available, with every count null, when no memory is configured', async () => {
      mockUsers = [row(1), row(2)];
      global.fetch = jest.fn();
      const res = await request(app).get('/api/tenant/people/memory-counts').expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({
        available: false,
        counts: { 'person1@example.com': null, 'person2@example.com': null },
      });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('counts each person from one limit=0 read of their bank, and a failed bank is null', async () => {
      process.env.TENANT_MEMORY_URL = 'http://memory.test/v1/default/banks/{{VERA_USER_BANK}}';
      process.env.TENANT_MEMORY_API_KEY = 'memory-key';
      mockUsers = [row(1), row(2), row(3)];
      const calls = [];
      const realCall = global.fetch;
      global.fetch = jest.fn(async (url, init) => {
        calls.push({ url: String(url), method: init.method });
        if (calls.length === 2) {
          return { ok: false, status: 500, json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [{ text: 'secret' }], total: 7 }),
        };
      });
      const res = await request(app).get('/api/tenant/people/memory-counts').expect(200);
      global.fetch = realCall;
      expect(calls).toHaveLength(3);
      for (const call of calls) {
        expect(call.method).toBe('GET');
        expect(call.url).toMatch(/\/memories\/list\?limit=0$/);
      }
      expect(res.body.available).toBe(true);
      const values = Object.values(res.body.counts);
      expect(Object.keys(res.body.counts).sort()).toEqual([
        'person1@example.com',
        'person2@example.com',
        'person3@example.com',
      ]);
      expect(values.filter((v) => v === 7)).toHaveLength(2);
      expect(values.filter((v) => v === null)).toHaveLength(1);
      expect(JSON.stringify(res.body)).not.toContain('secret');
    });
  });
  describe('POST /end-access', () => {
    const SETTINGS = {
      TENANT_SETTINGS_URL: 'http://127.0.0.1:9000',
      TENANT_SETTINGS_API_KEY: 'k'.repeat(40),
    };
    const post = (body = { email: 'sue@example.com' }) =>
      request(app).post('/api/tenant/people/end-access').send(body);

    beforeEach(() => {
      Object.assign(process.env, SETTINGS);
      mockEnd.mockReset();
      mockEnd.mockResolvedValue({ ok: true, email: 'sue@example.com', userId: 'u1', machines: 1 });
      mockEndAllBy.mockReset().mockResolvedValue({ ended: [], failed: [] });
      mockTell.mockReset().mockResolvedValue(undefined);
      global.fetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ unchanged: false, job: { id: 'job-1' } }),
      }));
    });

    it('needs a session and the Settings service', async () => {
      mockUser = null;
      await post().expect(401);
      mockUser = OWNER;
      delete process.env.TENANT_SETTINGS_URL;
      await post().expect(404);
      expect(mockEnd).not.toHaveBeenCalled();
    });

    it('locks the person out first, then asks the Settings service to change the file as the caller', async () => {
      const res = await post({ email: 'Sue@Example.com' }).expect(200);

      expect(mockEnd).toHaveBeenCalledWith({ actor: OWNER, email: 'Sue@Example.com' });
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [url, init] = global.fetch.mock.calls[0];
      expect(url).toBe('http://127.0.0.1:9000/v1/people/end-access');
      expect(init.headers.authorization).toBe(`Bearer ${SETTINGS.TENANT_SETTINGS_API_KEY}`);
      expect(JSON.parse(init.body)).toEqual({ email: 'sue@example.com' });
      expect(res.body).toMatchObject({
        ended: true,
        email: 'sue@example.com',
        settings: { job: { id: 'job-1' } },
      });
    });

    describe('the guests of the person', () => {
      it('are ended by the account id of the person, not their address, and History is told of each as the caller', async () => {
        mockEndAllBy.mockResolvedValue({
          ended: ['g1@outside.test', 'g2@outside.test'],
          failed: [],
        });
        await post().expect(200);
        expect(mockEndAllBy).toHaveBeenCalledWith({ inviterId: 'u1', by: OWNER.id });
        expect(mockTell.mock.calls).toEqual([
          [OWNER, { action: 'end', email: 'g1@outside.test', by: 'departure' }],
          [OWNER, { action: 'end', email: 'g2@outside.test', by: 'departure' }],
        ]);
      });

      it('make the ending incomplete when one could not be ended, after the file was changed, so the page offers Finish removing', async () => {
        mockEndAllBy.mockResolvedValue({ ended: [], failed: ['g1@outside.test'] });
        const res = await post().expect(500);
        expect(res.body).toMatchObject({
          code: 'incomplete',
          ended: true,
          email: 'sue@example.com',
          failures: ['guests'],
        });
        expect(global.fetch).toHaveBeenCalledTimes(1);
        mockEndAllBy.mockRejectedValue(new Error('database busy'));
        expect((await post().expect(500)).body.failures).toEqual(['guests']);
        // asked again once they are ended: the ending is whole, with the steps that failed before kept
        mockEndAllBy.mockReset().mockResolvedValue({ ended: [], failed: [] });
        mockEnd.mockResolvedValue({
          ok: true,
          email: 'sue@example.com',
          userId: 'u1',
          machines: 0,
          failures: ['push'],
        });
        expect((await post().expect(500)).body.failures).toEqual(['push']);
      });

      it('are not looked for when the person had no account', async () => {
        mockEnd.mockResolvedValue({
          ok: true,
          email: 'sue@example.com',
          userId: null,
          machines: 0,
        });
        await post().expect(200);
        expect(mockEndAllBy).not.toHaveBeenCalled();
      });
    });

    it('answers a refusal as it is, and never reaches the Settings service', async () => {
      mockEnd.mockResolvedValue({ ok: false, status: 403, code: 'owner' });
      const res = await post({ email: OWNER.email }).expect(403);
      expect(res.body).toEqual({ code: 'owner' });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('says the person is locked out, with the steps that failed, when a clean-up after the mark failed', async () => {
      mockEnd.mockResolvedValue({
        ok: true,
        email: 'sue@example.com',
        userId: 'u1',
        machines: 0,
        failures: ['push'],
        settings: { unchanged: false, job: { id: 'job-1' } },
      });
      const res = await post().expect(500);
      expect(res.body).toEqual({
        code: 'incomplete',
        ended: true,
        email: 'sue@example.com',
        failures: ['push'],
        settings: { unchanged: false, job: { id: 'job-1' } },
      });
    });

    it('says the person is already locked out when the file could not be changed, so the page can finish it', async () => {
      global.fetch = jest.fn(async () => ({
        ok: false,
        status: 409,
        json: async () => ({ code: 'conflict' }),
      }));
      const refused = await post().expect(409);
      expect(refused.body).toEqual({ code: 'conflict', ended: true, email: 'sue@example.com' });

      global.fetch = jest.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      });
      const down = await post().expect(502);
      expect(down.body).toEqual({
        code: 'settings_unreachable',
        ended: true,
        email: 'sue@example.com',
      });
    });
  });

  describe('POST /change-address', () => {
    const SETTINGS = {
      TENANT_SETTINGS_URL: 'http://127.0.0.1:9000',
      TENANT_SETTINGS_API_KEY: 'k'.repeat(40),
    };
    const post = (body = { email: 'sue@example.com', newEmail: 'susan@example.org' }) =>
      request(app).post('/api/tenant/people/change-address').send(body);

    beforeEach(() => {
      Object.assign(process.env, SETTINGS);
      mockUser = OWNER;
      mockChange.mockReset();
      mockChange.mockResolvedValue({
        ok: true,
        email: 'susan@example.org',
        from: 'sue@example.com',
        renamed: true,
        settings: { unchanged: false, job: { id: 'job-1' } },
      });
    });

    it('needs a session and the Settings service', async () => {
      mockUser = null;
      await post().expect(401);
      mockUser = OWNER;
      delete process.env.TENANT_SETTINGS_URL;
      await post().expect(404);
      expect(mockChange).not.toHaveBeenCalled();
    });

    it('judges without changing when asked to, and answers the refusal the change would give', async () => {
      mockChange.mockResolvedValueOnce({
        ok: true,
        dryRun: true,
        email: 'susan@example.org',
        from: 'sue@example.com',
        renamed: true,
        settings: {},
      });
      const res = await post({
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
        dryRun: true,
      }).expect(200);
      expect(mockChange.mock.calls[0][1]).toMatchObject({ dryRun: true });
      expect(res.body).toEqual({
        dryRun: true,
        email: 'susan@example.org',
        from: 'sue@example.com',
      });
      mockChange.mockResolvedValueOnce({ ok: false, status: 409, code: 'sync_account' });
      const refused = await post({
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
        dryRun: true,
      }).expect(409);
      expect(refused.body).toEqual({ code: 'sync_account' });
    });

    it('asks the service as the caller and answers what changed', async () => {
      const res = await post({ email: 'sue@example.com', newEmail: 'Susan@Example.org' }).expect(
        200,
      );
      expect(mockChange).toHaveBeenCalledTimes(1);
      expect(mockChange.mock.calls[0][1]).toEqual({
        actor: OWNER,
        email: 'sue@example.com',
        newEmail: 'Susan@Example.org',
      });
      expect(res.body).toEqual({
        changed: true,
        email: 'susan@example.org',
        from: 'sue@example.com',
        renamed: true,
        settings: { unchanged: false, job: { id: 'job-1' } },
      });
    });

    it('passes the confirmed account on, and tells the page whose account holds the address', async () => {
      mockChange.mockResolvedValue({
        ok: false,
        status: 409,
        code: 'taken',
        account: { id: 'u9', name: 'Susan' },
      });
      const res = await post({
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
        confirmAccount: 'u9',
      }).expect(409);
      expect(mockChange.mock.calls[0][1].confirmAccount).toBe('u9');
      expect(res.body).toEqual({ code: 'taken', account: { id: 'u9', name: 'Susan' } });
    });

    it('answers a refusal as its status and code', async () => {
      mockChange.mockResolvedValue({ ok: false, status: 409, code: 'taken' });
      const res = await post().expect(409);
      expect(res.body).toEqual({ code: 'taken' });
    });

    it('reaches the Settings service with its key, a dry run first and then the change', async () => {
      global.fetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ dryRun: true, unchanged: false, userIds: ['u1'] }),
      }));
      mockChange.mockImplementation(async (askSettings, request) => {
        const judged = await askSettings({ ...request, dryRun: true });
        const asked = await askSettings(request);
        return {
          ok: true,
          email: 'x',
          from: 'y',
          renamed: false,
          settings: { ...judged.data, ...asked.data },
        };
      });
      await post().expect(200);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      const [url, init] = global.fetch.mock.calls[0];
      expect(url).toBe('http://127.0.0.1:9000/v1/people/change-address');
      expect(init.headers.authorization).toBe(`Bearer ${SETTINGS.TENANT_SETTINGS_API_KEY}`);
      expect(JSON.parse(init.body)).toEqual({
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
        dryRun: true,
      });
      expect(JSON.parse(global.fetch.mock.calls[1][1].body)).toEqual({
        email: 'sue@example.com',
        newEmail: 'susan@example.org',
      });
    });

    it('says the Settings service could not be reached, and passes its refusal on', async () => {
      global.fetch = jest.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      });
      mockChange.mockImplementation(async (askSettings, request) => {
        const asked = await askSettings(request);
        return { ok: false, status: asked.status, code: asked.code };
      });
      expect((await post().expect(502)).body).toEqual({ code: 'settings_unreachable' });

      global.fetch = jest.fn(async () => ({
        ok: false,
        status: 409,
        json: async () => ({ code: 'not_listed' }),
      }));
      expect((await post().expect(409)).body).toEqual({ code: 'not_listed' });
    });
  });
});
