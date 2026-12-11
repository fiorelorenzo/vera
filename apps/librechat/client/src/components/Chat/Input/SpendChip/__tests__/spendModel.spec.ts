import type { TenantRun } from '~/hooks/useTenantRuns';
import { conversationSpend, planServiceOf, ringWindows, tightestWindow } from '../spendModel';
import type { ConversationCostAnswer } from '../spendModel';

/** c1: the head's turns 0.0067 (0.0007 of it on a plan), two agents 0.006 (0.004 of it on a plan): what the ledger holds. */
const ledger: ConversationCostAnswer = {
  conversationId: 'c1',
  currency: 'USD',
  costUsd: 0.0127,
  subscriptionCostUsd: 0.0047,
  billableCostUsd: 0.008,
  agentCostUsd: 0.006,
  agentSubscriptionCostUsd: 0.004,
  subscription: false,
  rows: 8,
};

const run = (
  overrides: Partial<TenantRun> = {},
): Pick<TenantRun, 'status' | 'usage' | 'liveUsage'> => ({
  status: 'running',
  usage: null,
  liveUsage: null,
  ...overrides,
});

describe('conversationSpend', () => {
  it("splits the ledger into the head's turns and the agents, each as spent or as a plan", () => {
    const spend = conversationSpend(ledger, []);
    expect(spend.turns).toEqual({ spentUsd: 0.006, planUsd: 0.0007 });
    expect(spend.agents).toEqual({ spentUsd: 0.002, planUsd: 0.004 });
    expect(spend.running).toEqual({ usd: 0, count: 0, unreported: 0 });
  });

  it("is the ledger's own figure for the conversation, the same one the Usage area's conversation row shows, and the parts add up to it", () => {
    // The Usage API's group for this conversation and the conversation route answer are the same object by construction.
    const usageAreaGroup = { key: 'c1', ...ledger };
    const spend = conversationSpend(ledger, []);
    expect(spend.totalUsd).toBe(usageAreaGroup.costUsd);
    const parts = [spend.turns, spend.agents].flatMap((part) => [part.spentUsd, part.planUsd]);
    expect(parts.reduce((sum, value) => sum + value, 0)).toBeCloseTo(spend.totalUsd, 9);
  });

  it('adds the agents still running by what they report so far, and nothing else', () => {
    const spend = conversationSpend(ledger, [
      run({ liveUsage: { costUsd: 0.25 } }),
      run({ status: 'waiting', liveUsage: { costUsd: 0.5 } }),
      run({ liveUsage: { costUsd: null } }),
    ]);
    expect(spend.running).toEqual({ usd: 0.75, count: 3, unreported: 1 });
    expect(spend.totalUsd).toBe(0.7627);
    expect(spend.turns).toEqual({ spentUsd: 0.006, planUsd: 0.0007 });
  });

  it("never counts an ended agent twice: its cost is the ledger's once its usage is on the record", () => {
    const spend = conversationSpend(ledger, [
      run({ status: 'finished', usage: { costUsd: 0.006 }, liveUsage: { costUsd: 0.004 } }),
      run({ status: 'running', usage: { costUsd: 0.1 }, liveUsage: null }),
      run({ status: 'failed', liveUsage: { costUsd: 9 } }),
    ]);
    expect(spend.running.count).toBe(0);
    expect(spend.totalUsd).toBe(0.0127);
  });

  it('shows only the running agents before the ledger has answered, and zero with nothing at all', () => {
    expect(conversationSpend(undefined, [run({ liveUsage: { costUsd: 0.1 } })]).totalUsd).toBe(0.1);
    expect(conversationSpend(undefined, []).totalUsd).toBe(0);
    expect(conversationSpend(null, []).turns).toEqual({ spentUsd: 0, planUsd: 0 });
  });

  it('never goes below zero when the two sums of a ledger round apart', () => {
    const spend = conversationSpend(
      { ...ledger, subscriptionCostUsd: 0.0000001, agentSubscriptionCostUsd: 0.0000002 },
      [],
    );
    expect(spend.turns.planUsd).toBe(0);
  });
});

describe('planServiceOf', () => {
  it('names the plan only for a subscription provider', () => {
    expect(planServiceOf({ providerKind: 'subscription', providerService: 'claude' })).toBe(
      'claude',
    );
    expect(planServiceOf({ providerKind: 'subscription', providerService: 'codex' })).toBe('codex');
    expect(planServiceOf({ providerKind: 'subscription', providerService: 'other' })).toBeNull();
    expect(planServiceOf({ providerKind: 'anthropic' })).toBeNull();
    expect(planServiceOf({ providerKind: 'omp-gateway', providerService: 'claude' })).toBeNull();
    expect(planServiceOf(undefined)).toBeNull();
  });
});

describe('tightestWindow', () => {
  const alerts = [0.8, 0.95];
  it('picks the window closest to its limit and says how it stands', () => {
    const tight = tightestWindow(
      [
        { id: '5h', utilization: 0.42, resetsAt: null },
        { id: '7d', utilization: 0.82, resetsAt: null },
      ],
      alerts,
    );
    expect(tight).toMatchObject({ id: '7d', percent: 82, state: 'warning' });
    expect(tightestWindow([{ id: '5h', utilization: 0.97, resetsAt: null }], alerts)?.state).toBe(
      'error',
    );
    expect(tightestWindow([{ id: '5h', utilization: 0.1, resetsAt: null }], alerts)?.state).toBe(
      'ok',
    );
  });

  it('is null for an account that reports no window', () => {
    expect(tightestWindow([], alerts)).toBeNull();
    expect(tightestWindow(undefined, alerts)).toBeNull();
  });
});

describe('ringWindows', () => {
  const alerts = [0.8, 0.95];
  const win = (id: string, utilization: number) => ({ id, utilization, resetsAt: null });

  it('puts the longest window outside and the shortest inside whatever the order read', () => {
    expect(ringWindows([win('5h', 0.2), win('7d', 0.9)], alerts).map((r) => r.id)).toEqual([
      '7d',
      '5h',
    ]);
    expect(ringWindows([win('7d', 0.9), win('5h', 0.2)], alerts).map((r) => r.id)).toEqual([
      '7d',
      '5h',
    ]);
  });

  it('colours each ring by its own state and caps the arc at the full circle', () => {
    const [outer, inner] = ringWindows([win('5h', 1.4), win('7d', 0.81)], alerts);
    expect(outer).toMatchObject({ id: '7d', state: 'warning', percent: 81 });
    expect(inner).toMatchObject({ id: '5h', state: 'error', fraction: 1 });
  });

  it('keeps the longest and the shortest of three, one ring for one window, none for none', () => {
    expect(
      ringWindows([win('7d', 0.1), win('30d', 0.1), win('5h', 0.1)], alerts).map((r) => r.id),
    ).toEqual(['30d', '5h']);
    expect(ringWindows([win('30d', 0.1)], alerts)).toHaveLength(1);
    expect(ringWindows([], alerts)).toEqual([]);
    expect(ringWindows([win('5h', Number.NaN)], alerts)).toEqual([]);
  });
});
