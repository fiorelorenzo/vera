// A chat's reply that ended (LOR-1861): the head says so when a turn is over (`api/server/services/tenantReplyNotify.js` in the
// fork), and this pushes it, one notification per chat (its own tag, so the next replaces it and opening the chat closes it).
// Who is told and when is the chat's presence routing (`push-routing.mjs`): nobody who is looking at Vera is pushed.
//
// The head says nothing of a turn that paused on a question (`chat-pause-route.mjs` announces it), was stopped by the person or was
// fired by a schedule (the routine notifier's). A turn that handed the chat's screen to the person and ends with it still theirs is
// announced by the handoff, so it is not announced twice here.
import { appPath } from "../../shared/push-path.mjs";
import { chatTag, isConversationId } from "../../shared/push-tags.mjs";
import { notificationsIn, TEXT_MAX } from "../notify/notifications.mjs";
import { firstLineOf } from "../routine-notify/result-line.mjs";

/**
 * @param {object} deps
 * @param {(payload: object, to: {userId: string}) => Promise<unknown>} deps.push - `pushToSubscribers`
 * @param {(conversationId: string, since: number) => boolean} deps.handedOver - a handoff asked since the turn started is open
 * @param {() => string} deps.locale
 * @param {(line: string) => void} [deps.log]
 */
export function createChatReplyRoute({ push, handedOver, locale, log = () => {} }) {
  async function ended(payload, caller) {
    const { conversationId, title, parts, failed = false, temporary = false, startedAt, language } = payload ?? {};
    if (!isConversationId(conversationId) || !caller?.userId) return { ok: false, reason: "malformed request" };
    if (!failed && handedOver(conversationId, Number(startedAt) || 0)) return { ok: true, pushed: false };
    const line = failed || !Array.isArray(parts) ? null : firstLineOf({ content: parts }, TEXT_MAX);
    /** The head's word for the person who asked, else the installation's tag (`it-IT`). */
    const words = notificationsIn(language || locale()).reply({ title, line, failed: failed === true, temporary: temporary === true });
    const message = { ...words, conversationId, path: appPath({ conversationId }), tag: chatTag(conversationId) };
    // Not awaited: the head does not wait for a push service.
    Promise.resolve()
      .then(() => push(message, { userId: caller.userId }))
      .catch((err) => log(`chat reply: push for ${conversationId.slice(0, 12)} failed (${err.message})`));
    return { ok: true, pushed: true };
  }

  return { ended };
}
