/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * Which expression the root voice's face wears (LOR-1013), from what the assistant is doing (`ActivityState`, LOR-982). Pure, like
 * the activity model it reads: `reduceFace(previous, inputs, now)` is a function of its arguments, so a recorded turn can be
 * replayed and the answer does not depend on a clock or a timer. The hook that owns the timer is `useFaceExpression`.
 *
 * - The map: thinking and writing are `thinking`, a tool is `working`, a browser being driven is `browsing`, waiting for the person
 *   is `waiting`, running tasks are `working`, a failed turn is `sorry`, a person typing into an idle chat is `listening`, anything
 *   else rests as `idle`. When busy gives way to idle the face says `done` for a moment first.
 * - A minimum hold: an expression stays on for at least `FACE_MIN_HOLD_MS` before the next replaces it, and what it changes to is the
 *   newest state at that moment, so a fast run of tool calls shows the last of them and never a flicker.
 * - `sorry` stays until the next turn starts (the activity's turn counter moves), whatever else is going on in between.
 */
import type { Activity, ActivityState } from '~/hooks/Activity';
import type { FaceExpression } from './Face';

/** How long an expression stays before another may replace it. Long enough to read, short enough not to lag a tool call. */
export const FACE_MIN_HOLD_MS = 900;

/** How long `done` shows once the work is over, before the face rests. */
export const FACE_DONE_MS = 2200;

/** The expressions that mean the assistant is at work: leaving one of them for rest is a finished piece of work. */
const AT_WORK: Partial<Record<FaceExpression, true>> = {
  thinking: true,
  working: true,
  browsing: true,
  waiting: true,
};

export interface FaceState {
  /** What the face shows now. */
  expression: FaceExpression;
  /** When it started showing it, the page's clock; `-Infinity` before the first. */
  since: number;
  /** What the activity alone says, with no hold: where a change to or from work is noticed. */
  raw: FaceExpression;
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
    case 'writing':
      return 'thinking';
    case 'tool':
    case 'tasks':
      return 'working';
    case 'browser':
      return 'browsing';
    case 'waiting':
      return 'waiting';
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

/** The next state, and when to look again. The previous state is returned itself when nothing changed. */
export function reduceFace(previous: FaceState, inputs: FaceInputs): FaceStep {
  const { activity, now } = inputs;
  const base = expressionOf(activity.activity, inputs.listening);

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
  } else if (base === 'idle' || base === 'listening') {
    if (AT_WORK[previous.raw] === true) {
      doneOwed = true;
    }
  } else {
    doneOwed = false;
    doneUntil = null;
  }

  const doneOn = doneOwed || (doneUntil != null && now < doneUntil);
  let target: FaceExpression = base;
  if (sorryTurn != null) {
    target = 'sorry';
  } else if (doneOn) {
    target = 'done';
  }

  let { expression, since } = previous;
  let wait: number | null = null;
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
      wait = left;
    }
  }
  if (expression === 'done' && doneUntil != null && doneUntil > now) {
    const left = doneUntil - now;
    wait = wait == null ? left : Math.min(wait, left);
  }

  if (
    expression === previous.expression &&
    since === previous.since &&
    base === previous.raw &&
    sorryTurn === previous.sorryTurn &&
    doneOwed === previous.doneOwed &&
    doneUntil === previous.doneUntil
  ) {
    return { state: previous, wait };
  }
  return { state: { expression, since, raw: base, sorryTurn, doneOwed, doneUntil }, wait };
}

/**
 * The expression of a surface that is, by being there, a wait for the assistant (the working answer with nothing to show): the
 * activity may not have said so yet (the store is written a render after the answer starts), and a face at rest there would say
 * "ready" over a wait, so rest, listening and done read as `thinking`.
 */
export function atWork(expression: FaceExpression): FaceExpression {
  return expression === 'idle' || expression === 'listening' || expression === 'done'
    ? 'thinking'
    : expression;
}
