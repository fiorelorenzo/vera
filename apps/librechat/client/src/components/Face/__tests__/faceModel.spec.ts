import { IDLE_ACTIVITY } from '~/hooks/Activity/activityModel';
import type { Activity } from '~/hooks/Activity';
import { replay, TURNS } from '~/hooks/Activity/__fixtures__/recordedTurns';
import type { Recorded } from '~/hooks/Activity/__fixtures__/recordedTurns';
import {
  FACE_DONE_MS,
  FACE_LONG_WAIT_MS,
  FACE_MIN_HOLD_MS,
  FACE_SLEEP_MS,
  INITIAL_FACE,
  atWork,
  expressionOf,
  reduceFace,
} from '../faceModel';
import type { FaceState } from '../faceModel';
import type { FaceExpression } from '../ids';

/**
 * Plays a recorded turn through the face: the activity suite's own replay gives the activity after each event, and the face reads
 * it at `at * pace`, waking by itself whenever its rules say to (a hold ending, `done` running out) before the next event, exactly
 * as `useFaceExpression`'s timer does. Returns each change of expression with the time it happened.
 */
function play(events: Recorded[], pace = 1) {
  const { steps } = replay(events);
  let face: FaceState = INITIAL_FACE;
  const changes: Array<{ at: number; expression: FaceExpression }> = [
    { at: Number.NEGATIVE_INFINITY, expression: 'idle' },
  ];
  steps.forEach((entry, index) => {
    let now = entry.at * pace;
    /* After the last event the face is followed for a minute, well short of falling asleep. */
    const next = index + 1 < steps.length ? steps[index + 1].at * pace : now + 60_000;
    for (let guard = 0; guard < 20; guard += 1) {
      const step = reduceFace(face, { activity: entry.state, now });
      if (step.state.expression !== face.expression) {
        changes.push({ at: now, expression: step.state.expression });
      }
      face = step.state;
      if (step.wait == null || now + step.wait >= next) {
        break;
      }
      now += step.wait;
    }
  });
  return { changes, seen: changes.map((change) => change.expression) };
}

describe('faceModel: the recorded turns of the activity suite', () => {
  /** The recordings are compressed (events a few milliseconds apart); a real turn takes seconds, so they are played at 250 ms a recorded millisecond. */
  const PACE = 250;

  it('a plain answer: thinks, talks while it writes, says done, rests', () => {
    expect(play(TURNS.plain, PACE).seen).toEqual(['idle', 'thinking', 'talking', 'done', 'idle']);
  });

  it('a tool call: makes the gesture of the tool while it runs, then talks', () => {
    expect(play(TURNS.tool, PACE).seen).toEqual([
      'idle',
      'thinking',
      'browsing',
      'thinking',
      'talking',
      'done',
      'idle',
    ]);
  });

  it('a browser call: browses, and keeps browsing while the profile moved lately after the turn', () => {
    expect(play(TURNS.browser, PACE).seen).toEqual([
      'idle',
      'thinking',
      'browsing',
      'thinking',
      'music',
      'talking',
      'browsing',
      'done',
      'idle',
    ]);
  });

  it('an approval: waits for the person, goes back to browsing once it is answered', () => {
    expect(play(TURNS.approval, PACE).seen).toEqual([
      'idle',
      'thinking',
      'browsing',
      'waiting',
      'browsing',
      'thinking',
      'music',
      'talking',
      'done',
      'idle',
    ]);
  });

  it('a failure: sorry from the error until the next turn starts, then back to work and done', () => {
    const { changes, seen } = play(TURNS.failure, PACE);
    expect(seen).toEqual([
      'idle',
      'thinking',
      'documents',
      'thinking',
      'sorry',
      'thinking',
      'talking',
      'done',
      'idle',
    ]);
    const sorry = changes.findIndex((change) => change.expression === 'sorry');
    // The next turn started at 40 recorded ms: sorry was on from the error (30) to there, not a moment less.
    expect(changes[sorry].at).toBe(30 * PACE);
    expect(changes[sorry + 1].at).toBe(40 * PACE);
  });
});

const step = (face: FaceState, activity: Activity, now: number, listening = false) =>
  reduceFace(face, { activity: { ...IDLE_ACTIVITY, turn: 1, activity }, listening, now }).state;

const tool = (connector: string, name: string): Activity => ({
  kind: 'tool',
  connector,
  tool: name,
});

