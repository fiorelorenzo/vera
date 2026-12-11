// Which users one notifier process speaks to, and how (LOR-637).
//
// One pass per inbox user, each with its own cursor and already-told set (`routine-notify.<userId>.json`), each reading only
// that user's schedules (`store.mjs` scopes by user) and each posting through that user's own sender and devices
// (`say({ userId })` resolves the sender and its token from the tenant). A user without a sender is refused when the passes
// are resolved, never skipped silently and never given another user's token.
import { join } from "node:path";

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

/** The sender of one pass: posts a message to `userId` alone, through that user's own sender. */
export function sendFor({ say, strings, tenant, userId }) {
  return ({ text, conversationId }) => say({ text, from: strings.from, conversationId, userId }, { tenant });
}
