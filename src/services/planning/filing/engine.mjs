// The steps of a filing, the same for every tracker (docs/develop/servers/planning.md, "Filing"): the project, the milestones, the cards,
// the existing ones to update, the dependencies, the links, then everything read back. Each step writes down what it made, and
// before making anything looks for it by its marker, so that a crash or a retry at any point makes nothing twice. What was made
// gets a baseline when the run that made it ends: undoing and cleaning up touch only a card that still matches its own.
import { footer, holdsText, markedIds, markerOf, sameTitle, writable } from "./common.mjs";

/** How long after filing, or after a stopped filing's last write, what a plan made can be taken back. */
export const UNDO_MS = 86_400_000;
/** How far a tracker's clock may be from this one. */
const CLOCK_MS = 300_000;

const kept = ({ ref, key, url, id, nodeId }) => ({ ref, key, url, ...(id === undefined ? {} : { id }), ...(nodeId ? { nodeId } : {}) });
/** A card this run created keeps whom the tracker gave it to by itself, as a Jira project's default assignee. */
const createdCard = (made) => ({ ...kept(made), ...(made.created && made.assignee ? { assignee: made.assignee } : {}) });
const later = (at, than) => Boolean(than) && Date.parse(at) > Date.parse(than);
const createdSince = (entry, since) => Date.parse(entry.createdAt) >= since - CLOCK_MS;

/** Entries of a list by the card of this plan each is marked as. */
function byCard(planId, entries) {
  const found = new Map();
  for (const entry of entries) {
    for (const id of new Set(markedIds(planId, entry.body))) found.set(id, [...(found.get(id) ?? []), entry]);
  }
  return found;
}

/** The names a tracker calls this plan's cards by, and the existing ones it wrote on or linked to. */
function oursOf(filing) {
  const all = [...Object.values(filing.cards), ...Object.values(filing.updated), ...Object.values(filing.linked)];
  return new Set(all.flatMap((each) => [each?.ref, each?.id]).filter((name) => name !== undefined && name !== null));
}

/** Whether somebody else put something on a card: a person, their words, a comment or a link of their own. */
function theirsOn(planId, entry, card, ours, made) {
  if (entry.delegate || (entry.assignee && entry.assignee !== made?.assignee)) return "assigned";
  if (card && (!sameTitle(entry.title, card.title) || !holdsText(entry.body, card.body))) return "changed";
  if (entry.comments ? entry.comments.some((comment) => !comment.includes(planId)) : entry.commentCount > 0) return "changed";
  return (entry.related ?? []).some((name) => !ours.has(name)) ? "changed" : null;
}

/** Why a card stays when a filing is taken back, or null where nobody has had a hand on it since it was made. */
function reasonToKeep(planId, entry, baseline, card, ours, made) {
  const theirs = theirsOn(planId, entry, card, ours, made);
  if (theirs === "assigned") return theirs;
  if (!baseline) return "unsure";
  if (theirs || baseline.theirs || !entry.untouched || entry.state !== baseline.state || later(entry.updatedAt, baseline.at)) return "changed";
  return null;
}

const detailed = (adapter, entry) => (adapter.details ? adapter.details(entry) : entry);

/**
 * Writes the baseline of each card `ids` names from what was just read: how it stood when this run was done with it. A card
 * somebody had a hand on by then is theirs for good.
 */
