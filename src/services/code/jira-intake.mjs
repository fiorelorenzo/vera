// How a Jira card reaches Vera Code (docs/develop/servers/code.md, "Cards of Jira"): Jira is asked at intervals, so the installation needs no public address.
// Each poll reads the issues the service account has or had that changed since the last one, with an overlap, and what was already acted on is in the
// board's file, so neither two polls seeing one change nor a restart does anything twice. It also writes where each card stands, from the board.
import { MAX_RESOLUTION } from "../escalation/gate-store.mjs";
import { add } from "./outbox.mjs";
import { byLabel } from "./project-of.mjs";
import { pendingReady, unmarked } from "./queue.mjs";
import { mayAnswer, replyTo } from "./run-tools.mjs";

export const POLL_MS = 60_000;
/** Jira's search lags behind a change, and two clocks differ. */
export const OVERLAP_MS = 5 * 60_000;
/** A delegation is remembered this long after it was last seen. */
const KEPT_MS = 400 * 24 * 3600_000;

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("./board.mjs").createBoard>} deps.board
 * @param {(installation: string) => ReturnType<typeof import("./jira.mjs").createJira>} deps.tracker
 * @param {{ id: string, tracker?: string, delegators?: { accountId?: string, person?: string }[] }[]} deps.installations - all of them; the Jira ones are polled.
 * @param {{ id: string, installation: string, team?: string }[]} deps.projects
 * @param {Pick<ReturnType<typeof import("../escalation/gate-store.mjs").createGateBroker>, "resolve">} deps.questions
 * @param {(tell: "edited", title: string) => void} [deps.tellOwner]
 */
