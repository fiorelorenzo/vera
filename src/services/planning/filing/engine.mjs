// The steps of a filing, the same for every tracker (docs/servers/planning.md, "Filing"): the project, the milestones, the cards,
// the existing ones to update, the dependencies, the links, then everything read back. Each step writes down what it made, and
// before making anything looks for it by its marker, so that a crash or a retry at any point makes nothing twice.
import { footer, holdsText, markedIds, markerOf, sameTitle } from "./common.mjs";

/** How long after filing what a plan made can be taken back. */
export const UNDO_MS = 86_400_000;

const kept = ({ ref, key, url, id, nodeId }) => ({ ref, key, url, ...(id === undefined ? {} : { id }), ...(nodeId ? { nodeId } : {}) });
const later = (at, than) => Boolean(than) && Date.parse(at) > Date.parse(than);

/** Entries of a list by the card of this plan each is marked as. */
function byCard(planId, entries) {
  const found = new Map();
  for (const entry of entries) {
    for (const id of new Set(markedIds(planId, entry.body))) found.set(id, [...(found.get(id) ?? []), entry]);
  }
  return found;
}

/**
 * @param {object} deps
 * @param {object} deps.adapter - a tracker's (`linear.mjs`, `jira.mjs`, `github.mjs`), after its `inspect`.
 * @param {object} deps.context - `{ planId, tree, title, planUrl, words }`.
 * @param {object[]} deps.cards - the cards a yes creates, in order.
 * @param {object[]} deps.updates - the cards that update an existing one instead.
 * @param {() => object} deps.state - the plan's `filing` as it is now.
 * @param {(apply: (filing: object, proposal: object) => void) => Promise<void>} deps.save
 * @param {() => Promise<void>} deps.alive - before each step: throws where the plan may not go on.
 */
export async function fileCards({ adapter, context, cards, updates, state, save, alive, now = Date.now }) {
  const { planId, tree, words } = context;
  const can = adapter.capabilities();

  async function step(name, card, work) {
    try {
      await alive();
      return await work();
    } catch (error) {
      throw Object.assign(error, { step: name, ...(card ? { card } : {}) });
    }
  }

  if (state().container === undefined) {
    const container = await step("project", null, () => adapter.container());
    await save((filing) => (filing.container = container));
  }
  const container = state().container;

  const milestoneOf = (card) => state().milestones[card.milestone]?.ref ?? null;
  for (const milestone of tree.milestones) {
    if (state().milestones[milestone.id] || ![...cards, ...updates].some((card) => card.milestone === milestone.id)) continue;
    const made = await step("milestone", null, () => adapter.milestone(milestone, container));
    await save((filing) => (filing.milestones[milestone.id] = made));
  }

  const listed = () => adapter.list(container, state().startedAt).then((entries) => byCard(planId, entries));
  const found = await step("cards", null, listed);

  const bodyOf = (card) =>
    [
      card.body,
      ...(!can.estimates && card.estimate != null ? [words.estimate(card.estimate)] : []),
      ...(!can.relations && card.overlaps?.choice === "link" ? [words.related(card.overlaps.url)] : []),
      "---",
      footer(context, card.id),
    ].join("\n\n");

  for (const card of cards) {
    if (state().cards[card.id]) continue;
    const made = await step("card", card.id, async () => {
      const there = found.get(card.id)?.[0];
      if (!there) return adapter.create(card, { container, milestone: milestoneOf(card), body: bodyOf(card), marker: markerOf(planId, card.id) });
      await adapter.onBoard?.(there);
      return there;
    });
    await save((filing, proposal) => {
      filing.cards[card.id] = kept(made);
      proposal.created[card.id] = made.key;
    });
  }

  for (const card of updates) {
    if (state().updated[card.id]) continue;
    const done = await step("update", card.id, async () => {
      const other = await adapter.other(card.overlaps);
      if (!other) return { key: card.overlaps.id, missing: true };
      // The comment first, found again by its marker; setting a field twice changes nothing.
      if (!other.comments.some((comment) => markedIds(planId, comment).includes(card.id))) {
        await adapter.comment(other, [words.updateFrom(context.title), `**${card.title}**`, card.body, footer(context, card.id)].join("\n\n"));
      }
      const fields = await adapter.update(other, card, { milestone: milestoneOf(card) });
      return { ...kept(other), fields };
    });
    await save((filing) => (filing.updated[card.id] = done));
  }

  const madeFor = (id) => state().cards[id] ?? (state().updated[id]?.missing ? undefined : state().updated[id]);
  for (const card of [...cards, ...updates]) {
    const made = madeFor(card.id);
    const on = card.after.map(madeFor).filter(Boolean);
    if (!made || !on.length || state().deps[card.id]) continue;
    await step("dependencies", card.id, async () => {
      const entry = found.get(card.id)?.[0];
      if (can.dependencies) return adapter.depend(made, on, entry);
      /* Said on the card instead, once. */
      const marker = markerOf(planId, `_after-${card.id}`);
      const current = entry ?? (card.overlaps?.choice === "update" ? await adapter.other(card.overlaps) : null);
      if (!current?.comments?.some((comment) => comment.includes(marker))) {
        await adapter.comment(made, `${words.blockedBy(on.map((each) => each.key).join(", "))}\n\n[${words.planLink(context.title)}](${context.planUrl}#${marker})`);
      }
    });
    await save((filing) => (filing.deps[card.id] = true));
  }

  for (const card of cards) {
    if (card.overlaps?.choice !== "link" || !can.relations || state().linked[card.id] !== undefined) continue;
    const linked = await step("links", card.id, async () => {
      const other = await adapter.other(card.overlaps);
      if (other) await adapter.relate(state().cards[card.id], other);
      return Boolean(other);
    });
    await save((filing) => (filing.linked[card.id] = linked));
  }

  const diff = [];
  const updatedAt = {};
  await step("verify", null, async () => {
    const after = await listed();
    // An existing card the tracker did not give, as one of another tracker: nothing was written into it or linked to it.
    for (const card of [...cards, ...updates]) {
      if (state().updated[card.id]?.missing || state().linked[card.id] === false) diff.push({ card: card.id, key: card.overlaps.id, what: "missing" });
    }
    for (const card of cards) {
      const made = state().cards[card.id];
      const entries = after.get(card.id) ?? [];
      let entry = entries.find((each) => each.ref === made.ref);
      // Made twice, as by a call that answered after its time was up: the one not written down is closed.
      for (const extra of entries.filter((each) => each !== entry && each.open && sameTitle(each.title, card.title))) {
        await adapter.close(extra);
        diff.push({ card: card.id, key: extra.key, what: "duplicate" });
      }
      if (!entry) {
        diff.push({ card: card.id, key: made.key, what: "missing" });
        continue;
      }
      if (adapter.details && card.after.length) entry = await adapter.details(entry);
      const fields = [];
      if (!sameTitle(entry.title, card.title)) fields.push("title");
      if (!holdsText(entry.body, card.body)) fields.push("text");
      if (can.estimates && card.estimate != null && entry.estimate !== card.estimate) fields.push("estimate");
      if (milestoneOf(card) && entry.milestone !== milestoneOf(card)) fields.push("milestone");
      if (adapter.labelNames(card).some((name) => !entry.labels.includes(name))) fields.push("labels");
      const on = card.after.map(madeFor).filter(Boolean);
      if (can.dependencies && entry.deps && on.some((other) => !entry.deps.includes(other.ref) && !entry.deps.includes(other.id))) fields.push("dependencies");
      if (fields.length) diff.push({ card: card.id, key: made.key, what: "differs", fields });
      updatedAt[card.id] = entry.updatedAt;
    }
  });

  await save((filing) => {
    for (const [id, at] of Object.entries(updatedAt)) if (at) filing.cards[id].updatedAt = at;
    filing.diff = diff;
    filing.finishedAt = now();
    filing.undoUntil = now() + UNDO_MS;
  });
}

