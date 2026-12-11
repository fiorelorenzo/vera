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
jest.mock('~/db/models', () => ({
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
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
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
  memoryServer: { identity: 'assistant' },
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
      process.env.TENANT_MEMORY_URL = 'http://memory.test/v1/default/banks/{{ASSISTANT_USER_BANK}}';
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
});
