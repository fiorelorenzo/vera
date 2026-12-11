/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What makes the head bring the browser panel forward by itself (LOR-985 to LOR-987), as a pure function of the activity
 * state. The decision row of 2026-12-01 (`docs/design/DECISIONS.md`, "How the browser panel opens and closes"):
 *
 *   - it opens on the first browser call of a turn, on that profile;
 *   - it comes forward for a pending browser approval or a handoff the person is asked to take, on that profile, with
 *     the question in view;
 *   - at the end of the turn it closes at once, unless something still drives a browser (someone other than this chat) or
 *     waits for the person (LOR-1158: there is no grace, no countdown and no pin);
 *   - a panel the person opened never closes by itself, and a close the person made during a turn holds until the next one.
 */
import type { ActivityFeed, ActivityState } from '~/hooks/Activity/activityModel';

/**
 * What the feed said, when the turn ended, of each profile the chat drove: when its tabs last moved (the service's clock),
 * `null` if they had not. The feed keeps a profile "busy" for a few seconds after its last move, which for these is the chat's
 * own work; only a move later than this is someone else's.
 */
export type TurnBaseline = ReadonlyMap<string, number | null>;

const changedAtOf = (feed: ActivityFeed | null, name: string): number | null =>
  feed?.profiles.find((profile) => profile.name === name)?.changedAt ?? null;

/** The baseline for a turn that just ended: the feed's `changedAt` of every profile the chat called. */
export function baselineOf(state: ActivityState, feed: ActivityFeed | null): TurnBaseline {
  return new Map(state.touched.map((name) => [name, changedAtOf(feed, name)]));
}

/** What the activity asks of the panel: which profile, and why. */
export interface AutoWant {
  profile: string;
  /** `driving`: the chat made its first call of the turn on it. `attention`: a question waits for the person there. */
  kind: 'driving' | 'attention';
  /** A handoff opens the profile's screen for the person to take; an approval opens the panel on its question. */
  control: boolean;
  /** What makes two wants the same ask: a question brings the panel forward once, however often it is rendered. */
  key: string | null;
}

/** The panel's ask, or `null`. A question outranks a drive, as it does in the activity state. */
export function wantOf(state: ActivityState): AutoWant | null {
  if (state.approvals.length > 0) {
    const profile = state.approvals[0];
    return { profile, kind: 'attention', control: false, key: `approval:${profile}` };
  }
  if (state.handoffs.length > 0) {
    const profile = state.handoffs[0];
    return { profile, kind: 'attention', control: true, key: `handoff:${profile}` };
  }
  const { activity } = state;
  if (activity.kind === 'browser' && activity.by === 'chat') {
    return { profile: activity.profile, kind: 'driving', control: false, key: null };
  }
  return null;
}

/**
 * The profiles somebody other than this chat drives: a driven profile the chat did not call in its last turn, or one of its
 * own whose tabs moved after the turn ended.
 */
export function drivenByOthers(
  state: ActivityState,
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
