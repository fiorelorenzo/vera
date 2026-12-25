// What the head asks for a signed-in person (docs/servers/code.md, "In the chat"): the run a card draws live, its stop, the cards filed
// without asking and how they are told. The head says who (`email`); the key it shares with this service says it is the head.
import { add } from "./outbox.mjs";
import { unmarked } from "./queue.mjs";
import { find } from "./status.mjs";

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {ReturnType<typeof import("./filed.mjs").createFiled>} deps.filed
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 * @param {(email: string) => boolean} [deps.administers] - whether this person may see everyone's queue and put anyone's card first.
 */
export function createHeadApi({ place, store, board, filed, owner, administers = () => false, now = Date.now }) {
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
      // Nothing was ever written on a ready card Vera had not started, so nothing is now; one being marked is told of the stop.
      const untouched = unmarked(held) && !held.marking;
      board.stop(key);
      if (!untouched) store.update((state) => add(state, { key: `${key}/${held.run}/stopped`, installation: held.installation, card: held.id, sessionId: held.sessionId, ...(held.sessionId ? { kind: "activity", content: { type: "response", body: place(held).stopped(email) } } : { kind: "comment", body: place(held).stopped(email) }) }, now()));
      return [200, run(email, card).told];
    },
    /**
     * Puts a waiting card before the others (`on`), or takes that back: for the person the card is of, and for who administers. `card` is
     * its identifier or the key the queue names it by.
     */
    first({ email, card, on }) {
      if (typeof on !== "boolean" || typeof card !== "string") return [400, { error: "a card and `on` are required" }];
      const wanted = card.toLowerCase();
      const named = Object.entries(store.state.cards).filter(([key, held]) => held.state !== "done" && (key === card || (held.identifier ?? held.id).toLowerCase() === wanted));
      // Two trackers may use one identifier: the person's own is meant before anyone else's.
      const who = email.toLowerCase();
      const found = named.find(([, held]) => (held.person ?? owner)?.toLowerCase() === who) ?? (administers(email) ? named[0] : undefined);
      if (!found) return [404, { error: "no such card" }];
      board.first(found[0], on);
      return [200, { first: on }];
    },
    /** The waiting cards in the order they are taken (`board.queue`): the person's own, and everyone's to who administers. */
    queue({ email }) {
      const who = email.toLowerCase();
      const all = administers(email);
      return [200, { queue: board.queue().filter(({ person }) => all || person?.toLowerCase() === who) }];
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
