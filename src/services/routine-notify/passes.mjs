// Which users one notifier process speaks to, and how.
//
// One pass per inbox sender user and per person who has a schedule, each with its own cursor and already-told set
// (`routine-notify.<userId>.json`), each reading only that user's schedules (`store.mjs` scopes by user) and each posting as
// that user and to their devices (`say({ userId })` uses their sender's token, else their notice token, never another's).
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { NO_DEVICE } from "../../shared/push-tags.mjs";
import { PUSH_REFUSED } from "./notify.mjs";

/** A user id goes into a file name: the head's ids are hex object ids; anything that is not plainly safe is refused. */
const FILE_SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * @param {{ tenant: any, stateDir: string, userId?: string|null, scheduled?: string[] }} args `userId` is `ROUTINE_NOTIFY_USER_ID`: when set, that user only.
 *   `scheduled` are the accounts that have a schedule (`scheduleOwners`, `store.mjs`).
 * @returns {{ ownerUserId: string, statePath: string }[]}
 */
export function resolvePasses({ tenant, stateDir, userId = null, scheduled = [] }) {
  const senders = tenant.inbox?.senders ?? [];
  if (senders.length === 0) throw new Error("the tenant has no inbox.senders, so there is no token to notify with");
  const users = [...new Set([...senders.map((s) => s.userId), ...scheduled])];
  if (userId && !users.includes(userId)) throw new Error(`ROUTINE_NOTIFY_USER_ID ${userId} matches no inbox.senders entry and nobody with a schedule, so there is nobody to tell`);
  return (userId ? [userId] : users).map((id) => {
    if (!FILE_SAFE_ID.test(id)) throw new Error(`inbox user id "${id}" cannot name a state file`);
    return { ownerUserId: id, statePath: join(stateDir, `routine-notify.${id}.json`) };
  });
}

/**
 * Removes the state of accounts that are gone (a person erased, `../../erasure`): each `routine-notify.<id>.json` whose account the head no longer
 * has. A person whose sender was only removed keeps theirs. `exists(ids)` answers which of those accounts the head still has.
 * @returns {Promise<Set<string>>} the accounts that are gone: they get no pass, which would write their state again
 */
export async function forgetGone({ stateDir, passes, exists }) {
  let names = [];
  try {
    names = readdirSync(stateDir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const kept = names.map((name) => /^routine-notify\.([A-Za-z0-9_-]{1,64})\.json$/.exec(name)?.[1]).filter(Boolean);
  const known = [...new Set([...passes.map((pass) => pass.ownerUserId), ...kept])];
  if (known.length === 0) return new Set();
  const there = new Set(await exists(known));
  const gone = new Set(known.filter((id) => !there.has(id)));
  for (const id of gone) rmSync(join(stateDir, `routine-notify.${id}.json`), { force: true });
  return gone;
}

/**
 * The sender of one pass: posts a message to `userId` alone, through that user's own sender; one with no `text` is pushed and not written. A notice that belongs to no conversation and has no device to
 * reach counts as handled: there is nowhere to put it, and the notices behind it must still go out. A push with nothing written that every device
 * refused throws `PUSH_REFUSED`, to be sent again.
 */
export function sendFor({ say, strings, tenant, userId, log = () => {} }) {
  return async ({ text, conversationId, notification }) => {
    try {
      const result = await say({ text, from: strings.from, conversationId, userId, notification, write: text != null }, { tenant });
      const push = result?.push;
      if (text == null && push?.sent === 0 && push.failed?.length) throw Object.assign(new Error(`the push was refused: ${push.failed.join(", ")}`), { code: PUSH_REFUSED });
      return result;
    } catch (error) {
      if (error?.code !== NO_DEVICE) throw error;
      log({ level: "warn", msg: "notice dropped: no conversation and no device to notify", user: userId, error: String(error.message) });
      return null;
    }
  };
}
