import type { TMessageContentParts } from 'librechat-data-provider';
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

describe('the step under way', () => {
  const tool = (id: string, name: string, over: Record<string, unknown> = {}) =>
    ({
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: { id, name, args: '{}', progress: 0.1, ...over },
    }) as unknown as TMessageContentParts;
  const inputs = (
    parts: TMessageContentParts[],
    over: Partial<ActivityInputs> = {},
  ): ActivityInputs => ({
    submitting: true,
    parts,
    failed: false,
    pendingAction: null,
    asks: [],
    feed: null,
    now: 0,
    ...over,
  });
  const working = (parts: TMessageContentParts[], over: Partial<ActivityInputs> = {}) =>
    reduceActivity(IDLE_ACTIVITY, inputs(parts, over)).working;
  const answer = { type: ContentTypes.TEXT, text: 'Done.' } as unknown as TMessageContentParts;

  it.each([
    ['navigate_page', '{}', 'navigate'],
    ['navigate_page', '{"type":"back"}', 'back'],
    ['fill', '{"uid":"1_2","value":"secret"}', 'fill'],
    ['take_snapshot', '{}', 'snapshot'],
    ['something_new', '{}', 'other'],
  ])('reads a %s call as its kind of step alone', (name, args, verb) => {
    expect(working([tool('a', `${name}_mcp_browser`, { args })])).toEqual({ browser: verb });
  });

  it('keeps the last step of a recorded turn between two calls, until the voice answers', () => {
    const { steps } = replay(TURNS.browser);
    const said = steps.map(({ state }) => state.working.browser);
    expect(said).toContain('navigate');
    const between = replay([
      { at: 0, event: 'submit' },
      { at: 10, event: 'on_run_step', id: 'c1', name: 'click_mcp_browser', server: 'browser' },
      { at: 20, event: 'on_run_step_completed', id: 'c1', output: 'ok' },
      { at: 20_000, event: 'on_reasoning_delta', text: 'Next.' },
    ]);
    expect(between.state.working).toEqual({ browser: 'click' });
    const answered = replay([
      { at: 0, event: 'submit' },
      { at: 10, event: 'on_run_step', id: 'c1', name: 'click_mcp_browser', server: 'browser' },
      { at: 20, event: 'on_run_step_completed', id: 'c1', output: 'ok' },
      { at: 30, event: 'on_message_delta', text: 'Done.' },
    ]);
    expect(answered.state.working).toEqual({});
  });

  it("takes each helper's step from its transcript, for the profile it is on", () => {
    const helpers = new Map([
      [0, [tool('h1', 'fill_mcp_browser', { output: 'ok' }), tool('h2', 'click_mcp_browser')]],
      [1, [tool('h3', 'take_screenshot_mcp_browser-work')]],
    ]);
    const parts = [tool('s1', 'subagent'), tool('s2', 'subagent')];
    const state = reduceActivity(IDLE_ACTIVITY, inputs(parts, { helpers }));
    expect(state.working).toEqual({ browser: 'click', 'browser-work': 'screenshot' });
    expect(state.touched).toEqual(['browser', 'browser-work']);
  });

  it('reads the transcript saved on the call where the stream holds none', () => {
    const parts = [tool('s1', 'subagent', { subagent_content: [tool('h1', 'hover_mcp_browser')] })];
    expect(working(parts)).toEqual({ browser: 'hover' });
  });

  it('gives no step for a profile the chat did not call', () => {
    const fed = { at: 1000, receivedAt: 0, profiles: [profile(900)] };
    expect(working([answer], { feed: fed })).toEqual({ browser: null });
  });

  it('has nothing to say while the profile waits for the person', () => {
    const parts = [tool('a', 'click_mcp_browser')];
    expect(
      working(parts, { pendingAction: pending({ id: 'a', name: 'click_mcp_browser' }) }),
    ).toEqual({});
    const held = {
      at: 1000,
      receivedAt: 0,
      profiles: [profile(900, { handoff: true, handoffBy: 'other' })],
    };
    expect(working(parts, { feed: held })).toEqual({});
  });

  it("drops the line at the end of the turn, and says so again only for someone else's move", () => {
    const parts = [tool('a', 'click_mcp_browser', { output: 'ok' })];
    const fed = (changedAt: number) => ({
      at: 1000,
      receivedAt: 0,
      profiles: [profile(changedAt)],
    });
    const during = reduceActivity(IDLE_ACTIVITY, inputs(parts, { feed: fed(900) }));
    const ended = reduceActivity(during, inputs(parts, { submitting: false, feed: fed(900) }));
    expect(ended.working).toEqual({});
    const later = reduceActivity(ended, inputs(parts, { submitting: false, feed: fed(950) }));
    expect(later.working).toEqual({ browser: null });
  });

  /** The feed still counts the profile's last movement as recent. */
  const recent = { at: 1000, receivedAt: 0, profiles: [profile(900)] };
  const click = tool('a', 'click_mcp_browser', { output: 'ok' });
  const search = tool('w', 'search_mcp_websearch', { output: 'ok' });
  const ask = { actionId: 'q', payload: { type: 'ask_user_question' } } as never;

  it.each([
    ['the voice answers', [click, answer], {}],
    ['it calls something else', [click, search], {}],
    ['a question waits', [click], { pendingAction: ask }],
    [
      'a yes of another tool waits',
      [click, tool('m', 'send_mcp_mail')],
      { pendingAction: pending({ id: 'm', name: 'send_mcp_mail' }) },
    ],
    [
      'its helper finished',
      [tool('s', 'subagent', { output: 'ok', subagent_content: [click] })],
      {},
    ],
  ])('shows nothing for its own last movement once %s', (_when, parts, over) => {
    expect(working(parts, { feed: recent, ...over })).toEqual({});
  });

  it('keeps the call still running over a later one that finished', () => {
    const parts = [
      tool('a', 'fill_mcp_browser'),
      tool('b', 'take_snapshot_mcp_browser', { output: 'ok' }),
    ];
    expect(working(parts)).toEqual({ browser: 'fill' });
    const helpers = new Map([
      [0, [tool('h1', 'click_mcp_browser')]],
      [1, [tool('h2', 'hover_mcp_browser', { output: 'ok' })]],
    ]);
    const two = [tool('s1', 'subagent'), tool('s2', 'subagent', { output: 'ok' })];
    expect(working(two, { helpers })).toEqual({ browser: 'click' });
  });

  it("names the profile the turn is on, the voice's call or a helper's, until it answers or waits", () => {
    const drives = (parts: TMessageContentParts[], over: Partial<ActivityInputs> = {}) =>
      reduceActivity(IDLE_ACTIVITY, inputs(parts, over)).drives;
    const helpers = new Map([[1, [tool('h1', 'click_mcp_browser-work')]]]);
    // The call still running comes before the one that finished.
    expect(drives([click, tool('s', 'subagent')], { helpers })).toBe('browser-work');
    expect(drives([click])).toBe('browser');
    expect(drives([click, answer])).toBeNull();
    expect(drives([click], { pendingAction: ask })).toBeNull();
    expect(drives([click], { asks: [{ profile: null }] })).toBeNull();
    expect(drives([click], { submitting: false })).toBeNull();
    expect(drives([], { feed: recent })).toBeNull();
  });
});
