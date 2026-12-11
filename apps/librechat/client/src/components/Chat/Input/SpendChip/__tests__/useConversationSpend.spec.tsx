import React from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { useConversationSpend } from '../useSpend';

let mockRuns: Array<Record<string, unknown>> = [];
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, request: { ...actual.request, get: jest.fn() } };
});
jest.mock('~/hooks/useTenantRuns', () => ({ toTenantRun: (run: unknown) => run }));
jest.mock('~/hooks/useTenantRunPanel', () => {
  const actual = jest.requireActual('~/hooks/useTenantRunPanel');
  return {
    hasAgentsScope: actual.hasAgentsScope,
    useConversationRunsIndex: () => ({ data: mockRuns }),
  };
});
jest.mock('~/components/TenantSettings/usage/useUsage', () => ({ useUsageWindows: () => ({}) }));

const answer = (conversationId: string, costUsd: number) => ({
  conversationId,
  currency: 'USD',
  costUsd,
  subscriptionCostUsd: 0,
  billableCostUsd: costUsd,
  agentCostUsd: 0,
  agentSubscriptionCostUsd: 0,
  subscription: false,
  rows: 1,
});

const get = request.get as jest.Mock;
let deferred: Array<{ id: string; resolve: () => void }> = [];

/** The ledger answers only when the test lets it, so "until it lands" can be looked at. */
function ledgerAnswers(costs: Record<string, number>) {
  get.mockImplementation(
    (url: string) =>
      new Promise((resolve) => {
        const id = decodeURIComponent(url.split('/').pop() ?? '');
        deferred.push({ id, resolve: () => resolve(answer(id, costs[id])) });
      }),
  );
}
const land = async (id: string) => {
  const next = deferred.filter((d) => d.id === id);
  deferred = deferred.filter((d) => d.id !== id);
  next.forEach((d) => d.resolve());
};

function setup(initial: string) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(({ id }: { id: string }) => useConversationSpend(id, false), {
    wrapper,
    initialProps: { id: initial },
  });
}

describe('useConversationSpend', () => {
  beforeEach(() => {
    get.mockReset();
    deferred = [];
    mockRuns = [];
  });

  it('shows no cost in a new chat opened after a costed conversation', async () => {
    ledgerAnswers({ [A]: 0.2 });
    const view = setup(A);
    await waitFor(() => expect(deferred.length).toBe(1));
    await land(A);
    await waitFor(() => expect(view.result.current.spend.totalUsd).toBe(0.2));

    view.rerender({ id: 'new' });

    expect(view.result.current.loaded).toBe(false);
    expect(view.result.current.spend.totalUsd).toBe(0);
    expect(view.result.current.ledger).toBeUndefined();
  });

  it("never shows the previous conversation's total while the next one is still loading", async () => {
    ledgerAnswers({ [A]: 0.2, [B]: 1.5 });
    const view = setup(A);
    await waitFor(() => expect(deferred.length).toBe(1));
    await land(A);
    await waitFor(() => expect(view.result.current.spend.totalUsd).toBe(0.2));

    view.rerender({ id: B });
    expect(view.result.current.spend.totalUsd).toBe(0);
    expect(view.result.current.loaded).toBe(false);

    await waitFor(() => expect(deferred.some((d) => d.id === B)).toBe(true));
    await land(B);
    await waitFor(() => expect(view.result.current.spend.totalUsd).toBe(1.5));
  });

  it("keeps the conversation's own figure while an ended agent makes the ledger be asked again", async () => {
    ledgerAnswers({ [A]: 0.2 });
    mockRuns = [];
    const view = setup(A);
    await waitFor(() => expect(deferred.length).toBe(1));
    await land(A);
    await waitFor(() => expect(view.result.current.spend.totalUsd).toBe(0.2));

    // An agent ended: the key changes, the new answer is pending, and the chip must not drop to zero meanwhile.
    mockRuns = [{ identifier: 'agent-1', status: 'done', usage: { costUsd: 0.1 } }];
    view.rerender({ id: A });
    await waitFor(() => expect(deferred.some((d) => d.id === A)).toBe(true));
    expect(view.result.current.spend.totalUsd).toBe(0.2);
    expect(view.result.current.loaded).toBe(true);
  });
});
