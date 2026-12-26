// A matter of Vera's rounds that cannot wait (LOR-1820): the head decides which one and when
// (`api/server/services/initiative/urgent.js` in the fork), and this words it and pushes it to all the person's devices at once.
// To who is in Vera now (the presence routing) nothing is sent and the answer says `waiting`: the head asks again at its next
// check, since a delayed second wave could not tell it whether it left. A hidden one says only that there is something.
import { matterPath } from "../../shared/push-path.mjs";
import { matterTag } from "../../shared/push-tags.mjs";
import { notificationsIn } from "../notify/notifications.mjs";

const KEY = /^[0-9a-f]{64}$/;

/**
 * @param {object} deps
 * @param {(payload: object, to: {userId: string}) => Promise<{ sent: number }>} deps.push - `pushToEveryDevice`
 * @param {(to: {userId: string}) => boolean} deps.looking - `isLooking`
 * @param {() => string} deps.locale
 */
export function createInitiativeRoute({ push, looking, locale }) {
  async function urgent(payload, caller) {
    const { key, voice, title, hidden = false, deadline, timeZone, language } = payload ?? {};
    const at = new Date(deadline);
    if (!KEY.test(key ?? "") || typeof voice !== "string" || !caller?.userId || !Number.isFinite(at.getTime()) || (!hidden && !String(title ?? "").trim())) {
      return { ok: false, reason: "malformed request" };
    }
    const words = notificationsIn(language || locale()).urgent({ title: hidden ? null : title, deadline: at, timeZone, locale: language || locale() });
    const to = { userId: caller.userId };
    if (looking(to)) return { ok: false, waiting: true, reason: "they are in Vera" };
    // Awaited: the head counts a push only once a device took it, and tries again what none did.
    const { sent } = await push({ ...words, path: matterPath(voice, key), tag: matterTag(key) }, to);
    return sent > 0 ? { ok: true } : { ok: false, reason: "no device took it" };
  }

  return { urgent };
}
