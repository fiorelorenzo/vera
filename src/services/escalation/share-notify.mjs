// A person was added by name to a project or a shared chat: one push to their devices.
//
// The head calls `/head/notify/share` as the person who was added, once per new name. It carries who added them and the thing's
// name, and where a tap opens it: nothing of what is in it. A person is told of one thing once a day, however often they are
// added to it, and one sender's pushes are capped by the hour; past either nothing is pushed and nothing is said: the dot on the
// thing is there anyway. Nothing is asked, and only the limits are kept, in memory.

/** A project of the head, or a shared copy of a chat: never with a query. */
const LINK = /^\/(?:projects\/[0-9a-f]{24}|share\/[A-Za-z0-9_-]{1,64})$/;
const MAX_WORD = 200;
export const MAX_PER_HOUR = 30;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });
const word = (value) => typeof value === "string" && value.trim() !== "" && value.length <= MAX_WORD;

/**
 * @param {object} deps
 * @param {(payload: object, opts: { userId: string }) => Promise<{ sent?: number }>} deps.push
 * @param {() => ReturnType<typeof import("../notify/notifications.mjs").notificationsIn>} deps.words
 * @param {() => number} [deps.now]
 */
export function createShareNotify({ push, words, now = Date.now }) {
  /** When each person was last told of each thing, and when each sender's pushes of the last hour went. A restart forgets both. */
  const toldAt = new Map();
  const sentAt = new Map();

  /** Whether this push is within both limits; counted before it goes out, so calls made at once cannot all pass. */
  function within(sender, told) {
    const at = now();
    for (const [key, last] of toldAt) if (last <= at - DAY_MS) toldAt.delete(key);
    const recent = (sentAt.get(sender) ?? []).filter((sent) => sent > at - HOUR_MS);
    if (toldAt.has(told) || recent.length >= MAX_PER_HOUR) return false;
    toldAt.set(told, at);
    sentAt.set(sender, [...recent, at]);
    return true;
  }

  /** `{ from, by, name, path }` from the head (`from`: the sender's account id), for `caller`, the person added. */
  async function send(payload, caller) {
    const { from, by, name, path } = payload ?? {};
    if (!caller.userId) return refuse(403, "forbidden", "this account has no user to tell");
    if (!word(from) || !word(by) || !word(name)) return refuse(400, "invalid", `by and name are one line of up to ${MAX_WORD} characters`);
    if (typeof path !== "string" || !LINK.test(path)) return refuse(400, "invalid", "path is a project or a shared chat of the app");
    if (!within(from, `${caller.userId} ${path}`)) return { status: 200, body: { ok: true, sent: 0 } };
    const outcome = await push({ ...words().shared({ by, name }), path, tag: `share-${path.split("/").pop()}` }, { userId: caller.userId });
    return { status: 200, body: { ok: true, sent: outcome?.sent ?? 0 } };
  }

  return { send };
}
