// What the head asks for a signed-in person (docs/develop/servers/code.md, "In the chat" and "The order of the queue"): the run a card draws live,
// its stop, the queue's page, the cards filed without asking and how they are told. The head says who (`email`); the key it shares with
// this service says it is the head.
import { cardRead } from "./about.mjs";
import { add } from "./outbox.mjs";
import { unmarked, waiting } from "./queue.mjs";
import { find } from "./status.mjs";

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {ReturnType<typeof import("./filed.mjs").createFiled>} deps.filed
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 * @param {(installation: string) => { describeCard: (id: string) => Promise<{ url: string }> }} [deps.tracker]
 * @param {(email: string) => boolean} [deps.administers] - whether this person may see everyone's queue and put anyone's card first.
 */
export function createHeadApi({ place, store, board, filed, tracker, owner, administers = () => false, now = Date.now }) {
  const run = (email, card) => find({ board: store.state, email, owner, card, now: now() });

  /**
   * The `[key, card]` this person may act on, by its identifier or the key the queue names it by. Two trackers may use one identifier: the
   * person's own is meant before anyone else's, which only who administers reaches.
   */
  const named = (email, card, cards) => {
    const wanted = card.toLowerCase();
    const matches = cards.filter(([key, held]) => key === card || (held.identifier ?? held.id).toLowerCase() === wanted);
    const who = email.toLowerCase();
    return matches.find(([, held]) => (held.person ?? owner)?.toLowerCase() === who) ?? (administers(email) ? matches[0] : undefined);
  };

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
     * Puts a waiting card before the others (`on`), or takes that back: for the person the card is of, and for who administers. One that
     * has started has no turn to move, and is said to have (409).
     */
    first({ email, card, on }) {
      if (typeof on !== "boolean" || typeof card !== "string") return [400, { error: "a card and `on` are required" }];
      const found = named(email, card, Object.entries(store.state.cards).filter(([, held]) => held.state !== "done"));
      if (!found) return [404, { error: "no such card" }];
      if (!waiting(found[1])) return [409, { error: "the card has started" }];
      board.first(found[0], on);
      return [200, { first: on }];
    },
    /**
     * The waiting cards in the order they are taken (`board.queue`) and those past the queue (`board.working`): the person's own, and
     * everyone's to who administers, which `all` says. `atOnce` counts everyone's runs, since the limit is theirs together.
     */
    queue({ email }) {
      const who = email.toLowerCase();
      const all = administers(email);
      const seen = ({ person }) => all || person?.toLowerCase() === who;
      return [200, { queue: board.queue().filter(seen), working: board.working().filter(seen), atOnce: board.atOnce(), all }];
    },
    /** The card's address in its tracker, asked of it when a person opens the card; none where it does not answer. */
    async link({ email, card }) {
      if (typeof card !== "string") return [400, { error: "a card is required" }];
      const found = named(email, card, Object.entries(store.state.cards));
      if (!found) return [404, { error: "no such card" }];
      const { url } = await cardRead(tracker, found[1]);
      return [200, url?.startsWith("https://") ? { url } : {}];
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
