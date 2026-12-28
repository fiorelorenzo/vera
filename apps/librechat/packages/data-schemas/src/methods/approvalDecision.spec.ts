import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type * as t from '~/types';
import { createApprovalDecisionModel } from '~/models/approvalDecision';
import { tenantStorage } from '~/config/tenantContext';
import { approvalLedgerState, createApprovalDecisionMethods } from './approvalDecision';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;
let ApprovalDecision: mongoose.Model<t.IApprovalDecision>;
let methods: ReturnType<typeof createApprovalDecisionMethods>;
const user = new Types.ObjectId();

const input = (
  over: Partial<t.RecordApprovalDecisionInput> = {},
): t.RecordApprovalDecisionInput => ({
  user,
  conversationId: 'c1',
  actionId: 'a1',
  toolCallId: 'call_1',
  name: 'send_gmail_message_mcp_gws-personal',
  tool: 'send_gmail_message',
  server: 'gws-personal',
  decision: 'approve',
  ...over,
});

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  ApprovalDecision = createApprovalDecisionModel(mongoose);
  methods = createApprovalDecisionMethods(mongoose);
  await mongoose.connect(mongoServer.getUri());
  await ApprovalDecision.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await ApprovalDecision.deleteMany({});
});

describe('approval decisions', () => {
  it('lists an answered question of Vera Code with what was asked, as answered', async () => {
    const question = { title: 'Save the model', card: 'DEMO-1', answer: 'Merge' };
    await methods.recordApprovalDecisions([
      input({ decision: 'respond', server: undefined, tool: 'vera_code', question }),
    ]);

    const page = await methods.listApprovalLedger({ user });

    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({ state: 'answered', question });
  });

  it('stores the decision as its code, with the decider and the time', async () => {
    const before = Date.now();
    await methods.recordApprovalDecisions([input({ decision: 'reject', reason: 'wrong client' })]);

    const [row] = await ApprovalDecision.find({}).lean();
    expect(row).toMatchObject({ decision: 'reject', reason: 'wrong client', conversationId: 'c1' });
    expect(String(row.user)).toBe(String(user));
    expect(row.decidedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.outcome).toBeUndefined();
  });

  it('keeps no argument values and no expiry', async () => {
    await methods.recordApprovalDecisions([input()]);

    const [row] = await ApprovalDecision.find({}).lean();
    expect(Object.keys(row).sort()).toEqual(
      [
        '__v',
        '_id',
        'actionId',
        'conversationId',
        'decidedAt',
        'decision',
        'name',
        'server',
        'tool',
        'toolCallId',
        'user',
      ].sort(),
    );
    const indexes = await ApprovalDecision.collection.indexes();
    expect(indexes.some((index) => index.expireAfterSeconds != null)).toBe(false);
  });

  it('records one row per action and call, however often the resume retries', async () => {
    expect(await methods.recordApprovalDecisions([input()])).toBe(1);
    expect(await methods.recordApprovalDecisions([input({ decision: 'reject' })])).toBe(0);

    const rows = await ApprovalDecision.find({}).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0].decision).toBe('approve');
  });

  it('refuses a code that is not one of the four', async () => {
    const recorded = await methods.recordApprovalDecisions([
      input({ decision: 'yes' as t.ApprovalDecisionCode }),
    ]);

    expect(recorded).toBe(0);
  });

  it('settles the newest decision of a call with the receipts words', async () => {
    await methods.recordApprovalDecisions([
      input({ actionId: 'a1', decidedAt: new Date(1_000) }),
      input({ actionId: 'a2', decidedAt: new Date(2_000) }),
    ]);

    const matched = await methods.settleApprovalOutcome({
      user,
      conversationId: 'c1',
      toolCallId: 'call_1',
      outcome: 'unknown',
    });

    const rows = await ApprovalDecision.find({}).sort({ decidedAt: 1 }).lean();
    expect(matched).toBe(true);
    expect(rows[0].outcome).toBeUndefined();
    expect(rows[1].outcome).toBe('unknown');
    expect(rows[1].outcomeAt).toBeInstanceOf(Date);
  });

  it('notes a call the receipts did not run, and reports a call that has no decision', async () => {
    await methods.recordApprovalDecisions([input()]);

    expect(
      await methods.settleApprovalOutcome({
        user,
        conversationId: 'c1',
        toolCallId: 'call_1',
        withheld: 'replay',
      }),
    ).toBe(true);
    expect(
      await methods.settleApprovalOutcome({
        user,
        conversationId: 'c1',
        toolCallId: 'never_decided',
        outcome: 'done',
      }),
    ).toBe(false);

    const [row] = await ApprovalDecision.find({}).lean();
    expect(row.withheld).toBe('replay');
    expect(row.outcome).toBeUndefined();
  });

  it('settles a call once: a later replay or refusal does not rewrite what ran', async () => {
    await methods.recordApprovalDecisions([input()]);
    await methods.settleApprovalOutcome({
      user,
      conversationId: 'c1',
      toolCallId: 'call_1',
      outcome: 'done',
    });
    const [settled] = await ApprovalDecision.find({}).lean();

    await methods.settleApprovalOutcome({
      user,
      conversationId: 'c1',
      toolCallId: 'call_1',
      withheld: 'replay',
    });

    const [row] = await ApprovalDecision.find({}).lean();
    expect(row.outcome).toBe('done');
    expect(row.withheld).toBeUndefined();
    expect(row.outcomeAt).toEqual(settled.outcomeAt);
  });

  it('settles the newest decision of a call, not an older one that has no outcome', async () => {
    await methods.recordApprovalDecisions([
      input({ actionId: 'a1', decidedAt: new Date(1_000) }),
      input({ actionId: 'a2', decidedAt: new Date(2_000) }),
    ]);
    await methods.settleApprovalOutcome({
      user,
      conversationId: 'c1',
      toolCallId: 'call_1',
      outcome: 'done',
    });

    await methods.settleApprovalOutcome({
      user,
      conversationId: 'c1',
      toolCallId: 'call_1',
      outcome: 'failed',
    });

    const rows = await ApprovalDecision.find({}).sort({ decidedAt: 1 }).lean();
    expect(rows[0].outcome).toBeUndefined();
    expect(rows[1].outcome).toBe('done');
  });

  it('does not settle another person’s call', async () => {
    await methods.recordApprovalDecisions([input()]);

    const matched = await methods.settleApprovalOutcome({
      user: new Types.ObjectId(),
      conversationId: 'c1',
      toolCallId: 'call_1',
      outcome: 'done',
    });

    expect(matched).toBe(false);
  });
});

