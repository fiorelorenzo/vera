// Who an artifact is shared with, read the same way by every process that looks at a manifest: the artifacts
// service (`src/services/artifacts/store.mjs`) and the push watcher (`src/services/escalation/artifacts-watch.mjs`).
//
// The manifest's `share` is `{ everyone: boolean, users: string[], teams?: string[] }`, absent when the artifact is private. Only the
// service writes it, and only for the person the artifact belongs to (nothing writes `teams` yet: what is there is read and kept).
// Anything stored that is not that shape is read as "not shared", never trusted: a user id that does not match `USER_ID` and a team
// id that does not match `TEAM_ID` are dropped, the lists are cut at `SHARE_MAX_USERS` and `SHARE_MAX_TEAMS`.

/** A head user id as `identity.mjs` accepts one. */
export const USER_ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** The most people one artifact is shared with by name. */
export const SHARE_MAX_USERS = 50;
/** A team's id in the head's database. */
export const TEAM_ID = /^[0-9a-f]{24}$/;
/** The most teams one artifact is shared with. */
export const SHARE_MAX_TEAMS = 20;
/** The most readers whose first opening is recorded (`seenBy`). */
export const SEEN_BY_MAX = 100;

const listed = (stored, id, most) => [...new Set((Array.isArray(stored) ? stored : []).filter((value) => typeof value === "string" && id.test(value)))].slice(0, most);

/** The share of a stored manifest as `{ everyone, users, teams? }`, `teams` only where it names one, or null when it is private. */
export function readShare(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const users = listed(raw.users, USER_ID, SHARE_MAX_USERS);
  const teams = listed(raw.teams, TEAM_ID, SHARE_MAX_TEAMS);
  const everyone = raw.everyone === true;
  return everyone || users.length || teams.length ? { everyone, users, ...(teams.length ? { teams } : {}) } : null;
}

/** Whether a user id is among those `share` names (a caller with no id matches none). */
export const sharedWith = (share, userId) => typeof userId === "string" && userId !== "" && Boolean(share?.users?.includes(userId));

/** Whether `share` names one of the teams a caller is in (a caller with none, as every identity today, matches none). */
export const sharedWithTeam = (share, teams) => Array.isArray(teams) && Boolean(share?.teams?.some((id) => teams.includes(id)));
