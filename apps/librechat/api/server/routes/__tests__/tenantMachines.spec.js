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
let mockMachines = [];
let mockUsers = [];
const mockSort = jest.fn();
const mockUserFind = jest.fn();
jest.mock('~/db/models', () => ({
  Machine: {
    find: () => {
      const query = {
        sort: (order) => {
          mockSort(order);
          return query;
        },
        lean: async () => mockMachines,
      };
      return query;
    },
  },
  MachinePairing: {},
  User: {
    find: (filter) => {
      mockUserFind(filter);
      const query = { select: () => query, lean: async () => mockUsers };
      return query;
    },
  },
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const router = require('../tenantMachines');

const app = express();
app.use('/api/tenant/machines', router);

const OWNER = { id: 'a'.repeat(24), email: 'owner@example.com' };
const VIEWER = { id: 'b'.repeat(24), email: 'viewer@example.com' };
const ADA = 'c'.repeat(24);
const SAM = 'd'.repeat(24);
const ENV = { ...process.env };
const ACCESS = JSON.stringify({
  owner: OWNER.email,
  roles: [{ id: 'viewers', grants: ['settings.read'], members: [VIEWER.email] }],
  member: {},
});

const machine = (id, user, extra = {}) => ({
  id,
  name: id,
  user,
  os: 'linux',
  hostname: `${id}.local`,
  createdAt: new Date('2026-11-01T00:00:00Z'),
  agents: [{ name: 'omp', version: '1', configured: { memory: true, skills: true, rules: true } }],
  receives: { memory: true, skills: true, rules: true },
  keyPrefix: 'vm_abcdefgh',
  keyHash: 'must-not-leave',
  ...extra,
});

describe('/api/tenant/machines', () => {
  beforeEach(() => {
    mockUser = OWNER;
    mockMachines = [];
    mockUsers = [];
    mockSort.mockClear();
    mockUserFind.mockClear();
    process.env.TENANT_ACCESS = ACCESS;
  });
  afterEach(() => {
    process.env = { ...ENV };
  });

  it('needs a session', async () => {
    mockUser = null;
    await request(app).get('/api/tenant/machines').expect(401);
  });

  it('is refused to a read-only viewer: machines are people-management data, behind users.manage', async () => {
    mockUser = VIEWER;
    mockMachines = [machine('laptop', ADA)];
    const res = await request(app).get('/api/tenant/machines').expect(403);
    expect(res.body).toEqual({ code: 'FORBIDDEN' });
  });

  it("lists every person's machines newest first, each with its owner, and nothing secret", async () => {
    mockMachines = [
      machine('laptop', ADA),
      machine('old-box', SAM, { revokedAt: new Date('2026-11-05T00:00:00Z') }),
      machine('orphan', 'e'.repeat(24)),
    ];
    mockUsers = [
      {
        _id: ADA,
        email: 'ada@example.com',
        name: 'Ada',
        avatar: 'https://cdn.example.com/ada.png',
      },
      { _id: SAM, email: 'sam@example.com', avatar: 'data:image/png;base64,AAAA' },
    ];
    const res = await request(app).get('/api/tenant/machines').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockSort).toHaveBeenCalledWith({ createdAt: -1 });
    expect(mockUserFind.mock.calls[0][0]._id.$in.sort()).toEqual([ADA, SAM, 'e'.repeat(24)].sort());
    const [laptop, oldBox, orphan] = res.body.machines;
    expect(laptop).toMatchObject({
      id: 'laptop',
      os: 'linux',
      hostname: 'laptop.local',
      memoryOnly: false,
      revokedAt: null,
      owner: { email: 'ada@example.com', name: 'Ada', avatar: 'https://cdn.example.com/ada.png' },
    });
    expect(oldBox.owner).toEqual({ email: 'sam@example.com', name: null, avatar: null });
    expect(oldBox.revokedAt).toBe('2026-11-05T00:00:00.000Z');
    expect(orphan.owner).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('must-not-leave');
    expect(laptop).not.toHaveProperty('keyHash');
  });
});
