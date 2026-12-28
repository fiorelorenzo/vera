import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ITransaction } from '~/schema/transaction';
import { createTxMethods } from './tx';
import { matchModelName, findMatchingPattern } from './test-helpers';
import { createTransactionMethods } from './transaction';
import { createSpendTokensMethods } from './spendTokens';
import type { UsageModelProviders } from './ledger';
import { createLedgerMethods } from './ledger';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

/** Credits per token, so a token of m1 prompt costs 3 credits, that is 0.000003 USD. */
const RATES = {
  m1: { prompt: 3, completion: 15, write: 4, read: 0.5 },
  m2: { prompt: 1, completion: 2 },
};

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let Transaction: mongoose.Model<ITransaction>;
let spendTokens: ReturnType<typeof createSpendTokensMethods>['spendTokens'];
let spendStructuredTokens: ReturnType<typeof createSpendTokensMethods>['spendStructuredTokens'];
let ledger: ReturnType<typeof createLedgerMethods>;

const alice = new mongoose.Types.ObjectId();
const bob = new mongoose.Types.ObjectId();

const direct = { providerId: 'direct', providerKind: 'anthropic' };
const plan = { providerId: 'plan', providerKind: 'subscription' };

const WIDE = { from: new Date('2000-01-01'), to: new Date('2100-01-01') };

