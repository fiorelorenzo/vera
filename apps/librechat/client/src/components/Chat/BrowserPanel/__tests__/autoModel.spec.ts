import { IDLE_ACTIVITY } from '~/hooks/Activity/activityModel';
import type { ActivityFeed, ActivityState } from '~/hooks/Activity/activityModel';
import { baselineOf, browserWorkOver, drivenByOthers, wantOf } from '../autoModel';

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

describe('whose move keeps the head from closing the panel', () => {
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

describe('what the panel is asked to bring forward with two handoffs', () => {
  const two = ended({ handoffs: ['browser', 'work'] });

  it('asks for one at a time: a second handoff is a new ask, and a seen one is not asked again', () => {
    expect(wantOf(two)?.profile).toBe('browser');
    expect(wantOf(two, new Set(['handoff:browser']))).toEqual({
      profile: 'work',
      kind: 'attention',
      control: true,
      key: 'handoff:work',
    });
    expect(wantOf(two, new Set(['handoff:browser', 'handoff:work']))).toBeNull();
    // The one that arrives first in the list is still the new one.
    expect(wantOf(two, new Set(['handoff:work']))?.profile).toBe('browser');
  });

  it('asks for nothing on a pending approval, which is answered in the chat; a handoff still asks', () => {
    expect(wantOf(ended({ approvals: ['spare'] }))).toBeNull();
    const asked = ended({ handoffs: ['work'], approvals: ['spare'] });
    expect(wantOf(asked)?.key).toBe('handoff:work');
  });

  it('asks for the profile the turn is on, and only while no approval or handoff comes first', () => {
    expect(wantOf(ended({ drives: 'work' }))).toEqual({
      profile: 'work',
      kind: 'driving',
      control: false,
      key: null,
    });
    expect(wantOf(ended({ drives: 'work', handoffs: ['spare'] }))?.profile).toBe('spare');
    expect(wantOf(ended({}))).toBeNull();
  });
});
