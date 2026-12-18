import { conversationSpend, planServiceOf, ringWindows, tightestWindow } from '../spendModel';
import type { ConversationCostAnswer } from '../spendModel';

const ledger: ConversationCostAnswer = {
  conversationId: 'c1',
  currency: 'USD',
  costUsd: 0.0127,
  subscriptionCostUsd: 0.0047,
  billableCostUsd: 0.008,
  subscription: false,
  rows: 8,
};

describe('conversationSpend', () => {
  it('splits the ledger into what a key was charged and what a plan covered', () => {
    expect(conversationSpend(ledger)).toEqual({
      totalUsd: 0.0127,
      spentUsd: 0.008,
      planUsd: 0.0047,
    });
  });

  it("is the ledger's own figure for the conversation, the same one the Usage area's conversation row shows, and the parts add up to it", () => {
    // The Usage API's group for this conversation and the conversation route answer are the same object by construction.
    const usageAreaGroup = { key: 'c1', ...ledger };
    const spend = conversationSpend(ledger);
    expect(spend.totalUsd).toBe(usageAreaGroup.costUsd);
    expect(spend.spentUsd + spend.planUsd).toBeCloseTo(spend.totalUsd, 9);
  });

  it('is zero before the ledger has answered', () => {
    expect(conversationSpend(undefined)).toEqual({ totalUsd: 0, spentUsd: 0, planUsd: 0 });
    expect(conversationSpend(null).totalUsd).toBe(0);
  });

  it('never goes below zero when the two sums of a ledger round apart', () => {
    expect(conversationSpend({ ...ledger, subscriptionCostUsd: 0.0127000001 }).spentUsd).toBe(0);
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