async function takeBaselines({ adapter, context, cards, state, save }, found, ids) {
  const ours = oursOf(state());
  const taken = {};
  for (const id of ids) {
    const made = state().cards[id];
    const mine = found.get(id);
    let entry = mine?.find((each) => each.ref === made?.ref) ?? (made ? undefined : mine?.[0]);
    if (!entry) continue;
    entry = await detailed(adapter, entry);
    const card = cards.find((each) => each.id === id);
    /* A baseline is only the state the plan makes a card in: one somebody moved while it was filing is theirs. */
    taken[id] = theirsOn(context.planId, entry, card, ours, made) || !adapter.asMade(entry) ? { theirs: true } : { at: entry.updatedAt, state: entry.state };
  }
  await save((filing) => Object.assign((filing.baselines ??= {}), taken));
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
export async function fileCards(deps) {
  const { adapter, context, cards, updates, state, save, alive, now = Date.now } = deps;
  const { planId, tree, words } = context;
  const can = adapter.capabilities();
  const all = [...cards, ...updates];
  const linking = cards.filter((card) => card.overlaps?.choice === "link" && writable(card.overlaps, state().target));
  /** The cards this run made, or wrote on while nobody else had: their baseline is taken as it leaves them. */
  const touched = new Set();

  async function step(name, card, work) {
    try {
      await alive();
      return await work();
    } catch (error) {
      throw Object.assign(error, { step: name, ...(card ? { card } : {}) });
    }
  }
  const wrote = (apply) =>
    save((filing, proposal) => {
      filing.writtenAt = now();
      apply(filing, proposal);
    });

  const listed = () => adapter.list(state().container, state().startedAt).then((entries) => byCard(planId, entries));
  const milestoneOf = (card) => state().milestones[card.milestone]?.ref ?? null;
  const madeFor = (id) => state().cards[id] ?? (state().updated[id]?.missing ? undefined : state().updated[id]);

  const bodyOf = (card) =>
    [
      card.body,
      ...(!can.estimates && card.estimate != null ? [words.estimate(card.estimate)] : []),
      ...(!can.relations && linking.includes(card) ? [words.related(card.overlaps.url)] : []),
      "---",
      footer(context, card.id),
    ].join("\n\n");

  try {
    if (state().container === undefined) {
      const container = await step("project", null, () => adapter.container());
      await wrote((filing) => (filing.container = container));
    }

    for (const milestone of tree.milestones) {
      if (state().milestones[milestone.id] || !all.some((card) => card.milestone === milestone.id)) continue;
      const made = await step("milestone", null, () => adapter.milestone(milestone, state().container));
      await wrote((filing) => (filing.milestones[milestone.id] = made));
    }

    const found = await step("cards", null, listed);
    /* What somebody had a hand on since an earlier run is theirs, before this run writes on anything. */
    const moved = Object.entries(state().baselines ?? {}).filter(([id, baseline]) => {
      const entry = found.get(id)?.find((each) => each.ref === state().cards[id]?.ref);
      return !baseline.theirs && entry && reasonToKeep(planId, entry, baseline, cards.find((card) => card.id === id), oursOf(state()), state().cards[id]);
    });
    if (moved.length) await save((filing) => moved.forEach(([id]) => (filing.baselines[id] = { theirs: true })));
    const writingOn = (id) => state().baselines?.[id] && !state().baselines[id].theirs && touched.add(id);

    for (const card of cards) {
      if (state().cards[card.id]) continue;
      const made = await step("card", card.id, async () => {
        const mine = (found.get(card.id) ?? []).filter((entry) => createdSince(entry, state().startedAt));
        const there = mine.find((entry) => sameTitle(entry.title, card.title)) ?? mine[0];
        if (there) {
          await adapter.adopt?.(there);
          return there;
        }
        touched.add(card.id);
        return { ...(await adapter.create(card, { container: state().container, milestone: milestoneOf(card), body: bodyOf(card), marker: markerOf(planId, card.id) })), created: true };
      });
      await wrote((filing, proposal) => {
        filing.cards[card.id] = createdCard(made);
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
      await wrote((filing) => (filing.updated[card.id] = done));
    }

    for (const card of all) {
      const made = madeFor(card.id);
      const on = card.after.map(madeFor).filter(Boolean);
      if (!made || !on.length || state().deps[card.id]) continue;
      await step("dependencies", card.id, async () => {
        for (const id of [card.id, ...card.after]) writingOn(id);
        const entry = found.get(card.id)?.[0];
        if (can.dependencies) return adapter.depend(made, on, entry);
        /* Said on the card instead, once. */
        const marker = markerOf(planId, `_after-${card.id}`);
        const current = entry ?? (updates.includes(card) ? await adapter.other(card.overlaps) : null);
        if (!current?.comments?.some((comment) => comment.includes(marker))) {
          await adapter.comment(made, `${words.blockedBy(on.map((each) => each.key).join(", "))}\n\n[${words.planLink(context.title)}](${context.planUrl}#${marker})`);
        }
      });
      await wrote((filing) => (filing.deps[card.id] = true));
    }

    for (const card of linking) {
      if (!can.relations || state().linked[card.id] !== undefined) continue;
      const linked = await step("links", card.id, async () => {
        const other = await adapter.other(card.overlaps);
        if (!other) return false;
        writingOn(card.id);
        await adapter.relate(state().cards[card.id], other);
        return kept(other);
      });
      await wrote((filing) => (filing.linked[card.id] = linked));
    }

    const diff = [];
    await step("verify", null, async () => {
      const after = await listed();
      for (const card of cards) {
        const made = state().cards[card.id];
        const entries = after.get(card.id) ?? [];
        let entry = entries.find((each) => each.ref === made.ref);
        /* Made twice, as by a call that answered after its time was up: the copy this filing made and nobody touched is closed. */
        for (let extra of entries.filter((each) => each !== entry && each.open && sameTitle(each.title, card.title))) {
          extra = await detailed(adapter, extra);
          const ourCopy = createdSince(extra, state().startedAt) && adapter.asMade(extra) && !theirsOn(planId, extra, card, oursOf(state()), made);
          const closed = ourCopy && (await adapter.close(extra)) !== false;
          diff.push({ card: card.id, key: extra.key, what: closed ? "duplicate" : "copy" });
        }
        if (!entry) {
          diff.push({ card: card.id, key: made.key, what: "missing" });
          continue;
        }
        if (card.after.length) entry = await detailed(adapter, entry);
        const fields = [];
        if (!sameTitle(entry.title, card.title)) fields.push("title");
        if (!holdsText(entry.body, card.body)) fields.push("text");
        if (can.estimates && card.estimate != null && entry.estimate !== card.estimate) fields.push("estimate");
        if (milestoneOf(card) && entry.milestone !== milestoneOf(card)) fields.push("milestone");
        if (adapter.labelNames(card).some((name) => !entry.labels.includes(name))) fields.push("labels");
        if (can.dependencies && missing(entry.deps, card.after.map(madeFor))) fields.push("dependencies");
        const linked = state().linked[card.id];
        if (linked && missing(entry.related, [linked])) fields.push("link");
        if (fields.length) diff.push({ card: card.id, key: made.key, what: "differs", fields });
      }
      for (const card of updates) {
        const done = state().updated[card.id];
        const other = done.missing ? null : await adapter.other(card.overlaps);
        if (!other) {
          diff.push({ card: card.id, key: done.key, what: "missing" });
          continue;
        }
        const set = (names) => done.fields.some((name) => names.includes(name));
        const fields = [];
        if (!other.comments.some((comment) => markedIds(planId, comment).includes(card.id))) fields.push("comment");
        if (set(["labels"]) && adapter.labelNames(card).some((name) => !other.labels.includes(name))) fields.push("labels");
        if (set(["estimate"]) && other.estimate !== card.estimate) fields.push("estimate");
        if (set(["milestone", "parent"]) && other.milestone !== milestoneOf(card)) fields.push("milestone");
        if (can.dependencies && missing(other.deps, card.after.map(madeFor))) fields.push("dependencies");
        if (fields.length) diff.push({ card: card.id, key: done.key, what: "differs", fields });
      }
      for (const card of linking) if (state().linked[card.id] === false) diff.push({ card: card.id, key: card.overlaps.id, what: "missing" });
      await takeBaselines(deps, after, touched);
    });

    await save((filing) => {
      filing.diff = diff;
      filing.finishedAt = now();
      filing.undoUntil = now() + UNDO_MS;
    });
  } catch (error) {
    /* Where it stops, what it made so far gets its baseline too, the card whose creation may not have answered included. */
    if (error.step && state().container !== undefined) {
      if (error.step === "card") touched.add(error.card);
      if (touched.size) await listed().then((after) => takeBaselines(deps, after, touched)).catch(() => {});
    }
    throw error;
  }
}

/** Whether a link to one of `others` is not among the names a tracker read back; a tracker that reads none back says nothing. */
function missing(read, others) {
  return Boolean(read) && others.filter(Boolean).some((other) => !read.includes(other.ref) && !read.includes(other.id));
}

/**
 * Takes back what the filing made and nobody touched since: its cards closed, then its milestones and project where the
 * tracker finds nothing else in them. The rest is listed with why it stays.
 */
export async function undoCards({ adapter, context, cards, state, save, alive }) {
  const { planId, tree } = context;
  await alive();
  const filing = state();
  const found = byCard(planId, await adapter.list(filing.container, filing.startedAt));
  const ours = oursOf(filing);
  const stays = [];
  const closed = new Set(filing.undo.closed);
  for (const [id, made] of Object.entries(filing.cards)) {
    if (closed.has(made.key)) continue;
    await alive();
    const listed = found.get(id)?.find((each) => each.ref === made.ref);
    if (!listed) stays.push({ key: made.key, why: "gone" });
    else if (state().undo.closing === made.key && !listed.open) closed.add(made.key);
    else {
      const entry = await detailed(adapter, listed);
      const moved = filing.container && entry.container && entry.container !== filing.container.ref;
      const why = reasonToKeep(planId, entry, filing.baselines?.[id], cards.find((card) => card.id === id), ours, made) ?? (moved ? "changed" : null);
      if (why) stays.push({ key: made.key, why });
      else {
        await save((next) => (next.undo.closing = made.key));
        if ((await adapter.close(entry)) === false) stays.push({ key: made.key, why: "no_cancel" });
        else closed.add(made.key);
      }
    }
    await save((next) => (next.undo.closed = [...closed]));
  }
  for (const made of Object.values(filing.updated)) if (!made.missing) stays.push({ key: made.key, why: "updated" });

  /* Only what the filing created: a card it wrote on or linked to, moved in since, is somebody's to keep. */
  const names = new Set([...Object.values(filing.cards).flatMap((made) => [made.ref, made.id]), ...Object.values(filing.milestones).map((made) => made.ref)]);
  for (const [id, made] of Object.entries(filing.milestones)) {
    if (!made.made || !made.ref) continue;
    const title = tree.milestones.find((milestone) => milestone.id === id)?.title ?? id;
    const inside = cards.filter((card) => card.milestone === id && filing.cards[card.id]);
    await alive();
    const empty = inside.every((card) => closed.has(filing.cards[card.id].key)) && (await adapter.empty("milestone", made, { names, count: inside.length }));
    if (!empty || (await adapter.closeMilestone(made)) === false) stays.push({ key: title, why: "milestone" });
  }
  if (filing.container?.made) {
    await alive();
    const left = stays.some((each) => !["updated", "milestone"].includes(each.why));
    const empty = !left && (await adapter.empty("project", filing.container, { names, milestones: Object.values(filing.milestones).map((made) => made.ref) }));
    if (!empty || (await adapter.closeContainer(filing.container)) === false) stays.push({ key: tree.project.title, why: "project" });
  }
  await save((next) => {
    delete next.undo.closing;
    next.undo.kept = stays;
    next.undo.finishedAt = Date.now();
  });
}
