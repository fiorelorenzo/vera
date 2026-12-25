// What `code_status` answers: the cards delegated by one person, as they are now on the service's board, so that a chat says where the work stands from the service
// and not from memory. Read only, and one person's alone: a card nobody's name is on is the owner's.

import { ordered } from "./queue.mjs";

/** The finished cards told: the latest ones, of the month the board keeps them. */
const DONE_SHOWN = 10;
/** A run writes its question after reading the card, so it is passed on short and named as the run's words. */
const QUESTION_CHARS = 500;

const ORDER = ["waiting-for-you", "running", "delivering", "queued", "done"];

const asked = (card) => (card.ask && card.ask.answer === undefined ? card.ask.question : undefined);

function stateOf(card) {
  if (asked(card) !== undefined || card.state === "awaiting-owner" || (card.state === "delivering" && card.delivery?.question)) return "waiting-for-you";
  return card.state === "claimed" ? "running" : card.state;
}

/** Something to stop: a run, or a delivery that has not merged yet. */
const stoppable = (card) => card.state !== "done" && (card.state !== "delivering" || (card.delivery.step === "merge" && !card.delivery.merged && !card.delivery.stop));

/** One card of the person's by its identifier, finished long ago or not: `{ key, told }`, or null. */
export function find({ board, email, owner, card: wanted, now }) {
  const who = email.toLowerCase();
  const name = String(wanted ?? "").trim().toLowerCase();
  const found = Object.entries(board.cards).find(([, card]) => (card.identifier ?? card.id).toLowerCase() === name && (card.person ?? owner)?.toLowerCase() === who);
  if (!found) return null;
  const [key, card] = found;
  // What a stop is checked against: the delegation it was, and whether there is still something to stop.
  return { key, told: { ...told(card, now, board.reports), run: card.run, canStop: stoppable(card) } };
}

function told(card, at, reports) {
  const state = stateOf(card);
  const runner = card.claim?.runner ?? card.pinned;
  const machine = runner && (reports?.[runner]?.name ?? card.machine);
  const question = asked(card);
  return {
    card: card.identifier ?? card.id,
    ...(card.title ? { title: card.title } : {}),
    project: card.project,
    state,
    ...(runner ? { runner } : {}),
    ...(machine ? { machine } : {}),
    ...(question ? { runAsks: String(question).slice(0, QUESTION_CHARS) } : {}),
    ...(card.delivery ? { delivery: card.delivery.step, pullRequest: card.delivery.url } : {}),
    ...(card.delivery?.revert?.url ? { revert: card.delivery.revert.url } : {}),
    // What the check of the release last saw.
    ...(card.checked ? { checked: card.checked } : {}),
    ...(state === "queued" && card.notBefore > at ? { heldUntil: new Date(card.notBefore).toISOString(), heldFor: "a usage limit" } : {}),
    ...(state === "queued" && card.waits?.why ? { waits: card.waits.why } : {}),
    ...(state === "queued" && card.blockedBy?.length ? { blockedBy: card.blockedBy.map(({ identifier }) => identifier) } : {}),
    ...(state !== "done" && card.first ? { first: true } : {}),
    ...(state === "done" ? { finishedAt: new Date(card.doneAt).toISOString() } : {}),
  };
}

/**
 * @param {object} args
 * @param {{ cards: object }} args.board - the board's state (`store.state`)
 * @param {{ runners: object[], trackers: object[], error: string | null }} args.status - `service.status()`
 * @param {string} args.email - who asks
 * @param {string} [args.owner]
 * @param {string} [args.project] - one project of `code.projects`
 * @param {number} args.now
 * @param {(id: string, problem: string) => string} args.trackerDown - what to tell of a tracker that does not answer, and what to do.
 */
export function overview({ board, status, email, owner, project, now, trackerDown }) {
  const who = email.toLowerCase();
  const mine = (person) => (person ?? owner)?.toLowerCase() === who;
  // The queued cards are told in the order they are taken.
  const places = new Map(ordered(board.cards).map(({ key }, at) => [key, at]));
  const all = Object.entries(board.cards)
    .filter(([, card]) => mine(card.person) && (!project || card.project === project))
    .map(([key, card]) => [places.get(key) ?? 0, told(card, now, board.reports)])
    .sort(([at, a], [bt, b]) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || String(b.finishedAt ?? "").localeCompare(String(a.finishedAt ?? "")) || at - bt)
    .map(([, card]) => card);
  const done = all.filter((card) => card.state === "done");
  const cards = [...all.filter((card) => card.state !== "done"), ...done.slice(0, DONE_SHOWN)];
  /** A card is on its runner while claimed, a question out or not. */
  const load = (runner) => Object.values(board.cards).filter((card) => card.claim?.runner === runner && mine(card.person)).length;
  const problems = [
    ...(status.error ? [status.error] : []),
    ...status.trackers.filter((tracker) => !tracker.ok).map((tracker) => trackerDown(tracker.id, tracker.problem)),
  ];
  return {
    counts: Object.fromEntries(ORDER.map((state) => [state, all.filter((card) => card.state === state).length]).filter(([, count]) => count)),
    cards,
    runners: status.runners
      .filter((runner) => mine(runner.person) || cards.some((card) => card.runner === runner.id))
      .map(({ id, name, online, seenAt, canRun, reason }) => ({ runner: id, ...(name ? { name } : {}), online, seenAt, running: load(id), ...(canRun === false && reason ? { cannotRun: reason } : {}) })),
    ...(problems.length ? { problems } : {}),
  };
}
