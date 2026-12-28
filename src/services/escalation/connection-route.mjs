// A connected service whose sign-in ended (LOR-1862): the head says when one did and when it works again
// (`api/server/services/tenantSignInNotify.js` in the fork). The person it belongs to is told once, by a notification that opens their
// connections, and not again until it has worked again, which also takes the notification down. What was told is kept in a file, so a
// restart of either side tells nobody twice.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { connectionsPath, machinesPath, whoIsInPath } from "../../shared/push-path.mjs";
import { connectionTag, outsideTag } from "../../shared/push-tags.mjs";
import { notificationsIn } from "../notify/notifications.mjs";

const SERVER = /^[A-Za-z0-9_.-]{1,64}$/;
const OUTSIDE_KINDS = ["connected", "trying", "unusual", "ending", "machine"];

/**
 * @param {object} deps
 * @param {(payload: object, to: {userId: string}) => Promise<unknown>} deps.push - `pushToSubscribers`
 * @param {(tags: string[], to: {userId: string}) => Promise<unknown>} deps.close - `closeNotifications`
 * @param {() => string} deps.locale
 * @param {string} deps.statePath - where what was told is kept
 * @param {(line: string) => void} [deps.log]
 */
export function createConnectionRoute({ push, close, locale, statePath, log = () => {} }) {
  /** `<user id>|<server>` of each person already told. */
  const read = () => {
    try {
      return new Set(JSON.parse(readFileSync(statePath, "utf8")).told);
    } catch {
      return new Set();
    }
  };
  const write = (told) => {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(`${statePath}.tmp`, JSON.stringify({ told: [...told] }), { mode: 0o600 });
    renameSync(`${statePath}.tmp`, statePath);
  };

  async function signIn(payload, caller) {
    const { server, name, state, language } = payload ?? {};
    if (typeof server !== "string" || !SERVER.test(server) || !caller?.userId || !["ended", "restored"].includes(state)) return { ok: false, reason: "malformed request" };
    const told = read();
    const key = `${caller.userId}|${server}`;
    const to = { userId: caller.userId };
    if (state === "restored") {
      if (!told.delete(key)) return { ok: true, pushed: false };
      write(told);
      await close([connectionTag(server)], to);
      return { ok: true, pushed: false };
    }
    if (told.has(key)) return { ok: true, pushed: false };
    const words = notificationsIn(language || locale()).signedOut({ name: typeof name === "string" && name.trim() ? name : server });
    // Marked before the push, so two refusals at once make one notification; a push that fails is told at the next refusal.
    write(told.add(key));
    Promise.resolve()
      .then(() => push({ ...words, path: connectionsPath(server), tag: connectionTag(server) }, to))
      .catch((err) => {
        const now = read();
        now.delete(key);
        write(now);
        log(`connection: push for ${server} failed (${err.message})`);
      });
    return { ok: true, pushed: true };
  }

  /** A notice about an app outside Vera or a machine whose key ends (`api/server/services/outside/notices.js`): the head says it once, so it is pushed as it comes. */
  async function outside(payload, caller) {
    const { kind, name, id, language } = payload ?? {};
    if (!OUTSIDE_KINDS.includes(kind) || typeof name !== "string" || !name.trim() || typeof id !== "string" || !caller?.userId) return { ok: false, reason: "malformed request" };
    const words = notificationsIn(language || locale()).outside({ kind, app: name });
    await push({ ...words, path: kind === "machine" ? machinesPath() : whoIsInPath(), tag: outsideTag(kind, id) }, { userId: caller.userId });
    return { ok: true, pushed: true };
  }

  return { signIn, outside };
}
