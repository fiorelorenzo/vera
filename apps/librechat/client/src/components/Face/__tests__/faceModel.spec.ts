import { IDLE_ACTIVITY } from '~/hooks/Activity/activityModel';
import { replay, TURNS } from '~/hooks/Activity/__fixtures__/recordedTurns';
import type { Recorded } from '~/hooks/Activity/__fixtures__/recordedTurns';
import {
  FACE_DONE_MS,
  FACE_MIN_HOLD_MS,
  INITIAL_FACE,
  expressionOf,
  reduceFace,
} from '../faceModel';
import type { FaceState } from '../faceModel';
import type { FaceExpression } from '../Face';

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
    const next = index + 1 < steps.length ? steps[index + 1].at * pace : Number.POSITIVE_INFINITY;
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

  it('a plain answer: thinks while it writes, says done, rests', () => {
    expect(play(TURNS.plain, PACE).seen).toEqual(['idle', 'thinking', 'done', 'idle']);
  });

  it('a tool call: works while the tool runs, thinks again after it', () => {
    expect(play(TURNS.tool, PACE).seen).toEqual([
      'idle',
      'thinking',
      'working',
      'thinking',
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
      'done',
      'idle',
    ]);
  });

  it('a failure: sorry from the error until the next turn starts, then back to work and done', () => {
    const { changes, seen } = play(TURNS.failure, PACE);
    expect(seen).toEqual([
      'idle',
      'thinking',
      'working',
      'thinking',
      'sorry',
      'thinking',
      'done',
      'idle',
    ]);
    const sorry = changes.findIndex((change) => change.expression === 'sorry');
    // The next turn started at 40 recorded ms: sorry was on from the error (30) to there, not a moment less.
    expect(changes[sorry].at).toBe(30 * PACE);
    expect(changes[sorry + 1].at).toBe(40 * PACE);
  });
});

describe('faceModel: holds', () => {
  it('shows nothing for less than the minimum hold, and a run of fast tool calls never flickers', () => {
    // Raw recordings, a few milliseconds apart: the tool call is over long before an expression may change.
    const { changes, seen } = play(TURNS.tool);
    expect(seen).toEqual(['idle', 'thinking', 'done', 'idle']);
    for (let i = 1; i < changes.length - 1; i += 1) {
      expect(changes[i + 1].at - changes[i].at).toBeGreaterThanOrEqual(FACE_MIN_HOLD_MS);
    }
    // `done` says so for its own time before the face rests.
    expect(changes[3].at - changes[2].at).toBe(FACE_DONE_MS);
  });

  it('keeps sorry through the quiet that follows a failure, however long it lasts', () => {
    const failed = TURNS.failure.slice(0, 4);
    const { seen } = play([...failed, { at: 5 * 60_000, event: 'tick' }]);
    expect(seen[seen.length - 1]).toBe('sorry');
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
