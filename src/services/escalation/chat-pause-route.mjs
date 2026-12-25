// A chat paused on a question of its own (a tool approval, inside a subagent too, or a question the voice asked) reaches the
// person's phone: the head says when it paused and when it was answered, this sends one push per pause and takes it down.
// The push names the chat and says what is asked (`services/notify/notifications.mjs`), from the head's `title`, `what` or
// `question`; a temporary chat is named by none of them.
// The push path, the tag and the presence routing are those of a held browser action (`browser-gate-route.mjs`), and a pause
// over a browser call that route already announced is not announced again.
//
// A model's question is also a record (`shared/question.mjs`): a silent `ask` gate with its schema, resolved with the answer the
// chat resumed with. The pause stays the run's own, so a record that cannot be written changes nothing for the chat.
import { appPath } from "../../shared/push-path.mjs";
import { browserAskTag, isConversationId, isTag } from "../../shared/push-tags.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { checkContent, resolutionOf } from "../../shared/question.mjs";

/** How many announced pauses are remembered, so a repeated report does not push twice. */
const REMEMBERED = 1000;
const MAX_CALLS = 20;

/**
 * @param {object} deps
 * @param {(payload: object, to: {userId: string}) => Promise<unknown>} deps.push - `pushToSubscribers`
 * @param {(tags: string[], to: {userId: string}) => Promise<unknown>} deps.close - `closeNotifications`
 * @param {(toolUseId: string) => boolean} deps.announced - the browser gate already asked and pushed for this call
 * @param {() => string} deps.locale
 * @param {() => Pick<ReturnType<import("./gate-store.mjs").createGateBroker>, "create"|"list"|"resolve">} deps.gates
 * @param {(line: string) => void} [deps.log]
 */
export function createChatPauseRoute({ push, close, announced, locale, gates, log = () => {} }) {
  const pushed = new Set();

  const remember = (actionId) => {
    pushed.add(actionId);
    if (pushed.size > REMEMBERED) pushed.delete(pushed.values().next().value);
  };

  /** The request's conversation and call ids, or null when any of them is not one. */
  function read(payload) {
    const { conversationId, toolUseIds } = payload ?? {};
    if (!isConversationId(conversationId) || !Array.isArray(toolUseIds)) return null;
    if (!toolUseIds.length || toolUseIds.length > MAX_CALLS) return null;
    if (!toolUseIds.every((id) => typeof id === "string" && isTag(browserAskTag(id)))) return null;
    return { conversationId, toolUseIds };
  }

  const recordOf = async (actionId, userId) => {
    const { gates: open } = await gates().list({ kind: "ask", status: "pending", userId });
    return open.find((gate) => gate.form?.source === "model" && gate.form.actionId === actionId);
  };

  /** The record of a model's question, once per pause. */
  async function keep({ actionId, requestedSchema }, userId) {
    if (await recordOf(actionId, userId)) return;
    const question = Object.values(requestedSchema.properties).map((field) => field.title).join("\n").slice(0, 4000);
    await gates().create({ kind: "ask", question: question || "A question", userId, silent: true, form: { requestedSchema, source: "model", actionId } });
  }

  async function settle({ actionId, answer }, userId) {
    const gate = await recordOf(actionId, userId);
    if (!gate || answer.action !== "accept") return;
    const why = checkContent(gate.form.requestedSchema, answer.content);
    if (why !== null) throw new Error(why);
    await gates().resolve({ gateId: gate.id, resolution: resolutionOf(answer), answer });
  }

  /** Records are written in the order the head reported, so an answer cannot overtake its question. */
  let writing = Promise.resolve();
  const record = (write, payload, userId) => {
    writing = writing.then(() => write(payload, userId)).catch((err) => log(`chat pause: the question's record was not written (${err.message})`));
    return writing;
  };

  async function asked(payload, caller) {
    const pause = read(payload);
    const actionId = payload?.actionId;
    if (!pause || !caller?.userId || typeof actionId !== "string" || !actionId) return { ok: false, reason: "malformed request" };
    const { conversationId, toolUseIds } = pause;
    if (payload.requestedSchema?.properties) await record(keep, payload, caller.userId);
    if (pushed.has(actionId) || toolUseIds.some(announced)) return { ok: true, pushed: false };
    remember(actionId);
    /** The head's word for the person who asked, else the installation's tag (`it-IT`). */
    const say = notificationsIn(payload.language || locale());
    const { title, what, question, temporary = false } = payload;
    const words = payload.kind === "question" ? say.chatQuestion({ title, question, temporary: temporary === true }) : say.approval({ title, what, temporary: temporary === true });
    const message = { ...words, conversationId, path: appPath({ conversationId }), tag: browserAskTag(toolUseIds[0]) };
    // Not awaited: the head does not wait for a push service.
    Promise.resolve()
      .then(() => push(message, { userId: caller.userId }))
      .catch((err) => log(`chat pause: push for ${conversationId.slice(0, 12)} failed (${err.message})`));
    return { ok: true, pushed: true };
  }

  async function answered(payload, caller) {
    const pause = read(payload);
    if (!pause || !caller?.userId) return { ok: false, reason: "malformed request" };
    // The head may report the question after its answer (it waits for the card's words): an answered one is never pushed.
    if (typeof payload.actionId === "string" && payload.actionId) remember(payload.actionId);
    if (payload.answer && typeof payload.actionId === "string") await record(settle, payload, caller.userId);
    Promise.resolve()
      .then(() => close(pause.toolUseIds.map(browserAskTag), { userId: caller.userId }))
      .catch((err) => log(`chat pause: closing the push of ${pause.conversationId.slice(0, 12)} failed (${err.message})`));
    return { ok: true };
  }

  return { asked, answered };
}
