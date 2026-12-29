// A person was added by name to a project or a shared chat: one push to their devices.
//
// The head calls `/head/notify/share` as the person who was added, once per new name. It carries who added them and the thing's
// name, and where a tap opens it: nothing of what is in it. Nothing is asked and nothing is kept.

/** A project of the head, or a shared copy of a chat: never with a query. */
const LINK = /^\/(?:projects\/[0-9a-f]{24}|share\/[A-Za-z0-9_-]{1,64})$/;
const MAX_WORD = 200;

const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });
const word = (value) => typeof value === "string" && value.trim() !== "" && value.length <= MAX_WORD;

/**
 * @param {object} deps
 * @param {(payload: object, opts: { userId: string }) => Promise<{ sent?: number }>} deps.push
 * @param {() => ReturnType<typeof import("../notify/notifications.mjs").notificationsIn>} deps.words
 */
export function createShareNotify({ push, words }) {
  /** `{ by, name, path }` from the head, for `caller`, the person added. */
  async function send(payload, caller) {
    const { by, name, path } = payload ?? {};
    if (!caller.userId) return refuse(403, "forbidden", "this account has no user to tell");
    if (!word(by) || !word(name)) return refuse(400, "invalid", `by and name are one line of up to ${MAX_WORD} characters`);
    if (typeof path !== "string" || !LINK.test(path)) return refuse(400, "invalid", "path is a project or a shared chat of the app");
    const outcome = await push({ ...words().shared({ by, name }), path, tag: `share-${path.split("/").pop()}` }, { userId: caller.userId });
    return { status: 200, body: { ok: true, sent: outcome?.sent ?? 0 } };
  }

  return { send };
}
