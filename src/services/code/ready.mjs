// The ready cards Vera takes by herself, where a project says `takeReady` (docs/develop/servers/code.md, "Ready cards"). A look reads each tracker's
// open cards in their first ready state in one batch and keeps the best of them in the queue, as if the installation's person had delegated
// them. Nothing is written on a card until a machine takes it. A card Vera is done with is held back until it is seen out of that state or
// delegated, so none is taken twice by itself; before she takes one, its tracker's history says whether she already had it there.
import { add } from "./outbox.mjs";
import { byLabel } from "./project-of.mjs";
import { blocked, holdBack, ordered, pendingReady } from "./queue.mjs";

/** How often a tracker is looked at, and how soon after one of its events says something moved. */
export const LOOK_MS = 2 * 60_000;
export const POKE_MS = 30_000;
/** The most cards of one project in the queue that Vera has not started. */
export const READY_MAX = 20;
/** A tracker's search may not show yet what was made or moved a moment ago: a card held back is not taken for gone this soon. */
export const SEARCH_LAG_MS = 5 * 60_000;

const same = (a, b) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

/**
 * @param {object} args
 * @param {object[]} args.installations - `code.installations`.
 * @param {object[]} args.projects - `code.projects`.
 * @param {(card: object) => ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} args.place - the sentences of a card's language.
 * @param {Pick<ReturnType<typeof import("./language.mjs").createLanguages>, "ensure">} args.languages
 */
