// What the head asks for a signed-in person (docs/servers/code.md, "In the chat"): the run a card draws live, its stop, the cards filed
// without asking and how they are told. The head says who (`email`); the key it shares with this service says it is the head.
import { add } from "./outbox.mjs";
import { find } from "./status.mjs";

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {ReturnType<typeof import("./filed.mjs").createFiled>} deps.filed
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 */
export function createHeadApi({ store, board, filed, strings, owner, now = Date.now }) {
  const run = (email, card) => find({ board: store.state, email, owner, card, now: now() });

  const OPS = {
    run: ({ email, card }) => {
      const found = run(email, card);
      return found ? [200, found.told] : [404, { error: "no such card" }];
    },
    /** Stops the run the person was looking at: one that has changed since is left alone and said to have. */
    stop({ email, card, run: seen }) {
      const found = run(email, card);
      if (!found) return [404, { error: "no such card" }];
      if (found.told.run !== seen || !found.told.canStop) return [409, found.told];
      const { key } = found;
      const held = store.state.cards[key];
      board.cancel(key);
      store.update((state) => add(state, { key: `${key}/${held.run}/stopped`, installation: held.installation, card: held.id, sessionId: held.sessionId, ...(held.sessionId ? { kind: "activity", content: { type: "response", body: strings.stopped(email) } } : { kind: "comment", body: strings.stopped(email) }) }, now()));
      return [200, run(email, card).told];
    },
    filed: ({ email }) => [200, filed.of(email)],
    dismiss: ({ email, id }) => (filed.dismiss(email, id), [200, filed.of(email)]),
    digest: ({ email, on, zone }) => (filed.digest(email, on, zone), [200, filed.of(email)]),
  };

  return {
    handle(op, body) {
      if (!Object.hasOwn(OPS, op)) return [404, { error: "not found" }];
      if (typeof body?.email !== "string" || !body.email) return [400, { error: "a person is required" }];
      return OPS[op](body);
    },
  };
}