describe('the ledger listing', () => {
  const other = new Types.ObjectId();
  const at = (minute: number) => new Date(Date.UTC(2026, 9, 6, 10, minute));
  /** Ten minutes after the seeded decisions: the seeded rows are fresh, whatever today is. */
  const NOW = at(10);
  const list = (over: t.ListApprovalLedgerInput = {}) =>
    methods.listApprovalLedger({ now: NOW, ...over });

  const seed = async () => {
    await methods.recordApprovalDecisions([
      input({ toolCallId: 'c_approved', decision: 'approve', decidedAt: at(1) }),
      input({ toolCallId: 'c_edited', decision: 'edit', decidedAt: at(2) }),
      input({ toolCallId: 'c_rejected', decision: 'reject', reason: 'wrong', decidedAt: at(3) }),
      input({ toolCallId: 'c_answered', decision: 'respond', decidedAt: at(4) }),
      input({ toolCallId: 'c_pending', decision: 'approve', decidedAt: at(5) }),
      input({
        toolCallId: 'c_code',
        name: 'execute_code',
        tool: 'execute_code',
        server: undefined,
        decision: 'approve',
        decidedAt: at(6),
      }),
      input({
        toolCallId: 'c_other',
        user: other,
        name: 'refund_charge_mcp_stripe-production',
        tool: 'refund_charge',
        server: 'stripe-production',
        decision: 'approve',
        decidedAt: at(7),
      }),
    ]);
    for (const toolCallId of ['c_approved', 'c_edited']) {
      await methods.settleApprovalOutcome({
        user,
        conversationId: 'c1',
        toolCallId,
        outcome: 'done',
      });
    }
    await methods.settleApprovalOutcome({
      user: other,
      conversationId: 'c1',
      toolCallId: 'c_other',
      withheld: 'replay',
    });
  };

  it('lists newest first and derives each decision state', async () => {
    await seed();

    const { rows } = await list({});

    expect(rows.map((r) => [r.toolCallId, r.state])).toEqual([
      ['c_other', 'approved'],
      ['c_code', 'approved'],
      ['c_pending', 'pending'],
      ['c_answered', 'answered'],
      ['c_rejected', 'rejected'],
      ['c_edited', 'edited'],
      ['c_approved', 'approved'],
    ]);
  });

  it('answers the same state from the filter and from the row', async () => {
    await seed();

    for (const state of ['approved', 'edited', 'rejected', 'answered', 'pending'] as const) {
      const { rows } = await list({ state });
      expect(rows.length).toBeGreaterThan(0);
      expect(new Set(rows.map((r) => r.state))).toEqual(new Set([state]));
      expect(rows.map((r) => approvalLedgerState(r, NOW.getTime()))).toEqual(rows.map(() => state));
    }
  });

  it('counts every state under the same person and search, whatever the state filter', async () => {
    await seed();

    const everyone = await list({ state: 'rejected' });
    expect(everyone.counts).toEqual({
      all: 7,
      approved: 3,
      edited: 1,
      rejected: 1,
      answered: 1,
      pending: 1,
    });
    expect(everyone.rows).toHaveLength(1);

    const mine = await list({ user });
    expect(mine.counts.all).toBe(6);
    const searched = await list({ q: 'STRIPE' });
    expect(searched.counts.all).toBe(1);
    expect(searched.rows.map((r) => r.toolCallId)).toEqual(['c_other']);
  });

  it('shows a person only their own rows when asked for them', async () => {
    await seed();

    const { rows } = await list({ user: other });

    expect(rows.map((r) => r.toolCallId)).toEqual(['c_other']);
    expect(rows[0].withheld).toBe('replay');
    expect(rows[0].state).toBe('approved');
  });

  it('treats the search as text, not as a pattern', async () => {
    await seed();

    expect((await list({ q: '.*' })).rows).toHaveLength(0);
    expect((await list({ q: 'send_gmail' })).rows.length).toBe(5);
  });

  it('pages without repeating or skipping a row, including rows decided at the same moment', async () => {
    await methods.recordApprovalDecisions(
      [1, 2, 3, 4, 5].map((n) => input({ toolCallId: `call_${n}`, decidedAt: at(n > 3 ? 9 : n) })),
    );

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 5; guard += 1) {
      const page = await list({ limit: 2, cursor });
      seen.push(...page.rows.map((r) => r.toolCallId));
      if (page.nextCursor == null) {
        break;
      }
      cursor = page.nextCursor;
    }

    expect([...seen].sort()).toEqual(['call_1', 'call_2', 'call_3', 'call_4', 'call_5']);
    expect(new Set(seen).size).toBe(5);
  });

  it.each(['{"$gt":""}', `9999999999999999.${'a'.repeat(24)}`])(
    'refuses a cursor it did not make: %s',
    async (cursor) => {
      await expect(list({ cursor })).rejects.toThrow('invalid ledger cursor');
    },
  );

  it('says when the ledger started, whoever the viewer is', async () => {
    await seed();

    const { startedAt } = await list({ user: other });
    expect(startedAt).toEqual(at(1));
    expect((await list({})).startedAt).toEqual(at(1));
    await ApprovalDecision.deleteMany({});
    expect((await list({})).startedAt).toBeNull();
  });

  it('never lists, counts or dates another tenant’s rows', async () => {
    await tenantStorage.run({ tenantId: 'tenant-a', installation: 'timed-job' }, () =>
      methods.recordApprovalDecisions([input({ toolCallId: 'a_1', decidedAt: at(1) })]),
    );
    await tenantStorage.run({ tenantId: 'tenant-b', installation: 'timed-job' }, () =>
      methods.recordApprovalDecisions([input({ toolCallId: 'b_1', decidedAt: at(2) })]),
    );

    const page = await tenantStorage.run({ tenantId: 'tenant-b', installation: 'timed-job' }, () =>
      list({}),
    );

    expect(page.rows.map((r) => r.toolCallId)).toEqual(['b_1']);
    expect(page.counts.all).toBe(1);
    expect(page.startedAt).toEqual(at(2));
  });

  describe('an approved call whose outcome can no longer arrive', () => {
    const now = new Date(Date.UTC(2026, 9, 19, 12, 0));
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
    const code = { name: 'execute_code', tool: 'execute_code', server: undefined };

    const seedAges = async () => {
      await methods.recordApprovalDecisions([
        input({ toolCallId: 'c_new', decidedAt: hoursAgo(1) }),
        input({ toolCallId: 'c_edge', decidedAt: hoursAgo(24) }),
        input({ toolCallId: 'c_old', decidedAt: hoursAgo(24.01) }),
        input({ toolCallId: 'c_old_edit', decision: 'edit', decidedAt: hoursAgo(48) }),
        input({ toolCallId: 'c_old_done', decidedAt: hoursAgo(48) }),
        input({ toolCallId: 'c_old_code', ...code, decidedAt: hoursAgo(48) }),
      ]);
      await methods.settleApprovalOutcome({
        user,
        conversationId: 'c1',
        toolCallId: 'c_old_done',
        outcome: 'done',
      });
    };
    const listAt = (over: t.ListApprovalLedgerInput = {}) =>
      methods.listApprovalLedger({ now, ...over });
    const byCall = (rows: t.ApprovalLedgerRow[]) =>
      Object.fromEntries(rows.map((r) => [r.toolCallId, [r.state, r.outcome ?? null]]));

    it('shows it as an unknown outcome, never as pending, from 24 hours on', async () => {
      await seedAges();

      const { rows } = await listAt();

      expect(byCall(rows)).toEqual({
        c_new: ['pending', null],
        /** Exactly the bound is still fresh: the outcome of a call that long can still arrive. */
        c_edge: ['pending', null],
        c_old: ['approved', 'unknown'],
        c_old_edit: ['edited', 'unknown'],
        c_old_done: ['approved', 'done'],
        /** Not an MCP call: nothing is waited for, so nothing is made up either. */
        c_old_code: ['approved', null],
      });
    });

    it('files it under the state it is shown as, in the filter and in the counts', async () => {
      await seedAges();

      const pending = await listAt({ state: 'pending' });
      expect(pending.rows.map((r) => r.toolCallId).sort()).toEqual(['c_edge', 'c_new']);
      const approved = await listAt({ state: 'approved' });
      expect(approved.rows.map((r) => r.toolCallId).sort()).toEqual([
        'c_old',
        'c_old_code',
        'c_old_done',
      ]);
      expect(approved.counts).toEqual({
        all: 6,
        approved: 3,
        edited: 1,
        rejected: 0,
        answered: 0,
        pending: 2,
      });
      for (const row of [...pending.rows, ...approved.rows]) {
        expect(approvalLedgerState(row, now.getTime())).toBe(row.state);
      }
    });

    it('derives the display only: the stored row is left as it was', async () => {
      await seedAges();

      await listAt();

      const stored = await ApprovalDecision.findOne({ toolCallId: 'c_old' }).lean();
      expect(stored?.outcome).toBeUndefined();
      expect(stored?.outcomeAt).toBeUndefined();
    });

    it('still takes an outcome that does arrive late, and shows that one', async () => {
      await seedAges();

      await methods.settleApprovalOutcome({
        user,
        conversationId: 'c1',
        toolCallId: 'c_old',
        outcome: 'failed',
      });

      const { rows } = await listAt();
      expect(byCall(rows).c_old).toEqual(['approved', 'failed']);
    });

    it('reads the clock of the call when none is given: a decision made now is pending', async () => {
      await methods.recordApprovalDecisions([input({ toolCallId: 'c_now' })]);

      const { rows } = await methods.listApprovalLedger({});

      expect(byCall(rows)).toEqual({ c_now: ['pending', null] });
    });
  });
});
