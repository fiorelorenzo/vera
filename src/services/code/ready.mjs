// The ready cards Vera takes by herself, where a project says `takeReady` (docs/servers/code.md, "Ready cards"). A look reads each tracker's
// open cards in their first ready state in one batch and keeps the best of them in the queue, as if the installation's person had delegated
// them. Nothing is written on a card until a machine takes it. A card Vera is done with is held back until it is seen out of that state or
// delegated, so none is taken twice by itself.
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
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} [args.strings]
 */
export function createReady({ store, board, tracker, installations, projects, owner, strings, now = Date.now, log = () => {} }) {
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

  /** Whether the labels still make it this project's card, where its team's projects are told apart by them. */
  const owns = (project, labels) => byLabel(projects.filter((each) => each.installation === project.installation && same(each.team, project.team)), labels).project?.id === project.id;

  /** What Vera needs of a card to take it, its state aside: open, nobody else's and no other agent's. `marking`: she started to mark it. */
  function free(project, fresh, marking) {
    const who = personOf(project.installation);
    return Boolean(who) && !fresh.closed && (marking || !fresh.delegated) && !fresh.otherDelegate && (fresh.assignees ?? []).every((each) => same(each, who.account)) && (kindOf(project.installation) === "github" || !fresh.labels || owns(project, fresh.labels));
  }

  /** The project of `takeReady` a card of the search is of, or undefined. */
  function projectFor(installation, fresh) {
    const own = projects.filter((project) => project.installation === installation);
    let project;
    if (kindOf(installation) === "github") project = own.find((each) => each.repos.some(({ repo }) => same(repo, fresh.teamKey)));
    else {
      const teamed = own.filter((each) => same(each.team, fresh.teamKey));
      project = byLabel(teamed.length ? teamed : own.filter((each) => !each.team), fresh.labels).project;
    }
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
      if (project && readyOf(project, fresh) === true && free(project, fresh, known?.marking)) offers.push({ key, project: project.id, fresh });
    }
    const keep = chosen(installation, offers);
    for (const [key, card] of Object.entries(store.state.cards)) {
      if (card.installation === installation && pendingReady(card) && !keep.has(key) && (complete || found.has(key))) board.drop(key);
    }
    for (const { key, project, fresh } of offers) {
      if (!keep.has(key)) continue;
      // A read before a choice keeps the words up to date; an issue of GitHub keeps those it was labelled with, since anybody may edit it.
      const { words, title, ...facts } = fresh;
      if (pendingReady(store.state.cards[key])) board.learn(key, kindOf(installation) === "github" ? facts : fresh);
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

    /**
     * Somebody who may not give work changed an issue's words. The ready label approved them as they were, so it is not taken until it is
     * labelled again: nothing is said on it.
     */
    edited(installation, cardId, labels) {
      const repo = cardId.slice(0, cardId.indexOf("#"));
      const project = taking.find((each) => each.installation === installation && each.repos.some((own) => same(own.repo, repo)) && labels.some((label) => same(label, each.readyLabel)));
      if (!project) return;
      const key = `${installation}:${cardId}`;
      if (pendingReady(store.state.cards[key])) board.drop(key);
      store.update((state) => holdBack(state, key, project.id, now()));
    },

    /** An event of the tracker said something moved: the next look comes soon. */
    poke(installation) {
      if (taking.some((project) => project.installation === installation)) poked.add(installation);
    },

    /** Whether a queued card Vera has not started is still one to take, by what was just read of it. */
    keeps(card, fresh) {
      const project = taking.find((each) => each.id === card.project);
      return Boolean(project) && readyOf(project, fresh) !== false && free(project, fresh, card.marking);
    },

    /** Marks a claimed card on its tracker as taken by Vera, and says so there. */
    async take(key) {
      const { installation, id } = store.state.cards[key];
      store.update((state) => (state.cards[key].marking = true));
      const { sessionId } = await tracker(installation).take(id);
      store.update((state) => {
        const card = state.cards[key];
        delete card.marking;
        card.marked = true;
        // Taken back while it was being marked: nothing is said of taking it.
        if (!sessionId || card.state !== "claimed") return;
        card.sessionId = sessionId;
        const body = kindOf(installation) === "github" ? strings.intake.github.taken : strings.intake.taken;
        add(state, { key: `${key}/${card.run}/taken`, installation, card: id, kind: "activity", sessionId, content: { type: "thought", body }, urgent: true }, now());
      });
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
