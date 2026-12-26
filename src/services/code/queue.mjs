// The order waiting cards are taken in (docs/develop/servers/code.md, "The order of the queue"): what a person put first, then priority, then due date,
// then the tracker's board, then age. It is computed at every choice from what the tracker last said of each card, and nothing of it is stored.

/** Linear's priority, which Jira's is told as: 1 is urgent, 4 is low, 0 is none, which goes last. */
const rankOf = (priority) => priority || 5;
export const waiting = (card) => card.state === "queued" || card.state === "awaiting-owner";
/** A card Vera took by herself that is not yet written on its tracker (`ready.mjs`). */
export const unmarked = (card) => Boolean(card?.taken) && !card.marked;
/** A ready card still waiting to be started: it is only in the queue, so it is taken out, or replaced by a delegation, without a word. */
export const pendingReady = (card) => card?.state === "queued" && unmarked(card);
/** A card Vera is done with is not taken again by herself until it is seen out of its ready state, or delegated (`ready.mjs`). */
export function holdBack(state, key, project, at) {
  (state.held ??= {})[key] = { project, at };
}
/** A card another one that is not finished stands before, as the tracker last said. */
export const blocked = (card) => Boolean(card.blockedBy?.length);

/** No due date goes after any. */
const byDue = (a, b) => (a ?? "9999").localeCompare(b ?? "9999");
const byAge = (a, b) => a.card.createdAt.localeCompare(b.card.createdAt) || a.key.localeCompare(b.key);
const byPosition = (a, b) => (a.card.position ?? Infinity) - (b.card.position ?? Infinity) || byAge(a, b);

/**
 * The waiting cards, the first to be taken first, as `{ key, card, rank, from }`: `rank` is the priority the card is ordered by, and `from`
 * names the card it has it from when it blocks a more important one.
 */
export function ordered(cards) {
  const entries = new Map();
  for (const [key, card] of Object.entries(cards)) if (waiting(card)) entries.set(key, { key, card, rank: rankOf(card.priority), from: null });
  // A blocker takes the priority of what waits for it, through chains. A rank only ever goes down, so a cycle of blockers ends.
  const raised = [...entries.values()];
  while (raised.length) {
    const held = raised.pop();
    for (const { id } of held.card.blockedBy ?? []) {
      const blocker = entries.get(`${held.card.installation}:${id}`);
      if (!blocker || blocker.rank <= held.rank) continue;
      blocker.rank = held.rank;
      blocker.from = held.from ?? held.card.identifier ?? held.card.id;
      raised.push(blocker);
    }
  }
  const list = [...entries.values()].sort((a, b) => (b.card.first ?? 0) - (a.card.first ?? 0) || a.rank - b.rank || byDue(a.card.due, b.card.due) || byAge(a, b));
  return onBoard(list);
}

/**
 * A position compares only between cards of one tracker and one priority of their own: among cards equal so far, those take the places
 * they hold by age in their board's order, and any other keeps its turn by age (a card raised by one it blocks, or another tracker's).
 */
function onBoard(list) {
  const places = new Map();
  for (const [at, { card, rank }] of list.entries()) {
    const group = `${card.first ?? 0}/${rank}/${card.due ?? ""}/${card.installation}/${rankOf(card.priority)}`;
    if (!places.has(group)) places.set(group, []);
    places.get(group).push(at);
  }
  const out = [...list];
  for (const at of places.values()) {
    if (at.length < 2) continue;
    const sorted = at.map((i) => list[i]).sort(byPosition);
    for (const [n, i] of at.entries()) out[i] = sorted[n];
  }
  return out;
}
