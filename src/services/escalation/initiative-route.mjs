// A matter of Vera's rounds that cannot wait (LOR-1820): the head decides which one and when
// (`api/server/services/initiative/urgent.js` in the fork), and this words it and pushes it to the person's devices by the
// presence routing (`push-routing.mjs`). A hidden one says only that there is something.
import { matterPath } from "../../shared/push-path.mjs";
import { matterTag } from "../../shared/push-tags.mjs";
import { notificationsIn } from "../notify/notifications.mjs";

const KEY = /^[0-9a-f]{64}$/;

/**
 * @param {object} deps
 * @param {(payload: object, to: {userId: string}) => Promise<unknown>} deps.push - `pushToSubscribers`
 * @param {() => string} deps.locale
 */
export function createInitiativeRoute({ push, locale }) {
  async function urgent(payload, caller) {
    const { key, voice, title, hidden = false, deadline, timeZone, language } = payload ?? {};
    const at = new Date(deadline);
    if (!KEY.test(key ?? "") || typeof voice !== "string" || !caller?.userId || !Number.isFinite(at.getTime()) || (!hidden && !String(title ?? "").trim())) {
      return { ok: false, reason: "malformed request" };
    }
    const words = notificationsIn(language || locale()).urgent({ title: hidden ? null : title, deadline: at, timeZone, locale: language || locale() });
    // Awaited: the head remembers a push only once it left.
    await push({ ...words, path: matterPath(voice, key), tag: matterTag(key) }, { userId: caller.userId });
    return { ok: true };
  }

  return { urgent };
}
