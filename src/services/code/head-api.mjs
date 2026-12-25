// What the head asks for a signed-in person (docs/servers/code.md, "In the chat" and "The order of the queue"): the run a card draws live,
// its stop, the queue's page, the cards filed without asking and how they are told. The head says who (`email`); the key it shares with
// this service says it is the head. The planning service asks too, with the same key, to file the cards a person approved
// (`plan-beside`, `plan-card`; docs/servers/planning.md).
import { cardRead } from "./about.mjs";
import { add, idOf } from "./outbox.mjs";
import { cardLabels, isArea } from "./card-labels.mjs";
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
export function createHeadApi({ place, store, board, filed, tracker, projects = [], owner, administers = () => false, now = Date.now }) {
  const run = (email, card) => find({ board: store.state, email, owner, card, now: now() });

  /** The delegated card of this person's own that new cards are filed next to, by its identifier. */
  const besideOf = (email, beside) => {
    const wanted = typeof beside === "string" ? beside.trim().toLowerCase() : "";
    const who = email?.toLowerCase();
    return Object.values(store.state.cards).find((card) => wanted && (card.identifier ?? card.id).toLowerCase() === wanted && who && (card.person ?? owner)?.toLowerCase() === who);
  };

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
    /** Before a plan is put to its person: the card is theirs, and each new one would get an area where the team names them. */
    async "plan-beside"({ email, beside, cards }) {
      const found = besideOf(email, beside);
      if (!found) return [404, { error: "no such card of yours" }];
      try {
        const source = await tracker(found.installation).readSource(found.id);
        const areas = source.teamLabels.filter(isArea);
        const project = projects.find(({ id }) => id === found.project);
        // Refused now, with the names: after the yes there is nobody to ask.
        if (areas.length && !(Array.isArray(cards) ? cards : []).every((card) => cardLabels(source, project, card ?? {}).some(isArea)))
          return [422, { error: `Name in each card's \`area\` one of the team's area labels: ${areas.map((label) => label.name).join(", ")}.` }];
        return [200, {}];
      } catch (error) {
        return [502, { error: error.message }];
      }
    },
    /** One card of an approved plan. `key` names it for good: asked again after a lost answer, the tracker answers the card it made. */
    async "plan-card"({ email, beside, key, title, description, kind, area }) {
      const found = besideOf(email, beside);
      if (!found) return [404, { error: "no such card of yours" }];
      if (typeof key !== "string" || !/^plan-[0-9a-f]{16}\/\d{1,3}$/.test(key) || typeof title !== "string" || !title.trim()) return [400, { error: "a key and a title are required" }];
      const to = tracker(found.installation);
      try {
        const source = await to.readSource(found.id);
        const made = await to.createIssue({
          id: idOf(key),
          teamId: source.teamId,
          title: title.slice(0, 200),
          description: String(description ?? "").slice(0, 4000),
          priority: 3,
          labelIds: cardLabels(source, projects.find(({ id }) => id === found.project), { kind, area }).map((label) => label.id),
          ...(source.projectId ? { projectId: source.projectId } : {}),
          ...(source.milestoneId ? { projectMilestoneId: source.milestoneId } : {}),
        });
        return [200, { identifier: made.identifier }];
      } catch (error) {
        return [error.kind === "permanent" ? 422 : 502, { error: error.message }];
      }
    },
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
