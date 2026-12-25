import { ContentTypes } from 'librechat-data-provider';
import {
  BROWSER_BUSY_MS,
  activityOf,
  IDLE_ACTIVITY,
  drivenByFeed,
  nextFeedExpiry,
  reduceActivity,
} from '../activityModel';
import type { ActivityFeed, ActivityInputs } from '../activityModel';
import { TURNS, pending, profile, replay } from '../__fixtures__/recordedTurns';

describe('activityModel: five recorded turns', () => {
  it('a plain answer: thinking, writing, idle', () => {
    const { seen, state } = replay(TURNS.plain);
    expect(seen).toEqual(['thinking', 'writing', 'idle']);
    expect(state.turn).toBe(1);
  });

  it('a tool call names its connector, and the gap after it is thinking again', () => {
    const { seen } = replay(TURNS.tool);
    expect(seen).toEqual(['thinking', 'tool:websearch/search', 'thinking', 'writing', 'idle']);
  });

  it('a browser call is driving that profile, and a profile that moved lately stays driven for a few seconds after the turn', () => {
    const { seen, states } = replay(TURNS.browser);
    expect(seen).toEqual([
      'thinking',
      'browser:browser:chat',
      'thinking',
      'writing',
      // The last navigation is still recent when the turn ends: the feed says the profile is in use, with no call of the chat.
      'browser:browser:other',
      'idle',
    ]);
    expect(states[1].driven).toEqual(['browser']);
    expect(states[states.length - 1].driven).toEqual([]);
    // The profiles the chat itself called are told apart from the feed's, so its own last move is not another driver's.
    expect(states[4].touched).toEqual(['browser']);
  });

  it('an approval: waiting on it names the profile, and the answer resumes the call', () => {
    const { seen, states } = replay(TURNS.approval);
    expect(seen).toEqual([
      'thinking',
      'browser:browser:chat',
      'waiting:approval:browser',
      'browser:browser:chat',
      'thinking',
      'writing',
      'idle',
    ]);
    expect(states[2].approvals).toEqual(['browser']);
    expect(states[3].approvals).toEqual([]);
  });

  it('a failure reads failed until the next turn starts, which counts as a new turn', () => {
    const first = replay(TURNS.failure);
    expect(first.seen).toEqual([
      'thinking',
      'tool:notion/read',
      'thinking',
      'failed',
      'thinking',
      'writing',
      'idle',
    ]);
    expect(first.state.turn).toBe(2);
  });
});

describe('activityModel: waiting on the person', () => {
  it('a question and a handoff of the assistant fill the gaps between turns, in that order', () => {
    const base: ActivityInputs = {
      submitting: false,
      parts: [],
      failed: false,
      pendingAction: null,
      asks: [],
      feed: null,
      now: 0,
    };
    const run = (inputs: Partial<ActivityInputs>) =>
      reduceActivity(IDLE_ACTIVITY, { ...base, ...inputs }).activity;
    expect(run({ asks: [{ profile: 'browser' }] })).toEqual({
      kind: 'waiting',
      on: 'question',
      profile: 'browser',
    });
    const handoff: ActivityFeed = {
      at: 0,
      receivedAt: 0,
      profiles: [profile(null, { handoff: true, handoffBy: 'other' })],
    };
    expect(run({ feed: handoff, asks: [{ profile: null }] })).toEqual({
      kind: 'waiting',
      on: 'handoff',
      profile: 'browser',
    });
    const own: ActivityFeed = {
      at: 0,
      receivedAt: 0,
      profiles: [profile(0, { handoff: true, handoffBy: 'person' })],
    };
    expect(run({ feed: own })).toEqual({ kind: 'idle' });
    expect(
      run({
        pendingAction: pending({ id: 'c', name: 'ask' }, 'ask_user_question'),
      }),
    ).toEqual({ kind: 'waiting', on: 'question' });
  });

  it('returns the previous state itself when nothing changed', () => {
    const inputs: ActivityInputs = {
      submitting: false,
      parts: [],
      failed: false,
      pendingAction: null,
      asks: [],
      feed: null,
      now: 0,
    };
    expect(reduceActivity(IDLE_ACTIVITY, inputs)).toBe(IDLE_ACTIVITY);
  });

  it('two handoffs are both held for the person, and the waiting state names the first', () => {
    const feed: ActivityFeed = {
      at: 0,
      receivedAt: 0,
      profiles: [
        profile(null, { handoff: true, handoffBy: 'other' }),
        { ...profile(null, { handoff: true, handoffBy: 'other' }), name: 'work' },
      ],
    };
    const state = reduceActivity(IDLE_ACTIVITY, {
      submitting: false,
      parts: [],
      failed: false,
      pendingAction: null,
      asks: [],
      feed,
      now: 0,
    });
    expect(state.handoffs).toEqual(['browser', 'work']);
    expect(state.activity).toEqual({ kind: 'waiting', on: 'handoff', profile: 'browser' });
  });
});

describe('activityModel: the feed', () => {
  it('ages with the page clock and says when it stops counting', () => {
    const feed: ActivityFeed = {
      at: 10_000,
      receivedAt: 100_000,
      profiles: [profile(9_000), { ...profile(null), name: 'other' }],
    };
    expect(drivenByFeed(feed, 100_000)).toEqual(['browser']);
    expect(nextFeedExpiry(feed, 100_000)).toBe(BROWSER_BUSY_MS - 1000);
    expect(drivenByFeed(feed, 100_000 + BROWSER_BUSY_MS)).toEqual([]);
    expect(nextFeedExpiry(feed, 100_000 + BROWSER_BUSY_MS)).toBeNull();
    expect(drivenByFeed(null, 0)).toEqual([]);
  });
});

describe('the voice the work is handed to', () => {
  const activityFor = (call: Record<string, unknown>) =>
    activityOf({
      submitting: true,
      parts: [{ type: ContentTypes.TOOL_CALL, [ContentTypes.TOOL_CALL]: call } as never],
      failed: false,
      pendingAction: null,
      asks: [],
      feed: null,
      now: 0,
    }).activity;

  it('is the agent of a subagent call or a handoff, and none for a copy of itself', () => {
    expect(
      activityFor({ name: 'subagent', args: '{"subagent_type": "agent_acme", "description": "x' }),
    ).toMatchObject({ kind: 'tool', tool: 'subagent', agent: 'agent_acme' });
    expect(activityFor({ name: 'lc_transfer_to_agent_acme', args: '' })).toMatchObject({
      agent: 'agent_acme',
    });
    expect(activityFor({ name: 'subagent', args: '{"subagent_type":"self"}' })).not.toHaveProperty(
      'agent',
    );
  });
});
