// Who an artifact is shared with (LOR-759), read the same way by every process that looks at a manifest: the artifacts
// service (`src/services/artifacts/store.mjs`) and the push watcher (`src/services/escalation/artifacts-watch.mjs`).
//
// The manifest's `share` is `{ everyone: boolean, users: string[] }`, absent when the artifact is private. Only the
// service writes it, and only for the person the artifact belongs to. Anything stored that is not that shape is read as
// "not shared", never trusted: a user id that does not match `USER_ID` is dropped, the list is cut at `SHARE_MAX_USERS`.

/** A head user id as `identity.mjs` accepts one. */
export const USER_ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** The most people one artifact is shared with by name. */
export const SHARE_MAX_USERS = 50;
/** The most readers whose first opening is recorded (`seenBy`). */
export const SEEN_BY_MAX = 100;

/** The share of a stored manifest as `{ everyone, users }`, or null when it is private. */
export function readShare(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const users = [];
  if (Array.isArray(raw.users)) {
    for (const id of raw.users) {
      if (typeof id === "string" && USER_ID.test(id) && !users.includes(id)) users.push(id);
      if (users.length >= SHARE_MAX_USERS) break;
    }
  }
  const everyone = raw.everyone === true;
  return everyone || users.length ? { everyone, users } : null;
}

/** Whether a user id is among those `share` names (a caller with no id matches none). */
export const sharedWith = (share, userId) => typeof userId === "string" && userId !== "" && Boolean(share?.users?.includes(userId));