export function createJiraIntake({ languages, owner, store, board, tracker, installations, projects, questions, reply = async () => false, rework = async (key) => board.rework(key), tellOwner = () => {}, now = Date.now, log = () => {} }) {
  const sites = installations.filter((each) => each.tracker === "jira");
  const isJira = (id) => sites.some((each) => each.id === id);
  const jira = () => (store.state.jira ??= { polls: {}, cards: {} });
  const due = new Map();

  /** Owes the card its status, when it is not the one last said. `about` is what a sentence names (the labels, of a refusal). */
  function say(installation, card, phase, url, run, about, language) {
    const key = `${installation}:${card}`;
    const last = jira().cards[key];
    if (last?.phase === phase && last.url === url && last.run === run) return false;
    store.update((state) => {
      const n = (last?.n ?? 0) + 1;
      state.jira.cards[key] = { phase, url, run, n, at: now() };
      add(state, { key: `${key}/jira/${n}`, installation, card, kind: "comment", say: phase, url, about, ...(language ? { language } : {}), ephemeral: true }, now());
    });
    return true;
  }

  /** What a mention from somebody who may delegate does: the answer to the open question, or else an instruction. */
  async function mention(installation, issue, card, comment, person) {
    const key = `${installation.id}:${issue.id}`;
    const held = store.state.cards[key];
    // A mention written before the question is no answer to it.
    if (held?.ask && held.ask.answer === undefined && !(comment.at < held.ask.at)) {
      if (!mayAnswer(held.ask, person, owner)) return say(installation.id, issue.id, "askedOther", undefined, held.run);
      // Answered on the phone in the meantime, or otherwise refused: that answer stands.
      return questions.resolve({ gateId: held.ask.gate, resolution: replyTo(held.ask, comment.text).slice(0, MAX_RESOLUTION) }).catch((error) => log({ level: "warn", msg: "jira answer not taken", card: key, error: error.message }));
    }
    // A card whose pull request waits goes on with the words, on its branch.
    if (held?.pr && (await reply(key, comment.id, comment.text))) return;
    // With a run in hand, the run reads the comment with the card (`describeCard`).
    if (held && held.state !== "done") return;
    delegate(installation, card, `jira-comment:${comment.id}`, person);
  }

  function delegate(installation, card, delivery, person) {
    // A card already in hand keeps its project, whatever its labels say now.
    const held = store.state.cards[`${installation.id}:${card.id}`];
    const { project, refused, labels } =
      held && held.state !== "done" && !pendingReady(held) ? { project: projects.find((each) => each.id === held.project) } : byLabel(projects.filter((each) => each.installation === installation.id && each.team?.toLowerCase() === card.team.toLowerCase()), card.labels);
    // Said before the card is on the board, or instead of putting it there: in the language of its words.
    const spoken = languages.from(project?.id, card.words);
    if (refused) return say(installation.id, card.id, refused, undefined, undefined, labels.join(", "), spoken.language);
    if (!project) return say(installation.id, card.id, "noProject", undefined, undefined, undefined, spoken.language);
    const named = project.states?.rework;
    const { queued } = board.enqueue({ installation: installation.id, project: project.id, delivery, person, ...spoken, card: { id: card.id, identifier: card.identifier, title: card.title, words: card.words, priority: card.priority, createdAt: card.createdAt, team: card.team, due: card.due, blockedBy: card.blockedBy } });
    // Delegated while already there: this delegation is the new start.
    if (named) board.seenInRework(`${installation.id}:${card.id}`, card.state.toLowerCase() === named.toLowerCase());
    if (queued) say(installation.id, card.id, "queued");
  }

  /** The words of a card in hand are its delegation's. A later change by a listed person counts; anybody else's is the owner's to hear of. */
  async function reword(installation, to, card, key) {
    const held = store.state.cards[key];
    const words = { ...held.words };
    for (const [part, field] of [["title", "summary"], ["description", "description"]]) {
      if (card.words[part] === words[part]) continue;
      const change = await to.changeOf(card.id, field);
      if (personOf(installation, change?.by)) words[part] = card.words[part];
      else if (change && !store.state.jira.polls[installation.id].edits[change.id]) {
        tellOwner("edited", card.title);
        store.update((state) => (state.jira.polls[installation.id].edits[change.id] = now()));
      }
    }
    if (words.title !== held.words.title || words.description !== held.words.description) board.reword(key, words);
  }

  const personOf = (installation, accountId) => installation.delegators?.find((each) => each.accountId === accountId)?.person?.toLowerCase() ?? null;

  async function handle(installation, to, issue, me, cutoff) {
    const card = to.cardOf(issue, me);
    const key = `${installation.id}:${issue.id}`;
    board.learn(key, card);
    let held = store.state.cards[key];
    const named = held && projects.find((each) => each.id === held.project)?.states?.rework;
    if (named) {
      const there = card.state.toLowerCase() === named.toLowerCase() && card.delegated && !card.closed;
      if (there && !held.inRework && personOf(installation, (await to.changeOf(card.id, "status"))?.by)) await rework(key);
      board.seenInRework(key, there);
      held = store.state.cards[key];
    }
    // Nothing of a ready card Vera has not started is on the site: `learn` keeps it or takes it out.
    if (held && held.state !== "done" && !unmarked(held)) {
      const moved = held.team !== undefined && held.team.toLowerCase() !== card.team.toLowerCase();
      const stopped = !card.delegated ? "unassigned" : moved ? "moved" : card.closed ? "closed" : null;
      // A card being delivered stays with the delivery, which reads it before it merges.
      if (stopped && board.cancel(key) === "cancelled") say(installation.id, issue.id, stopped);
      else if (!stopped && held.words) await reword(installation, to, card, key);
    }
    const { delegations } = store.state.jira.polls[installation.id];
    if (card.delegated && !card.closed) {
      const delegation = await to.delegationOf(issue);
      // The account's own assignment is a ready card being taken (`ready.mjs`), which asks nothing.
      if (delegations[issue.id]?.id !== delegation.id && delegation.by !== me) {
        const person = personOf(installation, delegation.by);
        if (person) delegate(installation, card, `jira:${delegation.id}`, person);
        else if (!held || held.state === "done") say(installation.id, issue.id, "notAllowed", undefined, undefined, undefined, languages.from(undefined, card.words).language);
      }
      store.update((state) => (state.jira.polls[installation.id].delegations[issue.id] = { id: delegation.id, at: now() }));
    }
    if (card.closed || !card.delegated) return;
    for (const comment of await to.mentions(issue.id)) {
      if (comment.at < cutoff || store.state.jira.polls[installation.id].comments[comment.id]) continue;
      const person = personOf(installation, comment.by);
      // A stranger's words do nothing at all.
      if (person && comment.text) await mention(installation, issue, card, comment, person);
      store.update((state) => (state.jira.polls[installation.id].comments[comment.id] = comment.at));
    }
  }

  async function poll(installation) {
    const { id } = installation;
    const to = tracker(id);
    const me = await to.me();
    const started = now();
    if (!jira().polls[id]) store.update((state) => (state.jira.polls[id] = { since: null, delegations: {}, comments: {}, edits: {} }));
    const { since } = store.state.jira.polls[id];
    const cutoff = (since ?? started) - OVERLAP_MS;
    // `was` takes in who has it now, and whoever it was taken from. The window is relative, so no time zone enters it.
    const jql = since === null ? "assignee = currentUser() AND statusCategory != Done ORDER BY updated ASC" : `assignee was currentUser() AND updated >= "-${Math.ceil((started - cutoff) / 60_000)}m" ORDER BY updated ASC`;
    const { issues, complete } = await to.search(jql);
    for (const issue of issues) {
      try {
        await handle(installation, to, issue, me, cutoff);
      } catch (error) {
        // What is wrong with one issue must not hold back the others; a site that does not answer is asked again for all.
        if (["rate-limited", "auth", "transient"].includes(error.kind)) throw error;
        log({ level: "warn", msg: "jira issue not handled", installation: id, card: issue.key, error: error.message });
      }
    }
    store.update((state) => {
      const kept = state.jira.polls[id];
      // With more than one go reads, the next starts from the last one read.
      kept.since = complete ? started : Date.parse(issues.at(-1).fields.updated);
      for (const [comment, at] of Object.entries(kept.comments)) if (at < cutoff) delete kept.comments[comment];
      for (const [change, at] of Object.entries(kept.edits)) if (started - at > KEPT_MS) delete kept.edits[change];
      for (const [issue, { at }] of Object.entries(kept.delegations)) if (started - at > KEPT_MS) delete kept.delegations[issue];
    });
  }

  return {
    /** Polls each site that is due. A site that refuses or limits is left until it says, its writes with it. */
    async poll() {
      for (const installation of sites) {
        const { id } = installation;
        if (due.get(id) > now() || store.state.trackers[id]?.until > now()) continue;
        due.set(id, now() + POLL_MS);
        try {
          await poll(installation);
        } catch (error) {
          log({ level: "warn", msg: "jira not polled", installation: id, error: error.message });
          if (error.kind === "rate-limited" || error.kind === "auth") store.update((state) => (state.trackers[id] = { problem: error.kind, until: error.resetAt ?? now() + POLL_MS, since: state.trackers[id]?.since ?? now(), error: error.message }));
        }
      }
    },

    /** Says where each Jira card of the board stands, and moves it by the project's transitions. */
    reconcile() {
      for (const [key, card] of Object.entries(store.state.cards)) {
        const { installation, id, run } = card;
        if (!isJira(installation) || unmarked(card)) continue;
        const last = jira().cards[key];
        const move = (to) => {
          const entry = `${key}/${run}/state/${to}`;
          if (!Object.hasOwn(store.state.sent, entry) && !store.state.outbox.some((each) => each.key === entry)) store.update((state) => add(state, { key: entry, installation, card: id, kind: "state", to }, now()));
        };
        if (card.state === "done") {
          // A delivery that ended: merged (the delivery owes the card its close), or left at its pull request.
          if (last?.phase !== "ready" || last.run !== run) continue;
          const close = `${key}/${run}/close`;
          say(installation, id, Object.hasOwn(store.state.sent, close) || store.state.outbox.some((each) => each.key === close) ? "merged" : "notMerged", last.url, run);
          continue;
        }
        if (card.state === "delivering") {
          const { url, merged, revert } = card.delivery;
          // `revert`: what was released did not pass its check (`delivery.mjs`).
          const phase = revert ? "problem" : merged ? "merged" : "ready";
          if (!say(installation, id, phase, url, run) || phase !== "ready") continue;
          store.update((state) => add(state, { key: `${key}/${run}/pr`, installation, card: id, kind: "link", url }, now()));
          move("review");
        } else if (card.state === "awaiting-owner" || (card.ask && card.ask.answer === undefined)) {
          // Who was told that the question is another's keeps reading so while it waits.
          if (last?.phase !== "askedOther" || last.run !== run) say(installation, id, "waiting");
        }
        else if (card.state === "claimed") {
          // One she took by herself says so, and how to take it back.
          say(installation, id, card.taken ? "taken" : "working");
          move("started");
        } else say(installation, id, "queued");
      }
      // Forgotten with its card, a while after.
      const old = Object.entries(store.state.jira?.cards ?? {}).filter(([key, { at }]) => !store.state.cards[key] && now() - at > KEPT_MS);
      if (old.length) store.update((state) => old.forEach(([key]) => delete state.jira.cards[key]));
    },
  };
}