describe('faceModel: holds', () => {
  it('keeps a gesture for the minimum hold and then shows the newest, so quick calls never flicker', () => {
    const mail = step(INITIAL_FACE, tool('gws', 'search_gmail_messages'), 0);
    expect(mail.expression).toBe('mail');
    const calendar = step(mail, tool('gws', 'get_events'), 100);
    expect(calendar.expression).toBe('mail');
    const sheet = step(calendar, tool('gws', 'read_sheet_values'), 400);
    expect(sheet.expression).toBe('mail');
    expect(step(sheet, tool('gws', 'read_sheet_values'), FACE_MIN_HOLD_MS).expression).toBe(
      'numbers',
    );
  });

  it('says done for its own time once the work is over, then rests', () => {
    const working = step(INITIAL_FACE, { kind: 'writing' }, 0);
    const done = step(working, { kind: 'idle' }, 1000);
    expect(done.expression).toBe('done');
    expect(step(done, { kind: 'idle' }, 1000 + FACE_DONE_MS - 1).expression).toBe('done');
    expect(step(done, { kind: 'idle' }, 1000 + FACE_DONE_MS).expression).toBe('idle');
  });

  it('keeps sorry through the quiet that follows a failure, however long it lasts', () => {
    const failed = TURNS.failure.slice(0, 4);
    const { seen } = play([...failed, { at: 5 * 60_000, event: 'tick' }]);
    expect(seen[seen.length - 1]).toBe('sorry');
  });
});

describe('faceModel: long waits and long rests', () => {
  it('hums through a long wait with nothing to show, and never over a gesture or an answer being written', () => {
    const thinking = step(INITIAL_FACE, { kind: 'thinking' }, 0);
    expect(step(thinking, { kind: 'thinking' }, FACE_LONG_WAIT_MS - 1).expression).toBe('thinking');
    expect(step(thinking, { kind: 'thinking' }, FACE_LONG_WAIT_MS).expression).toBe('music');

    for (const activity of [{ kind: 'writing' }, tool('gws', 'get_events')] as Activity[]) {
      const begun = step(INITIAL_FACE, activity, 0);
      expect(step(begun, activity, 10 * FACE_LONG_WAIT_MS).expression).toBe(begun.expression);
    }
  });

  it('falls asleep after a long rest and wakes when the person writes', () => {
    const idle = step(INITIAL_FACE, { kind: 'idle' }, 1000);
    expect(idle.expression).toBe('idle');
    const asleep = step(idle, { kind: 'idle' }, 1000 + FACE_SLEEP_MS);
    expect(asleep.expression).toBe('asleep');
    expect(step(asleep, { kind: 'idle' }, 1000 + FACE_SLEEP_MS + 2000, true).expression).toBe(
      'listening',
    );
  });
});

describe('faceModel: the person typing', () => {
  const idle = IDLE_ACTIVITY;

  it('listens while a draft is being written in a chat at rest, and rests again with no done', () => {
    const typing = reduceFace(INITIAL_FACE, { activity: idle, listening: true, now: 0 });
    expect(typing.state.expression).toBe('listening');
    const stopped = reduceFace(typing.state, { activity: idle, listening: false, now: 5000 });
    expect(stopped.state.expression).toBe('idle');
  });

  it('does not listen over work in progress', () => {
    expect(expressionOf({ kind: 'thinking' }, true)).toBe('thinking');
    expect(expressionOf({ kind: 'waiting', on: 'question' }, true)).toBe('waiting');
  });
});

describe('faceModel: a password and a wait for the person', () => {
  it('closes an eye for a password, and only waits for an approval or a handoff', () => {
    expect(expressionOf({ kind: 'waiting', on: 'question', profile: 'browser' })).toBe('secret');
    expect(
      expressionOf({ kind: 'browser', profile: 'browser', by: 'chat', tool: 'request_secret' }),
    ).toBe('secret');
    expect(expressionOf({ kind: 'waiting', on: 'approval', profile: 'browser' })).toBe('waiting');
    expect(expressionOf({ kind: 'waiting', on: 'handoff', profile: 'browser' })).toBe('waiting');
  });

  it('reads as at work on an answer that is being written, whatever the store still says', () => {
    for (const rest of ['idle', 'listening', 'done', 'asleep'] as const) {
      expect(atWork(rest)).toBe('thinking');
    }
    expect(atWork('mail')).toBe('mail');
  });
});
