// A chat paused on a question of its own (a tool approval, inside a subagent too, or a question the voice asked) reaches the
// person's phone: the head says when it paused and when it was answered, this sends one push per pause and takes it down.
// The push path, the tag and the presence routing are those of a held browser action (`browser-gate-route.mjs`), and a pause
// over a browser call that route already announced is not announced again.
import { appPath } from "../../shared/push-path.mjs";
import { browserAskTag, isConversationId, isTag } from "../../shared/push-tags.mjs";

const TEXT = {
  en: { approval: "A chat is waiting for your approval. Tap to answer.", question: "A chat is waiting for your answer. Tap to answer." },
  it: { approval: "Una chat aspetta la tua approvazione. Tocca per rispondere.", question: "Una chat aspetta una tua risposta. Tocca per rispondere." },
};

/** How many announced pauses are remembered, so a repeated report does not push twice. */
const REMEMBERED = 1000;
const MAX_CALLS = 20;

/**
 * @param {object} deps
 * @param {(payload: object, to: {userId: string}) => Promise<unknown>} deps.push - `pushToSubscribers`
 * @param {(tags: string[], to: {userId: string}) => Promise<unknown>} deps.close - `closeNotifications`
 * @param {(toolUseId: string) => boolean} deps.announced - the browser gate already asked and pushed for this call
 * @param {() => string} deps.from - the push title
 * @param {() => string} deps.locale
 * @param {(line: string) => void} [deps.log]
 */
export function createChatPauseRoute({ push, close, announced, from, locale, log = () => {} }) {
  const pushed = new Set();

  /** The request's conversation and call ids, or null when any of them is not one. */
  function read(payload) {
    const { conversationId, toolUseIds } = payload ?? {};
    if (!isConversationId(conversationId) || !Array.isArray(toolUseIds)) return null;
    if (!toolUseIds.length || toolUseIds.length > MAX_CALLS) return null;
    if (!toolUseIds.every((id) => typeof id === "string" && isTag(browserAskTag(id)))) return null;
    return { conversationId, toolUseIds };
  }

  async function asked(payload, caller) {
    const pause = read(payload);
    const actionId = payload?.actionId;
    if (!pause || !caller?.userId || typeof actionId !== "string" || !actionId) return { ok: false, reason: "malformed request" };
    const { conversationId, toolUseIds } = pause;
    if (pushed.has(actionId) || toolUseIds.some(announced)) return { ok: true, pushed: false };
    pushed.add(actionId);
    if (pushed.size > REMEMBERED) pushed.delete(pushed.values().next().value);
    const text = (TEXT[locale()] ?? TEXT.en)[payload.kind === "question" ? "question" : "approval"];
    const message = { from: from(), text, conversationId, path: appPath({ conversationId }), tag: browserAskTag(toolUseIds[0]) };
    // Not awaited: the head does not wait for a push service.
    Promise.resolve()
      .then(() => push(message, { userId: caller.userId }))
      .catch((err) => log(`chat pause: push for ${conversationId.slice(0, 12)} failed (${err.message})`));
    return { ok: true, pushed: true };
  }

  async function answered(payload, caller) {
    const pause = read(payload);
    if (!pause || !caller?.userId) return { ok: false, reason: "malformed request" };
    Promise.resolve()
      .then(() => close(pause.toolUseIds.map(browserAskTag), { userId: caller.userId }))
      .catch((err) => log(`chat pause: closing the push of ${pause.conversationId.slice(0, 12)} failed (${err.message})`));
    return { ok: true };
  }

  return { asked, answered };
}