describe('the spend ledger', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    Object.assign(mongoose.models, createModels(mongoose));
    Transaction = mongoose.models.Transaction;
    await Transaction.init();

    const tx = createTxMethods(mongoose, { matchModelName, findMatchingPattern });
    const transactionMethods = createTransactionMethods(mongoose, {
      getMultiplier: tx.getMultiplier,
      getCacheMultiplier: tx.getCacheMultiplier,
    });
    ({ spendTokens, spendStructuredTokens } = createSpendTokensMethods(mongoose, {
      createTransaction: transactionMethods.createTransaction,
      createStructuredTransaction: transactionMethods.createStructuredTransaction,
    }));
    ledger = createLedgerMethods(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  beforeEach(async () => {
    await Transaction.deleteMany({});
  });

  describe('tagging', () => {
    it('keeps the voice, project, provider and run on a chat turn and a subagent turn, balance off', async () => {
      const base = {
        user: alice,
        conversationId: 'c1',
        model: 'm1',
        endpointTokenConfig: RATES,
        balance: { enabled: false },
        transactions: { enabled: true },
        agentId: 'agent_voice',
        projectId: 'project-1',
        ...direct,
      };
      await spendTokens({ ...base, context: 'message' }, { promptTokens: 10, completionTokens: 5 });
      await spendStructuredTokens(
        { ...base, context: 'subagent' },
        { promptTokens: { input: 10, write: 0, read: 100 }, completionTokens: 5 },
      );

      const rows = await Transaction.find({}).lean();
      expect(rows).toHaveLength(4);
      for (const row of rows) {
        expect(row).toMatchObject({
          agentId: 'agent_voice',
          projectId: 'project-1',
          providerId: 'direct',
          providerKind: 'anthropic',
          runId: null,
        });
      }
      expect(rows.map((row) => row.context).sort()).toEqual([
        'message',
        'message',
        'subagent',
        'subagent',
      ]);
    });

    it('writes null for what a row does not know', async () => {
      await spendTokens(
        { user: alice, conversationId: 'c1', model: 'm1', endpointTokenConfig: RATES },
        { promptTokens: 10 },
      );
      expect(await Transaction.findOne({}).lean()).toMatchObject({
        agentId: null,
        projectId: null,
        providerId: null,
        providerKind: null,
        runId: null,
      });
    });
  });

  describe('grouping', () => {
    beforeEach(async () => {
      const a = {
        user: alice,
        conversationId: 'c1',
        model: 'm1',
        endpointTokenConfig: RATES,
        agentId: 'a1',
        projectId: 'p1',
        ...direct,
      };
      // 1000 * 3 + 200 * 15 = 6000 credits = 0.006 USD
      await spendTokens(
        { ...a, context: 'message' },
        { promptTokens: 1000, completionTokens: 200 },
      );
      // (100 * 3 + 200 * 4 + 1000 * 0.5) + 50 * 15 = 1600 + 750 = 2350 credits = 0.00235 USD
      await spendStructuredTokens(
        { ...a, conversationId: 'c2', context: 'message' },
        { promptTokens: { input: 100, write: 200, read: 1000 }, completionTokens: 50 },
      );
      // bob on a plan: 500 * 1 + 100 * 2 = 700 credits = 0.0007 USD
      await spendTokens(
        {
          user: bob,
          conversationId: 'c3',
          model: 'm2',
          endpointTokenConfig: RATES,
          agentId: 'a2',
          context: 'message',
          ...plan,
        },
        { promptTokens: 500, completionTokens: 100 },
      );
    });

    it('folds rows by the kind of work, and counts a row of no person under no person', async () => {
      await spendTokens(
        {
          model: 'm2',
          endpointTokenConfig: RATES,
          context: 'memory',
          ...plan,
          accountId: 'a.json',
        },
        { promptTokens: 10, completionTokens: 1 },
      );
      await spendTokens(
        { user: bob, model: 'm2', endpointTokenConfig: RATES, context: 'skills', ...plan },
        { promptTokens: 20, completionTokens: 2 },
      );
      const jobs = await ledger.aggregateUsage({ ...WIDE, groupBy: 'job' });
      expect(jobs.groups.map((g) => [g.key, g.input]).sort()).toEqual([
        ['chat', 1600],
        ['memory', 10],
        ['skills', 20],
      ]);
      const people = await ledger.aggregateUsage({ ...WIDE, groupBy: 'person' });
      expect(people.groups.find((g) => g.key === null)?.input).toBe(10);
      expect((await Transaction.findOne({ context: 'memory' }).lean())?.accountId).toBe('a.json');
      await Transaction.deleteMany({ context: { $in: ['memory', 'skills'] } });
    });

    it('names a trial as one, under no chat and no agent, and counts its cost', async () => {
      await spendTokens(
        {
          user: alice,
          conversationId: 'trial-chat',
          model: 'm1',
          endpointTokenConfig: RATES,
          agentId: 'agent_own_1',
          context: 'trial',
          ...direct,
        },
        { promptTokens: 7, completionTokens: 1 },
      );
      const keys = async (groupBy: 'job' | 'voice' | 'conversation') =>
        (await ledger.aggregateUsage({ ...WIDE, groupBy })).groups.map((g) => g.key);

      expect(await keys('job')).toContain('trial');
      expect(await keys('voice')).toContain('agent-trial');
      expect(await keys('voice')).not.toContain('agent_own_1');
      expect(await keys('conversation')).toContain('agent-trial');
      expect(await keys('conversation')).not.toContain('trial-chat');
      const { totals } = await ledger.aggregateUsage({ ...WIDE, groupBy: 'person' });
      expect(totals.input).toBe(1607);
    });

    it('sums tokens and dollars per voice and the totals are the sum of the groups', async () => {
      const report = await ledger.aggregateUsage({ ...WIDE, groupBy: 'voice' });
      expect(report.groups).toEqual([
        {
          key: 'a1',
          input: 1100,
          output: 250,
          cacheRead: 1000,
          cacheWrite: 200,
          costUsd: 0.00835,
          subscriptionCostUsd: 0,
          rows: 4,
          subscriptionRows: 0,
          agentCostUsd: 0,
          agentSubscriptionCostUsd: 0,
          ownKeyCostUsd: 0,
        },
        {
          key: 'a2',
          input: 500,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd: 0.0007,
          subscriptionCostUsd: 0.0007,
          rows: 2,
          subscriptionRows: 2,
          agentCostUsd: 0,
          agentSubscriptionCostUsd: 0,
          ownKeyCostUsd: 0,
        },
      ]);
      expect(report.totals).toEqual({
        input: 1600,
        output: 350,
        cacheRead: 1000,
        cacheWrite: 200,
        costUsd: 0.00905,
        subscriptionCostUsd: 0.0007,
        rows: 6,
        subscriptionRows: 2,
        agentCostUsd: 0,
        agentSubscriptionCostUsd: 0,
        ownKeyCostUsd: 0,
      });
    });

    it('folds the same rows by model, provider, project, conversation and person', async () => {
      const keys = async (groupBy: Parameters<typeof ledger.aggregateUsage>[0]['groupBy']) =>
        (await ledger.aggregateUsage({ ...WIDE, groupBy })).groups.map((g) => [g.key, g.costUsd]);
      expect(await keys('model')).toEqual([
        ['m1', 0.00835],
        ['m2', 0.0007],
      ]);
      expect(await keys('provider')).toEqual([
        ['direct', 0.00835],
        ['plan', 0.0007],
      ]);
      // bob's turn carries no project: its own group, key null
      expect(await keys('project')).toEqual([
        ['p1', 0.00835],
        [null, 0.0007],
      ]);
      expect(await keys('conversation')).toEqual([
        ['c1', 0.006],
        ['c2', 0.00235],
        ['c3', 0.0007],
      ]);
      expect(await keys('person')).toEqual([
        [String(alice), 0.00835],
        [String(bob), 0.0007],
      ]);
    });

    it('answers only one person when asked for one', async () => {
      const report = await ledger.aggregateUsage({
        ...WIDE,
        groupBy: 'model',
        user: String(bob),
      });
      expect(report.groups.map((g) => g.key)).toEqual(['m2']);
      expect(report.totals.costUsd).toBe(0.0007);
    });

    it('never counts a credit row or a row outside the window', async () => {
      await Transaction.create({
        user: alice,
        tokenType: 'credits',
        context: 'autoRefill',
        rawAmount: 5_000_000,
        tokenValue: 5_000_000,
      });
      const before = await ledger.aggregateUsage({ ...WIDE, groupBy: 'model' });
      expect(before.totals.rows).toBe(6);

      const old = new Date('2026-01-10T12:00:00Z');
      await Transaction.create({
        user: alice,
        model: 'm1',
        tokenType: 'prompt',
        rawAmount: -1000,
        tokenValue: -3000,
        createdAt: old,
      });
      const inWindow = await ledger.aggregateUsage({
        from: new Date('2026-01-10T00:00:00Z'),
        to: new Date('2026-01-11T00:00:00Z'),
        groupBy: 'day',
      });
      expect(inWindow.groups).toEqual([
        expect.objectContaining({ key: '2026-01-10', input: 1000, costUsd: 0.003, rows: 1 }),
      ]);
      // `to` is exclusive: the same row at the boundary is out
      const atBoundary = await ledger.aggregateUsage({
        from: new Date('2026-01-09T00:00:00Z'),
        to: old,
        groupBy: 'day',
      });
      expect(atBoundary.totals.rows).toBe(0);
    });

    it('runs days oldest first', async () => {
      for (const day of ['2026-03-02', '2026-03-01', '2026-03-03']) {
        await Transaction.create({
          user: alice,
          tokenType: 'completion',
          rawAmount: -10,
          tokenValue: -150,
          createdAt: new Date(`${day}T23:59:59Z`),
        });
      }
      const report = await ledger.aggregateUsage({
        from: new Date('2026-03-01T00:00:00Z'),
        to: new Date('2026-03-04T00:00:00Z'),
        groupBy: 'day',
      });
      expect(report.groups.map((g) => g.key)).toEqual(['2026-03-01', '2026-03-02', '2026-03-03']);
    });
  });

  it('keeps what a person’s own key paid apart from what the installation was billed', async () => {
    const at = new Date('2026-08-05T10:00:00Z');
    const row = (tokenValue: number, extra: Record<string, unknown> = {}) => ({
      user: alice,
      tokenType: 'completion',
      rawAmount: -10,
      tokenValue,
      createdAt: at,
      agentId: 'a1',
      ...extra,
    });
    await Transaction.collection.insertMany([row(-1000), row(-4000, { ownKey: true })]);
    for (const groupBy of ['person', 'voice'] as const) {
      const { totals } = await ledger.aggregateUsage({
        from: new Date('2026-08-01T00:00:00Z'),
        to: new Date('2026-09-01T00:00:00Z'),
        groupBy,
      });
      expect([totals.costUsd, totals.ownKeyCostUsd]).toEqual([0.005, 0.004]);
    }
  });

  describe('rows written before the tags existed', () => {
    const providers: UsageModelProviders = {
      claude: { providerId: 'plan', providerKind: 'subscription' },
    };
    const row = (extra: Record<string, unknown>) => ({
      user: alice,
      tokenType: 'prompt',
      rawAmount: -1000,
      createdAt: new Date('2026-05-05T10:00:00Z'),
      ...extra,
    });
    const keys = async (
      groupBy: Parameters<typeof ledger.aggregateUsage>[0]['groupBy'],
      modelProviders?: UsageModelProviders,
    ) =>
      (await ledger.aggregateUsage({ ...WIDE, groupBy, modelProviders })).groups.map((g) => [
        g.key,
        g.costUsd,
        g.subscriptionRows,
      ]);

    beforeEach(async () => {
      await mongoose.models.Conversation.deleteMany({});
      await mongoose.models.Conversation.create([
        { conversationId: 'old1', user: alice, endpoint: 'agents', agent_id: 'voice-old' },
        { conversationId: 'old2', user: bob, endpoint: 'agents', agent_id: 'bob-voice' },
      ]);
      // Written the way the old code wrote them: the five tags are not on the document at all.
      await Transaction.collection.insertMany([
        row({ model: 'claude', tokenValue: -3000, conversationId: 'old1' }),
        row({
          model: 'claude',
          tokenValue: -3000,
          conversationId: 'old1',
          tokenType: 'completion',
        }),
        // someone else's conversation id never lends its voice
        row({ model: 'claude', tokenValue: -2000, conversationId: 'old2' }),
        // a model no provider lists, in a conversation that is gone
        row({ model: 'mystery', tokenValue: -1000, conversationId: 'ghost' }),
        // a tagged row
        row({
          model: 'claude',
          tokenValue: -6000,
          conversationId: 'old1',
          agentId: 'a1',
          ...direct,
        }),
      ]);
    });

    afterAll(async () => {
      await mongoose.models.Conversation.deleteMany({});
    });

    it('counts an untagged row of a subscription model as the plan and groups it under its provider', async () => {
      expect(await keys('provider', providers)).toEqual([
        ['plan', 0.008, 3],
        ['direct', 0.006, 0],
        [null, 0.001, 0],
      ]);
      const report = await ledger.aggregateUsage({
        ...WIDE,
        groupBy: 'model',
        modelProviders: providers,
      });
      expect(report.totals).toMatchObject({
        costUsd: 0.015,
        subscriptionCostUsd: 0.008,
        rows: 5,
        subscriptionRows: 3,
      });
    });

    it('leaves a tagged row as it was tagged, whatever the map says for its model', async () => {
      const report = await ledger.aggregateUsage({
        ...WIDE,
        groupBy: 'provider',
        modelProviders: providers,
      });
      expect(report.groups.find((g) => g.key === 'direct')).toMatchObject({
        costUsd: 0.006,
        subscriptionCostUsd: 0,
        subscriptionRows: 0,
      });
    });

    it('keeps an untagged row billed and unknown when no map is given or its model is unlisted', async () => {
      expect(await keys('provider')).toEqual([
        [null, 0.009, 0],
        ['direct', 0.006, 0],
      ]);
      expect(await keys('provider', { other: providers.claude })).toEqual([
        [null, 0.009, 0],
        ['direct', 0.006, 0],
      ]);
    });

    it('gives an untagged row of an unlisted model to the legacy provider, never a tagged one', async () => {
      const legacy = { providerId: 'plan', providerKind: 'subscription' };
      const report = await ledger.aggregateUsage({
        ...WIDE,
        groupBy: 'provider',
        modelProviders: { other: { providerId: 'x', providerKind: 'openai' } },
        legacyProvider: legacy,
      });
      expect(report.groups.map((g) => [g.key, g.costUsd, g.subscriptionRows])).toEqual([
        ['plan', 0.009, 4],
        ['direct', 0.006, 0],
      ]);
    });

    it('counts a coding-agent row as a subscription unless its model maps to an api-key provider', async () => {
      await Transaction.deleteMany({});
      const agent = { providerKind: 'coding-agent', providerId: 'run', tokenType: 'prompt' };
      await Transaction.collection.insertMany([
        row({ ...agent, model: 'cli-model', tokenValue: -1000 }),
        row({ ...agent, model: 'claude-key', tokenValue: -2000 }),
      ]);
      const report = await ledger.aggregateUsage({
        ...WIDE,
        groupBy: 'model',
        modelProviders: { 'claude-key': { providerId: 'a', providerKind: 'anthropic' } },
      });
      expect(report.groups.map((g) => [g.key, g.subscriptionRows])).toEqual([
        ['claude-key', 0],
        ['cli-model', 1],
      ]);
    });

    it('reads a row whose tags were written as null like one without them', async () => {
      await Transaction.deleteMany({});
      await Transaction.create({
        user: alice,
        model: 'claude',
        tokenType: 'prompt',
        rawAmount: -10,
        tokenValue: -30,
      });
      expect(await keys('provider', providers)).toEqual([['plan', 0.00003, 1]]);
    });

    it('gives a row without a voice the voice of its own conversation, once per conversation', async () => {
      expect(await keys('voice', providers)).toEqual([
        ['a1', 0.006, 0],
        ['voice-old', 0.006, 2],
        // old2 belongs to bob and the row to alice, ghost is gone: no voice, not a guess
        [null, 0.003, 1],
      ]);
    });
  });

  describe('a coding-agent run', () => {
    const rows = (runId: string) => [
      {
        user: alice,
        context: 'coding-agent',
        tokenType: 'prompt' as const,
        rawAmount: -400,
        tokenValue: -1200,
        model: 'm1',
        runId,
        providerKind: 'coding-agent',
        providerId: 'omp',
      },
      {
        user: alice,
        context: 'coding-agent',
        tokenType: 'completion' as const,
        rawAmount: -100,
        tokenValue: -1500,
        model: 'm1',
        runId,
        providerKind: 'coding-agent',
        providerId: 'omp',
      },
    ];

    it('enters the ledger once however often it is written', async () => {
      expect(await ledger.insertRunTransactions(rows('run-1') as never)).toBe(2);
      expect(await ledger.insertRunTransactions(rows('run-1') as never)).toBe(0);
      expect(await Transaction.countDocuments({ runId: 'run-1' })).toBe(2);
      expect(await ledger.insertRunTransactions(rows('run-2') as never)).toBe(2);
      expect(await Transaction.countDocuments({})).toBe(4);
    });

    it('reads back in the totals with the run rows', async () => {
      await ledger.insertRunTransactions(rows('run-1') as never);
      const report = await ledger.aggregateUsage({ ...WIDE, groupBy: 'provider' });
      expect(report.groups).toEqual([
        expect.objectContaining({ key: 'omp', input: 400, output: 100, costUsd: 0.0027 }),
      ]);
    });
  });

  describe('a conversation with agents started from it', () => {
    const agentRows = (runId: string, conversationId: string, kind: string, tokenValue: number) =>
      (['prompt', 'completion'] as const).map((tokenType) => ({
        user: alice,
        context: 'coding-agent',
        tokenType,
        rawAmount: -100,
        tokenValue: -tokenValue / 2,
        model: 'm1',
        runId,
        conversationId,
        providerKind: kind,
        providerId: kind === 'coding-agent' ? 'omp' : 'direct',
      }));

    beforeEach(async () => {
      // The head's own turns of c1: 1000 * 3 + 200 * 15 = 6000 credits = 0.006 USD on an API key.
      await spendTokens(
        {
          user: alice,
          conversationId: 'c1',
          model: 'm1',
          endpointTokenConfig: RATES,
          context: 'message',
          ...direct,
        },
        { promptTokens: 1000, completionTokens: 200 },
      );
      // And 500 * 1 + 100 * 2 = 0.0007 USD on a plan.
      await spendTokens(
        {
          user: alice,
          conversationId: 'c1',
          model: 'm2',
          endpointTokenConfig: RATES,
          context: 'message',
          ...plan,
        },
        { promptTokens: 500, completionTokens: 100 },
      );
      // Two agents started from c1: one on its CLI's own sign-in (a plan), one on an API key.
      await ledger.insertRunTransactions(
        agentRows('run-plan', 'c1', 'coding-agent', 4000) as never,
      );
      await ledger.insertRunTransactions(agentRows('run-key', 'c1', 'anthropic', 2000) as never);
      // Another conversation and another person never leak in.
      await ledger.insertRunTransactions(
        agentRows('run-other', 'c2', 'coding-agent', 9000) as never,
      );
      await spendTokens(
        {
          user: bob,
          conversationId: 'c1',
          model: 'm1',
          endpointTokenConfig: RATES,
          context: 'message',
          ...direct,
        },
        { promptTokens: 1000, completionTokens: 200 },
      );
    });

    it("splits a conversation into the head's turns and the agents, each as spent or as a plan", async () => {
      const report = await ledger.aggregateUsage({
        ...WIDE,
        groupBy: 'conversation',
        conversationId: 'c1',
        user: String(alice),
      });
      expect(report.groups).toHaveLength(1);
      const [c1] = report.groups;
      expect(c1.key).toBe('c1');
      // head 0.006 + 0.0007, agents 0.004 + 0.002
      expect(c1.costUsd).toBe(0.0127);
      expect(c1.agentCostUsd).toBe(0.006);
      expect(c1.agentSubscriptionCostUsd).toBe(0.004);
      expect(c1.subscriptionCostUsd).toBe(0.0047);
      expect(c1.costUsd - c1.agentCostUsd).toBeCloseTo(0.0067, 9);
      expect(report.totals).toEqual(expect.objectContaining({ costUsd: c1.costUsd }));
    });

    it('gives the conversation the same figure as the conversation grouping of the whole period', async () => {
      const grouped = await ledger.aggregateUsage({
        ...WIDE,
        groupBy: 'conversation',
        user: String(alice),
      });
      const one = await ledger.aggregateUsage({
        ...WIDE,
        groupBy: 'conversation',
        conversationId: 'c1',
        user: String(alice),
      });
      expect(grouped.groups.find((g) => g.key === 'c1')).toEqual(one.groups[0]);
    });
  });
});
