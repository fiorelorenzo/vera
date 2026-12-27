const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');

const mockAggregateUsage = jest.fn();
const mockSpend = jest.fn();
let mockUser;

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (!mockUser) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.user = mockUser;
    next();
  },
}));
jest.mock('~/models', () => ({
  aggregateUsage: (...args) => mockAggregateUsage(...args),
  spendStructuredTokens: (...args) => mockSpend(...args),
  /** The price table's answers: dollars per million tokens. */
  getMultiplier: ({ tokenType, endpointTokenConfig, model }) =>
    endpointTokenConfig?.[model]?.[tokenType] ?? (tokenType === 'prompt' ? 3 : 15),
  getCacheMultiplier: ({ cacheType, endpointTokenConfig, model }) =>
    endpointTokenConfig?.[model]?.[cacheType] ?? null,
  getValueKey: (model) => (model.startsWith('claude') ? model : undefined),
}));
jest.mock('~/server/services/Config/app', () => ({
  getAppConfig: async () => ({
    balance: { enabled: true },
    transactions: { enabled: true },
    endpoints: {
      custom: [
        {
          name: 'claude',
          tokenConfig: {
            'claude-sonnet-5': { prompt: 2, completion: 9, cacheRead: 0.2, cacheWrite: 3 },
          },
        },
      ],
    },
  }),
}));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
  USAGE_GROUP_BY: ['person', 'voice', 'model', 'provider', 'project', 'conversation', 'job', 'day'],
  installationWork: (_reason, work) => work(),
}));

const router = require('../tenantUsage');

const app = express();
app.use(express.json());
app.use('/api/tenant/usage', router);

const OWNER = { id: 'a'.repeat(24), email: 'owner@example.com' };
const ADMIN = { id: 'b'.repeat(24), email: 'admin@example.com' };
const MEMBER = { id: 'c'.repeat(24), email: 'member@example.com' };
const ACCESS = JSON.stringify({
  owner: OWNER.email,
  roles: [{ id: 'admins', admin: true, members: [ADMIN.email] }],
  member: {},
});

const sums = (overrides = {}) => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: 0,
  subscriptionCostUsd: 0,
  rows: 0,
  subscriptionRows: 0,
  agentCostUsd: 0,
  agentSubscriptionCostUsd: 0,
  ownKeyCostUsd: 0,
  ...overrides,
});

const originalEnv = { ...process.env };

