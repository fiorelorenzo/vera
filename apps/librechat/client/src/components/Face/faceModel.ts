/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * What a face does, from what the assistant is doing (`ActivityState`). Pure, like the activity model it reads:
 * `reduceFace(previous, inputs)` is a function of its arguments, so a recorded turn can be replayed and the answer does not depend
 * on a clock or a timer. The hook that owns the timer is `useFaceExpression`.
 *
 * - The map: thinking is `thinking`, writing the answer is `talking`, a tool is its gesture (`gestureOf`), a browser being driven
 *   is `browsing`, waiting for the person is `waiting` (`secret` for a password), a failed turn is `sorry`, a person typing into
 *   an idle chat is `listening`, anything else rests as `idle`. When busy gives way to rest the face says `done` for a moment.
 * - A minimum hold: an expression stays on for at least `FACE_MIN_HOLD_MS` before the next replaces it, and what it changes to is
 *   the newest state at that moment, so a fast run of tool calls shows the last of them and never a flicker.
 * - A long wait with nothing to show (`thinking`, `working`) hums (`music`); a long rest falls asleep.
 * - `sorry` stays until the next turn starts (the activity's turn counter moves), whatever else is going on in between.
 */
import type { Activity, ActivityState } from '~/hooks/Activity';
import { gestureOf } from './gesture';
import type { FaceExpression } from './ids';

/** How long an expression stays before another may replace it. Long enough to read, short enough not to lag a tool call. */
export const FACE_MIN_HOLD_MS = 900;

/** How long `done` shows once the work is over, before the face rests. */
export const FACE_DONE_MS = 2200;

/** How long thinking or plain work lasts before the face hums. An answer being written and a gesture of its own do not. */
export const FACE_LONG_WAIT_MS = 20_000;

/** How long a face rests before it falls asleep. */
export const FACE_SLEEP_MS = 5 * 60_000;

/** The states that are rest: leaving any other one for them is a finished piece of work. */
const AT_REST: Partial<Record<FaceExpression, true>> = { idle: true, listening: true };

export interface FaceState {
  /** What the face shows now. */
  expression: FaceExpression;
  /** When it started showing it, the page's clock; `-Infinity` before the first. */
  since: number;
  /** What the activity alone says, with no hold: where a change to or from work is noticed. */
  raw: FaceExpression;
  /** When the activity started saying it, or `null` before it said anything. */
  rawSince: number | null;
  /** The turn a failure belongs to: `sorry` stays while the turn is this one. */
  sorryTurn: number | null;
  /** Work ended and `done` has not been shown yet. */
  doneOwed: boolean;
  /** `done` is on until this time. */
  doneUntil: number | null;
}

export const INITIAL_FACE: FaceState = {
  expression: 'idle',
  since: Number.NEGATIVE_INFINITY,
  raw: 'idle',
  rawSince: null,
  sorryTurn: null,
  doneOwed: false,
  doneUntil: null,
};

export interface FaceInputs {
  activity: ActivityState;
  /** The person is typing into this chat's composer. */
  listening?: boolean;
  /** The page's clock. */
  now: number;
}

/** The expression the activity alone calls for. */
export function expressionOf(activity: Activity, listening = false): FaceExpression {
  switch (activity.kind) {
    case 'thinking':
      return 'thinking';
    case 'writing':
      return 'talking';
    case 'tool':
      return gestureOf(activity.connector, activity.tool);
    case 'browser': {
      const own = activity.tool != null ? gestureOf(activity.profile, activity.tool) : 'browsing';
      return own === 'secret' ? own : 'browsing';
    }
    case 'waiting':
      /* A question about a profile is the browser's password request; an approval or a handoff is not. */
      return activity.on === 'question' && activity.profile != null ? 'secret' : 'waiting';
    case 'failed':
      return 'sorry';
    default:
      return listening ? 'listening' : 'idle';
  }
}

export interface FaceStep {
  state: FaceState;
  /** Milliseconds from now until the face has to be evaluated again with no new input, or `null` when it does not. */
  wait: number | null;
}

const soonest = (wait: number | null, left: number) => (wait == null ? left : Math.min(wait, left));

/** The next state, and when to look again. The previous state is returned itself when nothing changed. */
export function reduceFace(previous: FaceState, inputs: FaceInputs): FaceStep {
  const { activity, now } = inputs;
  const base = expressionOf(activity.activity, inputs.listening);
  const rawSince = base === previous.raw && previous.rawSince != null ? previous.rawSince : now;

  let sorryTurn = previous.sorryTurn;
  if (activity.activity.kind === 'failed') {
    sorryTurn = activity.turn;
  } else if (sorryTurn != null && sorryTurn !== activity.turn) {
    sorryTurn = null;
  }

  let doneOwed = previous.doneOwed;
  let doneUntil = previous.doneUntil;
  if (sorryTurn != null) {
    doneOwed = false;
  } else if (AT_REST[base] === true) {
    if (AT_REST[previous.raw] !== true) {
      doneOwed = true;
    }
  } else {
    doneOwed = false;
    doneUntil = null;
  }

  let wait: number | null = null;
  let target: FaceExpression = base;
  if (sorryTurn != null) {
    target = 'sorry';
  } else if (doneOwed || (doneUntil != null && now < doneUntil)) {
    target = 'done';
  } else if (base === 'idle' || base === 'thinking' || base === 'working') {
    const long = base === 'idle' ? FACE_SLEEP_MS : FACE_LONG_WAIT_MS;
    const left = rawSince + long - now;
    if (left <= 0) {
      target = base === 'idle' ? 'asleep' : 'music';
    } else {
      wait = left;
    }
  }

  let { expression, since } = previous;
  if (target !== expression) {
    const left = since + FACE_MIN_HOLD_MS - now;
    if (left <= 0) {
      expression = target;
      since = now;
      if (target === 'done') {
        doneOwed = false;
        doneUntil = now + FACE_DONE_MS;
      }
    } else {
      wait = soonest(wait, left);
    }
  }
  if (expression === 'done' && doneUntil != null && doneUntil > now) {
    wait = soonest(wait, doneUntil - now);
  }

  if (
    expression === previous.expression &&
    since === previous.since &&
    base === previous.raw &&
    rawSince === previous.rawSince &&
    sorryTurn === previous.sorryTurn &&
    doneOwed === previous.doneOwed &&
    doneUntil === previous.doneUntil
  ) {
    return { state: previous, wait };
  }
  return {
    state: { expression, since, raw: base, rawSince, sorryTurn, doneOwed, doneUntil },
    wait,
  };
}

/**
 * The expression of a surface that is, by being there, a wait for the assistant (the working answer): the activity may not have
 * said so yet (the store is written a render after the answer starts), and a face at rest there would say "ready" over a wait,
 * so rest, listening and done read as `thinking`.
 */
export function atWork(expression: FaceExpression): FaceExpression {
  return AT_REST[expression] === true || expression === 'done' || expression === 'asleep'
    ? 'thinking'
    : expression;
}
