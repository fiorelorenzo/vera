const {
  recordApplied,
  forgetApplied,
  wasApplied,
  clearApplied,
  TTL_MS,
} = require('../resumeReplay');

const identity = { userId: 'u1', streamId: 's1', createdAt: 1000, actionId: 'a1' };
const body = (decision = 'approve') => ({
  conversationId: 's1',
  actionId: 'a1',
  decisions: [{ tool_call_id: 'tc1', decision }],
});

describe('resumeReplay', () => {
  beforeEach(() => clearApplied());

  it('knows nothing before a decision was applied', () => {
    expect(wasApplied(identity, body())).toBe(false);
  });

  it('recognises exactly the decision that was applied', () => {
    recordApplied(identity, body());
    expect(wasApplied(identity, body())).toBe(true);
    expect(wasApplied(identity, body('reject'))).toBe(false);
  });

  it('is bound to the user, the stream, the generation and the action', () => {
    recordApplied(identity, body());
    expect(wasApplied({ ...identity, userId: 'u2' }, body())).toBe(false);
    expect(wasApplied({ ...identity, streamId: 's2' }, body())).toBe(false);
    expect(wasApplied({ ...identity, createdAt: 2000 }, body())).toBe(false);
    expect(wasApplied({ ...identity, actionId: 'a2' }, body())).toBe(false);
  });

  it('digests the same decision the same way whatever the key order', () => {
    recordApplied(identity, { decisions: [{ tool_call_id: 'tc1', decision: 'approve' }] });
    expect(
      wasApplied(identity, { decisions: [{ decision: 'approve', tool_call_id: 'tc1' }] }),
    ).toBe(true);
  });

  it('tells a written yes, a card press and a part decision from one another', () => {
    recordApplied(identity, { ...body(), typed: 'send it' });
    expect(wasApplied(identity, { ...body(), typed: 'send it' })).toBe(true);
    expect(wasApplied(identity, { ...body(), typed: 'do not' })).toBe(false);
    expect(wasApplied(identity, body())).toBe(false);
    expect(wasApplied(identity, { ...body(), partial: true })).toBe(false);
  });

  it('answers an ask_user_question by its answer', () => {
    recordApplied(identity, { actionId: 'a1', answer: 'yes' });
    expect(wasApplied(identity, { actionId: 'a1', answer: 'yes' })).toBe(true);
    expect(wasApplied(identity, { actionId: 'a1', answer: 'no' })).toBe(false);
  });

  it('forgets after the window and when told the run did not start', () => {
    const t0 = 5_000_000;
    recordApplied(identity, body(), t0);
    expect(wasApplied(identity, body(), t0 + TTL_MS - 1)).toBe(true);
    expect(wasApplied(identity, body(), t0 + TTL_MS)).toBe(false);
    recordApplied(identity, body(), t0);
    forgetApplied(identity);
    expect(wasApplied(identity, body(), t0 + 1)).toBe(false);
  });

  it('records nothing without an action id', () => {
    recordApplied({ ...identity, actionId: undefined }, body());
    expect(wasApplied({ ...identity, actionId: undefined }, body())).toBe(false);
  });
});