describe('GET /api/tenant/usage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    process.env.TENANT_ACCESS = ACCESS;
    mockUser = MEMBER;
    mockAggregateUsage.mockResolvedValue({ groups: [], totals: sums() });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('whose rows', () => {
    it('gives a member only their own rows whatever they send', async () => {
      const res = await request(app).get('/api/tenant/usage?scope=all&groupBy=voice');
      expect(res.status).toBe(200);
      expect(res.body.scope).toBe('own');
      expect(mockAggregateUsage).toHaveBeenCalledWith(
        expect.objectContaining({ user: MEMBER.id, groupBy: 'voice' }),
      );
    });

    it('never takes a person from the query', async () => {
      await request(app).get(`/api/tenant/usage?scope=all&user=${OWNER.id}&person=${OWNER.id}`);
      expect(mockAggregateUsage.mock.calls[0][0].user).toBe(MEMBER.id);
    });

    it('lets an administrator ask for everyone, and the owner too', async () => {
      for (const person of [ADMIN, OWNER]) {
        mockUser = person;
        const res = await request(app).get('/api/tenant/usage?scope=all');
        expect(res.body.scope).toBe('all');
      }
      for (const [args] of mockAggregateUsage.mock.calls) {
        expect(args).not.toHaveProperty('user');
      }
    });

    it('keeps an administrator on their own rows until they ask for all', async () => {
      mockUser = ADMIN;
      const res = await request(app).get('/api/tenant/usage');
      expect(res.body.scope).toBe('own');
      expect(mockAggregateUsage.mock.calls[0][0].user).toBe(ADMIN.id);
    });

    it('fails closed with no readable access', async () => {
      delete process.env.TENANT_ACCESS;
      mockUser = OWNER;
      const res = await request(app).get('/api/tenant/usage?scope=all');
      expect(res.body.scope).toBe('own');
    });
  });

  describe('the question', () => {
    it('defaults to the last thirty days by day', async () => {
      const res = await request(app).get('/api/tenant/usage');
      const { from, to, groupBy } = mockAggregateUsage.mock.calls[0][0];
      expect(groupBy).toBe('day');
      expect(to.getTime() - from.getTime()).toBe(30 * 24 * 3600_000);
      expect(res.body.currency).toBe('USD');
    });

    it('includes the whole day a date-only `to` names', async () => {
      await request(app).get('/api/tenant/usage?from=2026-10-01&to=2026-10-03');
      const { from, to } = mockAggregateUsage.mock.calls[0][0];
      expect(from.toISOString()).toBe('2026-10-01T00:00:00.000Z');
      expect(to.toISOString()).toBe('2026-10-04T00:00:00.000Z');
    });

    it('keeps a datetime `to` as the exclusive end', async () => {
      await request(app).get('/api/tenant/usage?from=2026-10-01T00:00:00Z&to=2026-10-03T12:00:00Z');
      expect(mockAggregateUsage.mock.calls[0][0].to.toISOString()).toBe('2026-10-03T12:00:00.000Z');
    });

    it('hands the model to provider map to the ledger, first endpoint first, so untagged rows resolve', async () => {
      process.env.TENANT_MODEL_PROVIDERS = JSON.stringify({
        anthropic: { 'claude-sonnet': { providerId: 'direct', providerKind: 'anthropic' } },
        gateway: {
          'claude-sonnet': { providerId: 'plan', providerKind: 'subscription' },
          'claude-haiku': { providerId: 'plan', providerKind: 'subscription' },
        },
      });
      await request(app).get('/api/tenant/usage');
      expect({ ...mockAggregateUsage.mock.calls[0][0].modelProviders }).toEqual({
        'claude-sonnet': { providerId: 'direct', providerKind: 'anthropic' },
        'claude-haiku': { providerId: 'plan', providerKind: 'subscription' },
      });
    });

    it('hands an empty map over when the registry is missing', async () => {
      delete process.env.TENANT_MODEL_PROVIDERS;
      await request(app).get('/api/tenant/usage');
      expect({ ...mockAggregateUsage.mock.calls[0][0].modelProviders }).toEqual({});
    });

    it.each([
      ['an unknown groupBy', 'groupBy=planet'],
      ['an unknown scope', 'scope=everyone'],
      ['a window that ends before it starts', 'from=2026-10-03&to=2026-10-01'],
      ['an empty window', 'from=2026-10-03&to=2026-10-02'],
      ['a date that is not one', 'from=yesterday'],
      ['a repeated parameter', 'groupBy=model&groupBy=day'],
    ])('refuses %s with a 400 and reads nothing', async (_name, query) => {
      const res = await request(app).get(`/api/tenant/usage?${query}`);
      expect(res.status).toBe(400);
      expect(mockAggregateUsage).not.toHaveBeenCalled();
    });

    it('refuses a session without a person', async () => {
      mockUser = { id: 'user-1' };
      expect((await request(app).get('/api/tenant/usage')).status).toBe(401);
      mockUser = undefined;
      expect((await request(app).get('/api/tenant/usage')).status).toBe(401);
    });
  });

  describe('the answer', () => {
    it('gives tokens and dollars per group plus totals, and flags a plan as a subscription', async () => {
      mockAggregateUsage.mockResolvedValue({
        groups: [
          {
            key: 'direct',
            ...sums({
              input: 1100,
              output: 250,
              cacheRead: 1000,
              cacheWrite: 200,
              costUsd: 0.00835,
              rows: 4,
            }),
          },
          {
            key: 'plan',
            ...sums({
              input: 500,
              output: 100,
              costUsd: 0.0007,
              subscriptionCostUsd: 0.0007,
              rows: 2,
              subscriptionRows: 2,
            }),
          },
          {
            key: 'both',
            ...sums({
              input: 5,
              costUsd: 0.002,
              subscriptionCostUsd: 0.0005,
              ownKeyCostUsd: 0.0004,
              rows: 2,
              subscriptionRows: 1,
            }),
          },
        ],
        totals: sums({
          input: 1605,
          output: 350,
          cacheRead: 1000,
          cacheWrite: 200,
          costUsd: 0.01105,
          subscriptionCostUsd: 0.0012,
          ownKeyCostUsd: 0.0004,
          rows: 8,
          subscriptionRows: 3,
        }),
      });
      const res = await request(app).get('/api/tenant/usage?groupBy=provider');
      expect(res.body.groups).toEqual([
        {
          key: 'direct',
          tokens: { input: 1100, output: 250, cacheRead: 1000, cacheWrite: 200 },
          costUsd: 0.00835,
          subscriptionCostUsd: 0,
          ownKeyCostUsd: 0,
          billableCostUsd: 0.00835,
          agentCostUsd: 0,
          agentSubscriptionCostUsd: 0,
          subscription: false,
          rows: 4,
        },
        {
          key: 'plan',
          tokens: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
          costUsd: 0.0007,
          subscriptionCostUsd: 0.0007,
          ownKeyCostUsd: 0,
          billableCostUsd: 0,
          agentCostUsd: 0,
          agentSubscriptionCostUsd: 0,
          subscription: true,
          rows: 2,
        },
        /* What a person's own key paid is in the cost and not in what the installation was billed. */
        expect.objectContaining({ key: 'both', subscription: false, billableCostUsd: 0.0011 }),
      ]);
      expect(res.body.totals).toEqual({
        tokens: { input: 1605, output: 350, cacheRead: 1000, cacheWrite: 200 },
        costUsd: 0.01105,
        subscriptionCostUsd: 0.0012,
        ownKeyCostUsd: 0.0004,
        billableCostUsd: 0.00945,
        agentCostUsd: 0,
        agentSubscriptionCostUsd: 0,
        subscription: false,
        rows: 8,
      });
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('does not claim a subscription for an empty ledger', async () => {
      const res = await request(app).get('/api/tenant/usage');
      expect(res.body.totals.subscription).toBe(false);
      expect(res.body.groups).toEqual([]);
    });

    it('says the ledger could not be read instead of an empty answer', async () => {
      mockAggregateUsage.mockRejectedValue(new Error('down'));
      const res = await request(app).get('/api/tenant/usage');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('unavailable');
    });
  });
  describe('GET /api/tenant/usage/conversation/:conversationId', () => {
    const C1 = '11111111-1111-4111-8111-111111111111';
    /** c1: the head's turns 0.0067 (0.0007 of it on a plan), two agents 0.006 (0.004 of it on a plan). */
    const c1 = sums({
      input: 1600,
      output: 400,
      costUsd: 0.0127,
      subscriptionCostUsd: 0.0047,
      rows: 8,
      subscriptionRows: 4,
      agentCostUsd: 0.006,
      agentSubscriptionCostUsd: 0.004,
    });

    beforeEach(() => {
      mockAggregateUsage.mockResolvedValue({ groups: [{ key: C1, ...c1 }], totals: c1 });
    });

    it('is the one-conversation answer of the same aggregation as the conversation grouping, in the same shape', async () => {
      const grouped = await request(app).get('/api/tenant/usage?groupBy=conversation');
      const one = await request(app).get(`/api/tenant/usage/conversation/${C1}`);
      expect(one.status).toBe(200);
      const { conversationId, currency, ...figure } = one.body;
      expect(conversationId).toBe(C1);
      expect(currency).toBe('USD');
      const { key, ...row } = grouped.body.groups.find((g) => g.key === C1);
      expect(key).toBe(C1);
      expect(figure).toEqual(row);
    });

    it("adds up: the head's turns plus the agents are the total, each as spent or as a plan", async () => {
      const res = await request(app).get(`/api/tenant/usage/conversation/${C1}`);
      expect(res.body.costUsd).toBe(0.0127);
      expect(res.body.agentCostUsd).toBe(0.006);
      const headCost = res.body.costUsd - res.body.agentCostUsd;
      expect(headCost).toBeCloseTo(0.0067, 9);
      expect(res.body.agentSubscriptionCostUsd).toBe(0.004);
      expect(res.body.subscriptionCostUsd - res.body.agentSubscriptionCostUsd).toBeCloseTo(
        0.0007,
        9,
      );
      expect(res.body.billableCostUsd).toBe(0.008);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('asks for this conversation, this person and all of time, whatever the query says', async () => {
      await request(app).get(`/api/tenant/usage/conversation/${C1}?scope=all&from=2026-10-01`);
      expect(mockAggregateUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          groupBy: 'conversation',
          conversationId: C1,
          user: MEMBER.id,
          from: new Date(0),
        }),
      );
    });

    it('answers zero, not an error, for a conversation with no spend', async () => {
      mockAggregateUsage.mockResolvedValue({ groups: [], totals: sums() });
      const res = await request(app).get(`/api/tenant/usage/conversation/${C1}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ costUsd: 0, agentCostUsd: 0, rows: 0, subscription: false });
    });

    it('refuses a malformed conversation id and says when the ledger could not be read', async () => {
      expect((await request(app).get('/api/tenant/usage/conversation/not-a-uuid')).status).toBe(
        400,
      );
      mockAggregateUsage.mockRejectedValue(new Error('down'));
      const res = await request(app).get(`/api/tenant/usage/conversation/${C1}`);
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('unavailable');
    });

    it('refuses a session without a person', async () => {
      mockUser = { id: 'not-an-object-id' };
      expect((await request(app).get(`/api/tenant/usage/conversation/${C1}`)).status).toBe(401);
    });
  });

  describe('GET /api/tenant/usage/windows', () => {
    const reading = (providerId, userId, id = '5h') => ({
      providerId,
      kind: 'subscription',
      who: `${userId}@example.com`,
      userId,
      limits: [{ id, usedFraction: 0.5, resetsAt: '2026-10-22T18:00:00.000Z' }],
    });
    let dir;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-windows-'));
      process.env.TENANT_PUSH_DIR = dir;
      process.env.TENANT_ACCESS = ACCESS;
      fs.writeFileSync(
        path.join(dir, 'usage-windows.json'),
        JSON.stringify({
          at: '2026-10-22T10:00:00.000Z',
          alerts: [0.7, 0.9],
          readings: [
            reading('claude', null),
            reading('chatgpt', MEMBER.id),
            reading('chatgpt', ADMIN.id),
          ],
        }),
      );
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('gives a member only their own plan, never the shared credential or another person', async () => {
      const res = await request(app).get('/api/tenant/usage/windows?scope=all');
      expect(res.status).toBe(200);
      expect(res.body.scope).toBe('own');
      expect(res.body.readings.map((r) => r.userId)).toEqual([MEMBER.id]);
      expect(res.body.alerts).toEqual([0.7, 0.9]);
    });

    it('gives an administrator everyone when they ask for it', async () => {
      mockUser = ADMIN;
      const all = await request(app).get('/api/tenant/usage/windows?scope=all');
      expect(all.body.scope).toBe('all');
      expect(all.body.readings).toHaveLength(3);
      const own = await request(app).get('/api/tenant/usage/windows');
      expect(own.body.readings.map((r) => r.userId)).toEqual([ADMIN.id]);
    });

    it('answers an empty list with the default thresholds when the guard has not run', async () => {
      fs.rmSync(path.join(dir, 'usage-windows.json'));
      const res = await request(app).get('/api/tenant/usage/windows');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ at: null, alerts: [0.8, 0.95], readings: [] });
    });

    it('refuses a bad scope and a session without a person', async () => {
      expect((await request(app).get('/api/tenant/usage/windows?scope=x')).status).toBe(400);
      mockUser = null;
      expect((await request(app).get('/api/tenant/usage/windows')).status).toBe(401);
    });
  });
});

describe('POST /api/tenant/usage/jobs', () => {
  const row = (over = {}) => ({
    job: 'skills',
    userId: MEMBER.id,
    providerId: 'claude',
    providerKind: 'subscription',
    model: 'claude-sonnet-5',
    accountId: 'claude-one.json',
    usage: { input: 10, output: 4, cacheRead: 2, cacheWrite: 1 },
    ...over,
  });
  const post = (body, key = 'skills-key') =>
    request(app).post('/api/tenant/usage/jobs').set('authorization', `Bearer ${key}`).send(body);

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      SKILLS_API_KEY: 'skills-key',
      MEMORY_GATE_KEY: 'gate-key',
      WEBSEARCH_API_KEY: 'search-key',
    };
  });
  afterAll(() => {
    process.env = originalEnv;
  });

  it('writes the person, the job, the model and the account that paid', async () => {
    expect((await post(row())).status).toBe(200);
    expect(mockSpend).toHaveBeenCalledWith(
      expect.objectContaining({
        user: MEMBER.id,
        context: 'skills',
        model: 'claude-sonnet-5',
        providerId: 'claude',
        providerKind: 'subscription',
        accountId: 'claude-one.json',
        balance: expect.objectContaining({ enabled: true }),
      }),
      { promptTokens: { input: 10, write: 1, read: 2 }, completionTokens: 4 },
    );
  });

  it('bills the price override of the provider as a turn on it does, and none where the file names none', async () => {
    await post(row());
    expect(mockSpend.mock.calls[0][0].endpointTokenConfig).toEqual({
      'claude-sonnet-5': expect.objectContaining({ prompt: 2, completion: 9, read: 0.2, write: 3 }),
    });
    await post(row({ providerId: 'anthropic' }));
    expect(mockSpend.mock.calls[1][0].endpointTokenConfig).toBeUndefined();
  });

  it('answers what the row cost at the ledger prices, for a job with a limit of money', async () => {
    const million = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 };
    /** The provider's price override (2, 9, read 0.2, write 3), else the table's (3, 15, caches as input). */
    expect((await post(row({ usage: million }))).body.costUsd).toBeCloseTo(14.2);
    expect((await post(row({ providerId: 'anthropic', usage: million }))).body.costUsd).toBe(24);
  });

  it('says no cost for a model nothing prices, rather than the default guess', async () => {
    const res = await post(row({ providerId: 'anthropic', model: 'house-model' }));
    expect(res.body).toEqual({ costUsd: null });
  });

  it('writes a row of no person with no balance to take from', async () => {
    const res = await post(row({ job: 'memory', userId: undefined }), 'gate-key');
    expect(res.status).toBe(200);
    expect(mockSpend.mock.calls[0][0]).toMatchObject({ user: undefined, context: 'memory' });
    expect(mockSpend.mock.calls[0][0].balance).toBeUndefined();
  });

  it('takes a key for its own job alone, and nothing else', async () => {
    expect((await post(row(), 'search-key')).status).toBe(401);
    expect((await post(row({ job: 'memory' }))).status).toBe(401);
    expect((await post(row({ job: 'message' }))).status).toBe(401);
    expect((await post(row(), 'wrong')).status).toBe(401);
    delete process.env.SKILLS_API_KEY;
    expect((await post(row())).status).toBe(401);
    expect(mockSpend).not.toHaveBeenCalled();
  });

  it('refuses a body that is not a row', async () => {
    for (const over of [
      { userId: 'me' },
      { model: '' },
      { usage: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { usage: undefined },
    ]) {
      expect((await post(row(over))).status).toBe(400);
    }
    expect(mockSpend).not.toHaveBeenCalled();
  });
});
