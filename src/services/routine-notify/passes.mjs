// Which users one notifier process speaks to, and how.
//
// One pass per inbox user, each with its own cursor and already-told set (`routine-notify.<userId>.json`), each reading only
// that user's schedules (`store.mjs` scopes by user) and each posting through that user's own sender and devices
// (`say({ userId })` resolves the sender and its token from the tenant). A user without a sender is refused when the passes
// are resolved, never skipped silently and never given another user's token.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { NO_DEVICE } from "../../shared/push-tags.mjs";

/** A user id goes into a file name: the head's ids are hex object ids; anything that is not plainly safe is refused. */
const FILE_SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * @param {{ tenant: any, stateDir: string, userId?: string|null }} args `userId` is `ROUTINE_NOTIFY_USER_ID`: when set, that user only
 * @returns {{ ownerUserId: string, statePath: string }[]}
 */
export function resolvePasses({ tenant, stateDir, userId = null }) {
  const senders = tenant.inbox?.senders ?? [];
  if (senders.length === 0) throw new Error("the tenant has no inbox.senders, so there is no token to notify with");
  const users = [...new Set(senders.map((s) => s.userId))];
  if (userId && !users.includes(userId)) throw new Error(`ROUTINE_NOTIFY_USER_ID ${userId} matches no inbox.senders entry, so no token reaches that user`);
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
 * The sender of one pass: posts a message to `userId` alone, through that user's own sender. A notice that belongs to no conversation and has no device to
 * reach counts as handled: there is nowhere to put it, and the notices behind it must still go out.
 */
export function sendFor({ say, strings, tenant, userId, log = () => {} }) {
  return async ({ text, conversationId, notification }) => {
    try {
      return await say({ text, from: strings.from, conversationId, userId, notification }, { tenant });
    } catch (error) {
      if (error?.code !== NO_DEVICE) throw error;
      log({ level: "warn", msg: "notice dropped: no conversation and no device to notify", user: userId, error: String(error.message) });
      return null;
    }
  };
}
