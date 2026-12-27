/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * What makes the head bring the browser panel forward by itself, as a pure function of the activity
 * state. The decision row of 2026-12-01 (`docs/develop/decisions.md`, "Browsers"):
 *
 *   - it opens on the first browser call of a turn, the voice's own or a helper's, on that profile;
 *   - it comes forward for a handoff the person is asked to take, on that profile; a yes is asked in the chat, and no
 *     approval opens it (decided by the owner, 26 December 2026);
 *   - at the end of the turn it closes at once, unless something still drives a browser (someone other than this chat) or
 *     waits for the person (there is no grace, no countdown and no pin);
 *   - a panel the person opened never closes by itself, and a close the person made during a turn holds until the next one.
 */
import { Constants } from 'librechat-data-provider';
import type { ActivityFeed, ActivityState } from '~/hooks/Activity/activityModel';

/**
 * One turn of one chat: `turn` counts from 0 in each conversation, so it says nothing without it. `run` is when its
 * generation started (this page's clock), which is all that a new chat keeps when it takes its id mid-turn.
 */
export interface TurnMark {
  conversationId: string;
  turn: number;
  run: number | null;
}

/** The last turn something was done in, by conversation. */
export type TurnMarks = Map<string, TurnMark>;

/** Whether `marks` already holds this turn, under its conversation or under the new chat it was before it had an id. */
export function marked(marks: ReadonlyMap<string, TurnMark>, now: TurnMark): boolean {
  const own = marks.get(now.conversationId);
  // Every new chat is `new` until it has an id: its turns are told apart by their run too.
  if (
    own != null &&
    own.turn === now.turn &&
    (now.conversationId !== Constants.NEW_CONVO || own.run === now.run)
  ) {
    return true;
  }
  const before = marks.get(Constants.NEW_CONVO);
  return now.conversationId !== Constants.NEW_CONVO && now.run != null && before?.run === now.run;
}

/**
 * What the feed said, when the turn ended, of each profile the chat drove: when its tabs last moved (the service's clock),
 * `null` if they had not. The feed keeps a profile "busy" for a few seconds after its last move, which for these is the chat's
 * own work; only a move later than this is someone else's.
 */
export type TurnBaseline = ReadonlyMap<string, number | null>;

const changedAtOf = (feed: ActivityFeed | null, name: string): number | null =>
  feed?.profiles.find((profile) => profile.name === name)?.changedAt ?? null;

/** The baseline for a turn that just ended: the feed's `changedAt` of every profile the chat called. */
export function baselineOf(
  state: Pick<ActivityState, 'touched'>,
  feed: ActivityFeed | null,
): TurnBaseline {
  return new Map(state.touched.map((name) => [name, changedAtOf(feed, name)]));
}

/** What the activity asks of the panel: which profile, and why. */
export interface AutoWant {
  profile: string;
  /** `driving`: this chat's turn is on it (`ActivityState.drives`). `attention`: the person is asked to take its screen. */
  kind: 'driving' | 'attention';
  /** A handoff opens the profile's screen for the person to take. */
  control: boolean;
  /** What makes two wants the same ask: a handoff brings the panel forward once, however often it is rendered. */
  key: string | null;
}

/** The screens the person is asked to take now, keyed as {@link wantOf} keys them. */
export function waitingKeys(state: ActivityState): Set<string> {
  return new Set(state.handoffs.map((profile) => `handoff:${profile}`));
}

/**
 * The panel's ask, or `null`. A yes is asked and answered in the chat, so a pending approval never brings the panel forward;
 * a handoff does, since the screen is in the panel. `seen` holds the handoffs that already brought it forward: a second one is
 * a new ask of its own, and the first is not asked again when another joins or leaves it.
 */
export function wantOf(
  state: ActivityState,
  seen: ReadonlySet<string> = new Set(),
): AutoWant | null {
  if (state.handoffs.length > 0) {
    const profile = state.handoffs.find((name) => !seen.has(`handoff:${name}`));
    return profile == null
      ? null
      : { profile, kind: 'attention', control: true, key: `handoff:${profile}` };
  }
  return state.drives == null
    ? null
    : { profile: state.drives, kind: 'driving', control: false, key: null };
}

/**
 * The profiles somebody other than this chat drives: a driven profile the chat did not call in its last turn, or one of its
 * own whose tabs moved after the turn ended.
 */
export function drivenByOthers(
  state: Pick<ActivityState, 'driven'>,
  feed: ActivityFeed | null,
  baseline: TurnBaseline,
): string[] {
  return state.driven.filter((name) => {
    if (!baseline.has(name)) {
      return true;
    }
    const before = baseline.get(name) ?? null;
    const now = changedAtOf(feed, name);
    return now != null && (before == null || now > before);
  });
}

/**
 * Whether the browser work is over: the turn ended and nothing but this chat's own last moves drives a browser, no approval
 * is pending and no handoff is held. The head closes what it opened at that moment.
 */
export function browserWorkOver(
  state: ActivityState,
  feed: ActivityFeed | null,
  baseline: TurnBaseline,
): boolean {
  return (
    !state.submitting &&
    state.approvals.length === 0 &&
    state.handoffs.length === 0 &&
    drivenByOthers(state, feed, baseline).length === 0
  );
}