/** Whether somebody worked on a card since: its state, its words, a comment that is not the plan's, or a later change. */
function touched(planId, entry, made, card) {
  if (!entry.untouched || later(entry.updatedAt, made.updatedAt)) return true;
  if (card && (!sameTitle(entry.title, card.title) || !holdsText(entry.body, card.body))) return true;
  return entry.comments ? entry.comments.some((comment) => !comment.includes(planId)) : entry.commentCount > 0;
}

/**
 * Takes back what the filing made and nobody touched since: its cards closed, then its milestones and project where nothing
 * else is in them. The rest is listed with why it stays.
 */
export async function undoCards({ adapter, context, cards, state, save, alive }) {
  const { planId, tree } = context;
  await alive();
  const filing = state();
  const entries = await adapter.list(filing.container, filing.startedAt);
  const found = byCard(planId, entries);
  const stays = [];
  const closed = new Set(filing.undo.closed);
  for (const [id, made] of Object.entries(filing.cards)) {
    if (closed.has(made.key)) continue;
    await alive();
    const entry = found.get(id)?.find((each) => each.ref === made.ref);
    if (!entry) stays.push({ key: made.key, why: "gone" });
    else if (state().undo.closing === made.key && !entry.open) closed.add(made.key);
    else if (touched(planId, entry, made, cards.find((card) => card.id === id))) stays.push({ key: made.key, why: "changed" });
    else {
      await save((next) => (next.undo.closing = made.key));
      await adapter.close(entry);
      closed.add(made.key);
    }
    await save((next) => (next.undo.closed = [...closed]));
  }
  for (const made of Object.values(filing.updated)) if (!made.missing) stays.push({ key: made.key, why: "updated" });

  const ours = new Set(Object.values(filing.cards).map((made) => made.ref));
  for (const [id, made] of Object.entries(filing.milestones)) {
    if (!made.made || !made.ref) continue;
    const title = tree.milestones.find((milestone) => milestone.id === id)?.title ?? id;
    const held = cards.filter((card) => card.milestone === id).some((card) => !closed.has(filing.cards[card.id]?.key));
    const others = entries.some((entry) => entry.milestone === made.ref && !ours.has(entry.ref));
    if (held || others) stays.push({ key: title, why: "milestone" });
    else {
      await alive();
      await adapter.closeMilestone(made);
    }
  }
  if (filing.container?.made) {
    const others = entries.some((entry) => !ours.has(entry.ref) && entry.ref !== filing.container.ref && !Object.values(filing.milestones).some((made) => made.ref === entry.ref));
    if (stays.some((each) => each.why === "changed" || each.why === "gone") || others) stays.push({ key: tree.project.title, why: "project" });
    else {
      await alive();
      await adapter.closeContainer(filing.container);
    }
  }
  await save((next) => {
    delete next.undo.closing;
    next.undo.kept = stays;
    next.undo.finishedAt = Date.now();
  });
}
