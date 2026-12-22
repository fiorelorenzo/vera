import { conversationSpend } from '../spendModel';

describe('the chip and the usage area agree', () => {
  it("shows the figure the conversation route answers, which is the Usage area's row for the conversation", () => {
    const answer = {
      conversationId: '11111111-1111-4111-8111-111111111111',
      currency: 'USD' as const,
      costUsd: 0.0127,
      subscriptionCostUsd: 0.0047,
      billableCostUsd: 0.008,
      subscription: false,
      rows: 8,
    };
    expect(conversationSpend(answer).totalUsd).toBe(answer.costUsd);
  });
});
