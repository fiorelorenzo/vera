import { IDLE_ACTIVITY } from '~/hooks/Activity/activityModel';
import type { ActivityFeed, ActivityState } from '~/hooks/Activity/activityModel';
import { baselineOf, browserWorkOver, drivenByOthers } from '../autoModel';

const feed = (...moves: Array<[string, number | null]>): ActivityFeed => ({
  at: 100_000,
  receivedAt: 0,
  profiles: moves.map(([name, changedAt]) => ({
    name,
    running: true,
    handoff: false,
    handoffBy: null,
    changedAt,
  })),
});
const ended = (patch: Partial<ActivityState>): ActivityState => ({ ...IDLE_ACTIVITY, ...patch });

describe('whose move keeps the head from closing the panel (LOR-1158)', () => {
  it("the chat's own last move, still busy in the feed, does not count; a later move of the same profile does", () => {
    const state = ended({ touched: ['browser'], driven: ['browser'] });
    const baseline = baselineOf(state, feed(['browser', 99_000]));
    expect(drivenByOthers(state, feed(['browser', 99_000]), baseline)).toEqual([]);
    expect(browserWorkOver(state, feed(['browser', 99_000]), baseline)).toBe(true);
    expect(drivenByOthers(state, feed(['browser', 99_001]), baseline)).toEqual(['browser']);
    expect(browserWorkOver(state, feed(['browser', 99_001]), baseline)).toBe(false);
  });

  it('a profile the chat never called counts from its first move, and a profile with no move at the end counts from the next one', () => {
    const state = ended({ touched: ['browser'], driven: ['browser', 'work'] });
    const baseline = baselineOf(state, feed(['browser', null], ['work', 99_500]));
    expect(drivenByOthers(state, feed(['browser', null], ['work', 99_500]), baseline)).toEqual([
      'work',
    ]);
    expect(drivenByOthers(state, feed(['browser', 99_900], ['work', 99_500]), baseline)).toEqual([
      'browser',
      'work',
    ]);
  });

  it('a turn still running, an approval or a handoff holds the panel whoever moved', () => {
    const baseline = baselineOf(IDLE_ACTIVITY, null);
    expect(browserWorkOver(ended({ submitting: true }), null, baseline)).toBe(false);
    expect(browserWorkOver(ended({ approvals: ['browser'] }), null, baseline)).toBe(false);
    expect(browserWorkOver(ended({ handoffs: ['browser'] }), null, baseline)).toBe(false);
    expect(browserWorkOver(IDLE_ACTIVITY, null, baseline)).toBe(true);
  });
});
