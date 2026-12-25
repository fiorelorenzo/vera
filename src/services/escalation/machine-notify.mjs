// A connected machine's coding agent tells its person something: one push to their devices.
//
// The head's machine relay calls `/head/notify/machine` as the machine's person, after the machine's key was checked. Nothing is asked
// and nothing is kept. The words open with the machine's name, so they cannot pass for the assistant's own, and a tap opens an artifact or a chat of
// the app and nothing else.
import { machineRequester } from "./machine-handoff.mjs";

/** `done` and `problem` are pushed; `progress` asks nothing of the person, so it is taken without a push. */
export const CLASSES = Object.freeze(["progress", "done", "problem"]);
export const MAX_TITLE = 200;
export const MAX_PER_HOUR = 30;
const HOUR_MS = 60 * 60 * 1000;
/** The pages a machine's tap may open: an artifact or a chat, never with a query, which can type and send a message as the person. */
const LINK = /^\/(?:artifacts\/[a-z0-9][a-z0-9-]{1,62}|c\/[A-Za-z0-9-]{1,64})$/;
const MACHINE_NAME = 60;

const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });

/**
 * @param {object} deps
 * @param {(payload: object, opts: { userId: string }) => Promise<{ sent: number, reason?: string }>} deps.push
 * @param {() => ReturnType<typeof import("../notify/notifications.mjs").notificationsIn>} deps.words
 * @param {() => number} [deps.now]
 */
export function createMachineNotify({ push, words, now = Date.now }) {
  /** When each machine of each person sent, in the last hour. Memory only: a restart forgets it, which costs at most one hour's limit more. */
  const sentAt = new Map();

  /** `{ machine, name?, class?, title, link? }` from the relay, for `caller`. */
  async function send(payload, caller) {
    const { machine, name, title, link } = payload ?? {};
    const kind = payload?.class ?? "done";
    if (!machineRequester(machine)) return refuse(400, "invalid", "x-vera-machine is not a machine id");
    if (!caller.userId) return refuse(403, "forbidden", "this account has no user to tell");
    if (typeof title !== "string" || !title.trim() || title.trim().length > MAX_TITLE) return refuse(400, "invalid", `title is one line of up to ${MAX_TITLE} characters`);
    if (!CLASSES.includes(kind)) return refuse(400, "invalid", `class is one of ${CLASSES.join(", ")}`);
    if (link !== undefined && (typeof link !== "string" || !LINK.test(link))) return refuse(400, "invalid", "link is /artifacts/<id> or /c/<conversation id>, with nothing after it");
    // Taken and not pushed, so it takes nothing from the hour's limit.
    if (kind === "progress") return { status: 200, body: { ok: true, sent: 0 } };
    const key = `${caller.userId}/${machine}`;
    const at = now();
    const recent = (sentAt.get(key) ?? []).filter((sent) => sent > at - HOUR_MS);
    if (recent.length >= MAX_PER_HOUR) return refuse(429, "too-many", `this machine has sent ${MAX_PER_HOUR} notifications in the last hour`);
    // Counted before the push goes out, so calls made at once cannot all pass.
    sentAt.set(key, [...recent, at]);
    const who = typeof name === "string" && name.trim() && name.length <= MACHINE_NAME ? name.trim() : machine;
    const outcome = await push(
      { ...words().machineNews({ machine: who, problem: kind === "problem", title }), path: link ?? "/c/new", tag: `machine:${machine}:${at}-${recent.length}` },
      { userId: caller.userId },
    );
    if (!(outcome?.sent > 0)) return refuse(409, "no-device", outcome?.reason ?? "no device took the notification");
    return { status: 200, body: { ok: true, sent: outcome.sent } };
  }

  return { send };
}