export function createReady({ place, languages, store, board, tracker, installations, projects, owner, now = Date.now, log = () => {} }) {
  const taking = projects.filter((project) => project.takeReady);
  const installationOf = (id) => installations.find((each) => each.id === id);
  const kindOf = (installation) => installationOf(installation)?.tracker ?? "linear";

  /** Who a ready card is delegated by, and their account in the tracker: the owner where they may delegate, else the first who may. */
  function personOf(id) {
    const installation = installationOf(id);
    const kind = kindOf(id);
    const listed = installation?.delegators?.length ? installation.delegators : kind === "linear" ? [{ email: owner }] : [];
    const inVera = (each) => (each.person ?? each.email).toLowerCase();
    const found = listed.find((each) => same(inVera(each), owner)) ?? listed[0];
    return found ? { person: inVera(found), account: (kind === "jira" ? found.accountId : kind === "github" ? found.login : found.email).toLowerCase() } : null;
  }

  /** Whether the card is in the project's first ready state; undefined where what was read does not say. */
  function readyOf(project, fresh) {
    if (kindOf(project.installation) !== "github") return fresh.ready;
    return fresh.labels ? !fresh.closed && fresh.labels.some(({ name }) => same(name, project.readyLabel)) : undefined;
  }

  /**
   * The projects a card of this team (on GitHub, this repository) may be: a project with no team takes what no other names. With no team
   * said, `project`'s own team stands for it.
   */
  function candidates(installation, teamKey) {
    const own = projects.filter((project) => project.installation === installation);
    if (kindOf(installation) === "github") return own.filter((each) => each.repos.some(({ repo }) => same(repo, teamKey)));
    const teamed = own.filter((each) => same(each.team, teamKey));
    return teamed.length ? teamed : own.filter((each) => !each.team);
  }

  /** Whether the card, by what was read of it, is still this project's: its team, and the label where its team's projects are told apart by one. */
  function owns(project, fresh) {
    // An issue of GitHub is its repository's, which does not change.
    if (kindOf(project.installation) === "github") return true;
    const among = candidates(project.installation, fresh.teamKey ?? project.team);
    if (!among.some((each) => each.id === project.id)) return false;
    return !fresh.labels || byLabel(among, fresh.labels).project?.id === project.id;
  }

  /** What Vera needs of a card to take it, its state aside: open, nobody else's and no other agent's. `marking`: she started to mark it. */
  function free(project, fresh, marking) {
    const who = personOf(project.installation);
    return Boolean(who) && !fresh.closed && (marking || !fresh.delegated) && !fresh.otherDelegate && (fresh.assignees ?? []).every((each) => same(each, who.account)) && owns(project, fresh);
  }

  /**
   * What the tracker's history says for taking it: not a card Vera already had since it last became ready, and on GitHub one whose ready label
   * somebody who may delegate added, with nobody else's change of its words since. Anybody may open an issue on a public repository.
   */
  function approved(project, facts) {
    if (facts.takenBefore) return false;
    if (kindOf(project.installation) !== "github") return true;
    const { delegators = [] } = installationOf(project.installation);
    const mayGiveWork = (login) => delegators.some((each) => same(each.login, login));
    return mayGiveWork(facts.readyBy) && (facts.editedBy ?? []).every(mayGiveWork);
  }

  /** The project of `takeReady` a card of the search is of, or undefined. */
  function projectFor(installation, fresh) {
    const among = candidates(installation, fresh.teamKey);
    const project = kindOf(installation) === "github" ? among[0] : byLabel(among, fresh.labels).project;
    return project?.takeReady ? project : undefined;
  }

  /** The offers that stay in the queue: of each project the first few in the queue's order, the ones nothing blocks before the others. */
  function chosen(installation, offers) {
    const cards = Object.fromEntries(
      offers.map(({ key, project, fresh }) => {
        const held = store.state.cards[key];
        return [key, { ...fresh, project, installation, state: "queued", first: held?.first, blockedBy: fresh.blockedBy ?? held?.blockedBy }];
      }),
    );
    const sorted = ordered(cards).sort((a, b) => Number(blocked(a.card)) - Number(blocked(b.card)));
    const count = new Map();
    return new Set(
      sorted.flatMap(({ key, card }) => {
        const taken = count.get(card.project) ?? 0;
        if (taken >= READY_MAX) return [];
        count.set(card.project, taken + 1);
        return [key];
      }),
    );
  }

  async function lookAt(installation, own, person) {
    const { cards, complete } = await tracker(installation).readyCards(own);
    const found = new Map(cards.map((fresh) => [`${installation}:${fresh.id}`, fresh]));

    const looked = new Set(own.map(({ id }) => id));
    for (const [key, held] of Object.entries(store.state.held ?? {})) {
      if (!looked.has(held.project) || !key.startsWith(`${installation}:`)) continue;
      const fresh = found.get(key);
      if (fresh) seen(key, fresh);
      else if (complete && now() - held.at >= SEARCH_LAG_MS) release(key);
    }

    const offers = [];
    for (const [key, fresh] of found) {
      const known = store.state.cards[key];
      if (store.state.held?.[key] || (known && known.state !== "done" && !pendingReady(known))) continue;
      const project = projectFor(installation, fresh);
      // Half marked, its history is Vera's own writing; the approval of a GitHub issue is checked whatever she wrote.
      if (project && readyOf(project, fresh) === true && free(project, fresh, known?.marking) && approved(project, known?.marking ? { ...fresh, takenBefore: false } : fresh)) offers.push({ key, project: project.id, fresh });
    }
    const keep = chosen(installation, offers);
    for (const [key, card] of Object.entries(store.state.cards)) {
      if (card.installation === installation && pendingReady(card) && !keep.has(key) && (complete || found.has(key))) board.drop(key, found.get(key)?.delegated);
    }
    for (const { key, project, fresh } of offers) {
      if (!keep.has(key)) continue;
      if (pendingReady(store.state.cards[key])) board.learn(key, fresh);
      else board.offer({ installation, project, person, card: fresh });
    }
  }

  const release = (key) => store.update((state) => delete state.held[key]);

  /** A card held back that is seen out of its ready state is free to be taken when it comes back to it. */
  function seen(key, fresh) {
    const held = store.state.held?.[key];
    if (!held) return;
    const project = projects.find((each) => each.id === held.project);
    if (project && readyOf(project, fresh) === false) release(key);
  }

  // A state written before Vera took cards by herself says of no finished one that it is held back.
  const finished = Object.entries(store.state.cards).filter(([, card]) => card.state === "done");
  if (!store.state.held && finished.length) store.update((state) => finished.forEach(([key, card]) => holdBack(state, key, card.project, now())));
  // A switch turned off takes out what was not started; what is in hand stays.
  for (const [key, card] of Object.entries(store.state.cards)) {
    if (pendingReady(card) && !taking.some(({ id, installation }) => id === card.project && installation === card.installation)) board.drop(key);
  }

  /** When each installation was last looked at, until when one that refused is left alone, and which had an event since. */
  const lookedAt = new Map();
  const quiet = new Map();
  const poked = new Set();
  /** The look under way: the service's own pass and the runners asking share it. */
  let looking = null;
  /** The cards being marked now, and until when one whose delegation could not be given back is left. */
  const marking = new Set();
  const retryAt = new Map();

  async function lookAll() {
    for (const { id } of installations) {
      const own = taking.filter((project) => project.installation === id);
      const who = own.length ? personOf(id) : null;
      const at = now();
      if (!who || at < quiet.get(id) || at - (lookedAt.get(id) ?? -Infinity) < (poked.has(id) ? POKE_MS : LOOK_MS) || store.state.trackers[id]?.until > at) continue;
      if (!own.some((project) => board.roomFor({ project: project.id, person: who.person }))) continue;
      lookedAt.set(id, at);
      poked.delete(id);
      try {
        await lookAt(id, own, who.person);
      } catch (error) {
        if (error.kind === "rate-limited" && error.resetAt) quiet.set(id, error.resetAt);
        log({ level: "warn", msg: "ready cards not read", installation: id, error: error.message });
      }
    }
  }

  return {
    seen,

    /** An event of the tracker said something moved: the next look comes soon. */
    poke(installation) {
      if (taking.some((project) => project.installation === installation)) poked.add(installation);
    },

    /** Whether a queued card Vera has not started is still one to take, by what was just read of it. */
    keeps(card, fresh) {
      const project = taking.find((each) => each.id === card.project);
      return Boolean(project) && readyOf(project, fresh) !== false && free(project, fresh, card.marking);
    },

    /**
     * Marks a claimed card on its tracker as taken by Vera, and says so there. False where it is not to be taken after all: she had it
     * already, nobody who may delegate approved it, or it was stopped meanwhile.
     */
    async take(key) {
      const card = store.state.cards[key];
      const { installation, id } = card;
      const from = tracker(installation);
      const project = projects.find((each) => each.id === card.project);
      // Stopped, or taken back, since it was claimed.
      const gone = () => store.state.cards[key]?.state !== "claimed";
      marking.add(key);
      try {
        // A mark started earlier is finished: what its first half wrote is not somebody else's history. A GitHub issue's approval is
        // not of that writing, so it is checked again all the same.
        const started = Boolean(card.marking);
        if (!started || kindOf(installation) === "github") {
          const facts = await from.vet(id, project);
          if (gone()) return false;
          const takenBefore = !started && facts.takenBefore;
          if (!approved(project, { ...facts, takenBefore })) {
            if (takenBefore) store.update((state) => holdBack(state, key, project.id, now()));
            // What the first half of the mark wrote is taken back with it.
            if (started) {
              await from.giveBack(id, card.previous).catch((error) => {
                // A tracker that refuses for good has nothing to give back.
                if (error.kind !== "permanent") throw error;
              });
            }
            board.drop(key);
            return false;
          }
          if (facts.words) store.update((state) => Object.assign(state.cards[key], { words: facts.words, title: facts.words.title }));
        }
        // What is written on it is in its own language, decided now that something is to be.
        await languages.ensure(key);
        if (gone()) return false;
        store.update((state) => (state.cards[key].marking = true));
        let sessionId;
        let previous;
        try {
          ({ sessionId, previous } = await from.take(id));
        } catch (error) {
          // A clear refusal of the first write says nothing was written, so nothing is there to give back. Any other failure may have
          // left the card delegated, and so does one that says it wrote (`written`).
          if (!started && !error.written && ["permanent", "auth", "rate-limited"].includes(error.kind)) store.update((state) => delete state.cards[key]?.marking);
          throw error;
        }
        store.update((state) => {
          const marked = state.cards[key];
          // Stopped while it was being marked: `settle` gives it back.
          if (marked.state === "done") return Object.assign(marked, { sessionId: marked.sessionId ?? sessionId, previous });
          delete marked.marking;
          marked.marked = true;
          if (!sessionId || marked.state !== "claimed") return;
          marked.sessionId = sessionId;
          const { intake } = place(marked);
          const body = kindOf(installation) === "github" ? intake.github.taken : intake.taken;
          add(state, { key: `${key}/${marked.run}/taken`, installation, card: id, kind: "activity", sessionId, content: { type: "thought", body }, urgent: true }, now());
        });
        return true;
      } finally {
        marking.delete(key);
      }
    },

    /** A card stopped while it was being marked: the delegation is given back, and what the mark opened is closed. */
    async settle() {
      for (const [key, card] of Object.entries(store.state.cards)) {
        if (card.state !== "done" || !card.marking || marking.has(key) || retryAt.get(key) > now()) continue;
        const { installation, id, run, sessionId, previous } = card;
        try {
          await tracker(installation).giveBack(id, previous);
        } catch (error) {
          // A tracker that refuses for good has nothing left to give back.
          if (error.kind !== "permanent") {
            retryAt.set(key, now() + LOOK_MS);
            log({ level: "warn", msg: "delegation not given back", card: key, error: error.message });
            continue;
          }
        }
        store.update((state) => {
          delete state.cards[key].marking;
          const kind = kindOf(installation);
          // A client's card is told by its one status comment, a Linear session by its closing answer; a GitHub issue has the stop's comment.
          if (kind === "jira") add(state, { key: `${key}/${run}/given-back`, installation, card: id, kind: "comment", say: "stopped" }, now());
          else if (kind === "linear" && sessionId) add(state, { key: `${key}/${run}/given-back`, installation, card: id, kind: "activity", sessionId, content: { type: "response", body: place(state.cards[key]).intake.stopped } }, now());
        });
      }
    },

    /**
     * Looks at each tracker that is due, and only while a machine of the person has room for a card of a project that takes them: nothing is
     * asked otherwise.
     */
    look() {
      return (looking ??= lookAll().finally(() => (looking = null)));
    },
  };
}
