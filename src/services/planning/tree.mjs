// The proposal of a plan (docs/develop/servers/planning.md, "A proposal"): a tree of milestones and cards under stable ids. The voice
// writes it and redoes parts of it, the person edits it. What the person changed is theirs: a redo leaves it. Every change
// makes a new `version`, which is what a yes names, and stamps what the voice added or changed with it, so that the person is
// shown what moved since they last looked. Pure.
import { plainText } from "../../shared/question.mjs";
import { CARD_KINDS } from "../code/card-labels.mjs";
import { PlanError } from "./error.mjs";
import { writable } from "./filing/common.mjs";
import { UNDO_MS } from "./filing/engine.mjs";

export const TREE = Object.freeze({ cards: 100, milestones: 20, title: 200, body: 4000, estimate: 100, after: 20, leftOut: 30, leftOutText: 300, removed: 100 });
export const CHOICES = Object.freeze(["update", "link", "create"]);
const ID = /^[a-z][a-z0-9-]{0,23}$/;
/** How many problems of one call are told at once. */
const TOLD = 12;

const listOf = (value) => (Array.isArray(value) ? value : []);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Text for one field: null with a problem said when it is too long, so nothing is cut without the voice or the person knowing. */
function field(value, max, name, problems, { oneLine = true } = {}) {
  if (typeof value !== "string") {
    problems.push(`${name} is a text.`);
    return null;
  }
  const whole = value.trim();
  if (whole.length > max) {
    problems.push(`${name} is longer than ${max} characters: shorten it.`);
    return null;
  }
  return oneLine ? (plainText(whole, max) ?? "") : whole;
}

function estimateOf(value, name, problems) {
  if (value === null) return null;
  if (Number.isInteger(value) && value >= 0 && value <= TREE.estimate) return value;
  problems.push(`${name} is a whole number from 0 to ${TREE.estimate}, or null for none.`);
  return undefined;
}

function overlapsOf(value, name, problems) {
  if (value === null) return null;
  const id = plainText(value?.id, 60);
  const title = plainText(value?.title, TREE.title);
  const url = typeof value?.url === "string" ? value.url.trim() : "";
  const choice = value?.choice ?? "create";
  if (!id || !title || !/^https?:\/\/\S+$/.test(url) || url.length > 2000 || !CHOICES.includes(choice)) {
    problems.push(`${name} is { id, title, url, choice: ${CHOICES.join(" | ")}, why? } of the existing card, url an http address.`);
    return undefined;
  }
  const why = plainText(value?.why, 120);
  return { id, title, url, choice, ...(why ? { why } : {}) };
}

/** Why an id cannot be used, or null. */
const badId = (id) => (typeof id === "string" && ID.test(id) ? null : `"${String(id).slice(0, 40)}" is not an id: use a short one of yours such as c1 or m1 (lowercase letters, digits, dashes).`);

/** Puts `item` before `before` in `list`, or at its end. */
function place(list, item, before) {
  const at = before ? list.findIndex((each) => each.id === before) : -1;
  if (at === -1) list.push(item);
  else list.splice(at, 0, item);
}

/**
 * A proposal as 1.0.0-rc.90 wrote it, a flat list of `{ title, description, kind, area }` filed by place, read as the tree.
 * Each card keeps its place as `key`, the name the tracker was, or is, asked to create it under.
 */
export function fromFlat(proposal) {
  if (!proposal || proposal.version !== undefined) return proposal;
  const { cards, created = {}, ...rest } = proposal;
  return {
    ...rest,
    version: 1,
    project: null,
    milestones: [],
    cards: cards.map(({ description, kind, area, title }, index) => ({ id: `c${index + 1}`, key: String(index), milestone: null, title, body: description ?? "", kind: kind ?? "feature", ...(area ? { area } : {}), after: [], added: 1 })),
    leftOut: [],
    removed: [],
    seen: 0,
    created: Object.fromEntries(Object.entries(created).map(([index, identifier]) => [`c${Number(index) + 1}`, identifier])),
  };
}

/** The cards in the order they are read and filed: those of no milestone, then each milestone's, each group in its own order. */
export function ordered(proposal) {
  const groups = [null, ...proposal.milestones.map((milestone) => milestone.id)];
  return groups.flatMap((id) => proposal.cards.filter((card) => (card.milestone ?? null) === id));
}

/** The cards a yes creates: not dropped, and not one the person chose to write into the existing card instead, where it may be. */
export const toFile = (proposal) => ordered(proposal).filter((card) => !card.dropped && !(card.overlaps?.choice === "update" && writable(card.overlaps, proposal.target)));

/**
 * Where a filing stands, as the plan is shown: what was made, what is left, what differs from the plan when read back, why it
 * stopped and what was taken back. The tracker's ids of what was made are kept from nobody: they are what the person opens.
 */
function filingView(proposal) {
  const { filing } = proposal;
  if (!filing) return null;
  const { target, cards, updated, milestones, container, diff, failed, finishedAt, undoUntil, undo, page, record } = filing;
  const made = Object.fromEntries(Object.entries(cards).map(([id, { key, url }]) => [id, { key, ...(url ? { url } : {}) }]));
  return {
    target,
    total: { create: toFile(proposal).length, update: ordered(proposal).filter((card) => !card.dropped && card.overlaps?.choice === "update" && writable(card.overlaps, proposal.target)).length },
    ...(container?.made ? { project: { ...(container.url ? { url: container.url } : {}) } } : {}),
    milestones: Object.values(milestones).filter((each) => each.made).length,
    cards: made,
    updated: Object.fromEntries(Object.entries(updated).map(([id, { key, url, missing }]) => [id, { key, ...(url ? { url } : {}), ...(missing ? { missing } : {}) }])),
    diff,
    ...(failed ? { failed } : {}),
    ...(finishedAt ? { finishedAt, undoUntil } : failed && filing.writtenAt ? { undoUntil: filing.writtenAt + UNDO_MS } : {}),
    ...(page ? { page: page.path } : {}),
    ...(record ? { page: record } : {}),
    ...(undo ? { undo: { closed: undo.closed, kept: undo.kept ?? [], ...(undo.finishedAt ? { finishedAt: undo.finishedAt } : {}), ...(undo.failed ? { failed: undo.failed } : {}) } } : {}),
  };
}

/** A circle among `after`, as the ids that close it, or null. */
function circleOf(cards) {
  const after = new Map(cards.map((card) => [card.id, card.after]));
  const state = new Map();
  const path = [];
  const visit = (id) => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...path.slice(path.indexOf(id)), id];
    state.set(id, 1);
    path.push(id);
    for (const next of after.get(id) ?? []) {
      const found = visit(next);
      if (found) return found;
    }
    path.pop();
    state.set(id, 2);
    return null;
  };
  for (const id of after.keys()) {
    const found = visit(id);
    if (found) return found;
  }
  return null;
}

/**
 * The voice's whole proposal, or a part of one redone: what is named by an id it has is changed in the fields given, a new id
 * adds, `remove` takes away, and everything not named stays where it is. The person's own changes stay, and `kept` says which
 * the call would have changed. Answers `{ proposal, kept, changed }`, or throws saying what to correct.
 */
export function revise(previous, input, now) {
  const problems = [];
  const kept = new Map();
  const keep = (id, what) => kept.set(id, [...new Set([...(kept.get(id) ?? []), what])]);
  const next = previous
    ? structuredClone(previous)
    : { version: 0, title: "", project: null, milestones: [], cards: [], leftOut: [], removed: [], seen: 0 };
  const version = next.version + 1;
  const removedBefore = new Set(next.removed.map((each) => each.id));
  const touched = () => (next.touched = true);

  if (input.title !== undefined) {
    const title = field(input.title, TREE.title, "title", problems);
    if (title && title !== next.title) {
      next.title = title;
      touched();
    }
  }
  // Where the cards go is part of what a yes is given to.
  if (input.beside && input.beside !== next.beside) {
    if (previous) next.besideChanged = version;
    next.beside = input.beside;
    touched();
  }
  if (input.project !== undefined) {
    const title = field(input.project?.title, TREE.title, "project.title", problems);
    const project = title ? { title, new: input.project.new === true } : null;
    if (title === "") problems.push("project.title is empty.");
    if (project && !same(project, next.project)) {
      if (next.project) next.projectChanged = version;
      next.project = project;
      touched();
    }
  } else if (!previous) {
    problems.push("Name the project: project: { title, new }, new true when it does not exist yet.");
  }

  const milestones = new Map(next.milestones.map((each) => [each.id, each]));
  const cards = new Map(next.cards.map((each) => [each.id, each]));
  const named = new Set();
  const nameOnce = (id) => {
    if (named.has(id)) problems.push(`${id} is given twice.`);
    named.add(id);
  };

  for (const given of listOf(input.milestones)) {
    const wrong = badId(given?.id);
    if (wrong) {
      problems.push(wrong);
      continue;
    }
    const { id } = given;
    nameOnce(id);
    const title = given.title === undefined ? undefined : field(given.title, TREE.title, `${id}.title`, problems);
    let milestone = milestones.get(id);
    if (given.before !== undefined && !milestones.has(given.before)) problems.push(`${id}.before: there is no milestone ${String(given.before).slice(0, 40)} before this one in the list.`);
    if (!milestone) {
      if (cards.has(id) || removedBefore.has(id)) problems.push(`${id} is taken: give the milestone another id.`);
      if (!title) problems.push(`${id} is a new milestone: give it a title.`);
      milestone = { id, title: title ?? "", added: version };
      milestones.set(id, milestone);
      place(next.milestones, milestone, given.before);
      touched();
    } else if (title && title !== milestone.title) {
      milestone.title = title;
      milestone.changed = version;
      touched();
    }
  }

  const removing = new Set(listOf(input.remove).map(String));
  for (const id of removing) if (!cards.has(id) && !milestones.has(id)) problems.push(`remove: there is no ${id.slice(0, 40)}.`);

  for (const given of listOf(input.cards)) {
    const wrong = badId(given?.id);
    if (wrong) {
      problems.push(wrong);
      continue;
    }
    const { id } = given;
    nameOnce(id);
    if (removing.has(id)) problems.push(`${id} is both given and removed.`);
    const card = cards.get(id);
    if (!card) {
      if (milestones.has(id) || removedBefore.has(id)) problems.push(`${id} is taken${removedBefore.has(id) ? " by a card you removed" : ""}: give the card a new id.`);
      if (given.title === undefined || given.body === undefined || !given.kind) problems.push(`${id} is a new card: give title, body and kind.`);
    }
    const patch = {};
    if (given.title !== undefined) patch.title = field(given.title, TREE.title, `${id}.title`, problems);
    if (patch.title === "") problems.push(`${id}.title is empty.`);
    if (given.body !== undefined) patch.body = field(given.body, TREE.body, `${id}.body`, problems, { oneLine: false });
    if (given.estimate !== undefined) patch.estimate = estimateOf(given.estimate, `${id}.estimate`, problems);
    if (given.kind !== undefined) {
      if (!CARD_KINDS.includes(given.kind)) problems.push(`${id}.kind is one of ${CARD_KINDS.join(", ")}.`);
      else patch.kind = given.kind;
    }
    if (given.area !== undefined) patch.area = plainText(given.area, 60) ?? null;
    if (given.after !== undefined) {
      if (!Array.isArray(given.after) || given.after.length > TREE.after) problems.push(`${id}.after is a list of at most ${TREE.after} card ids.`);
      else patch.after = [...new Set(given.after.map(String))];
    }
    if (given.overlaps !== undefined) patch.overlaps = overlapsOf(given.overlaps, `${id}.overlaps`, problems);
    const milestone = given.milestone === undefined ? undefined : given.milestone === null || given.milestone === "" ? null : String(given.milestone);
    if (milestone && !milestones.has(milestone)) problems.push(`${id}.milestone: there is no milestone ${milestone.slice(0, 40)}. Give it in milestones.`);
    if (given.before !== undefined && !cards.has(given.before)) problems.push(`${id}.before: there is no card ${String(given.before).slice(0, 40)} before this one in the list.`);

    if (!card) {
      const added = { id, milestone: milestone ?? null, title: patch.title ?? "", body: patch.body ?? "", kind: patch.kind ?? "feature", after: patch.after ?? [], added: version };
      for (const name of ["estimate", "area", "overlaps"]) if (patch[name] !== undefined && patch[name] !== null) added[name] = patch[name];
      cards.set(id, added);
      place(next.cards, added, given.before);
      touched();
      continue;
    }
    const theirs = new Set(card.theirs);
    let shown = false;
    for (const [name, value] of Object.entries(patch)) {
      if (value === undefined || same(card[name] ?? null, value)) continue;
      // Their choice stands while it is about the same existing card.
      if (name === "overlaps" && theirs.has("choice") && value && value.url === card.overlaps?.url) {
        // What the board said of where that card is stays with it.
        const overlaps = value.id === card.overlaps.id ? { ...card.overlaps, ...value, ...(card.overlaps.cardId ? { title: card.overlaps.title } : {}), choice: card.overlaps.choice } : { ...value, choice: card.overlaps.choice };
        if (value.choice !== card.overlaps.choice) keep(id, "choice");
        if (!same(card.overlaps, overlaps)) {
          card.overlaps = overlaps;
          shown = true;
          touched();
        }
        continue;
      }
      if (theirs.has(name) || (name === "overlaps" && theirs.has("choice") && value === null)) {
        keep(id, name === "overlaps" ? "choice" : name);
        continue;
      }
      // Another card at another address: their pick was about the one it replaces.
      if (name === "overlaps" && theirs.delete("choice")) card.theirs = [...theirs];
      if (value === null) delete card[name];
      else card[name] = value;
      touched();
      // The kind and the area are not drawn: nothing to show the person.
      if (name !== "kind" && name !== "area") shown = true;
    }
    const to = milestone === undefined ? card.milestone : milestone;
    const moves = to !== card.milestone || (given.before !== undefined && given.before !== id);
    if (moves) {
      if (theirs.has("place")) keep(id, "place");
      else {
        const was = ordered(next).map((each) => each.id).join();
        card.milestone = to;
        next.cards.splice(next.cards.indexOf(card), 1);
        place(next.cards, card, given.before);
        if (ordered(next).map((each) => each.id).join() !== was) {
          shown = true;
          touched();
        }
      }
    }
    if (shown) card.changed = version;
  }

  for (const id of removing) {
    const card = cards.get(id);
    if (!card) continue;
    // What the person ticked or edited is theirs; a card left unticked because it was done already is not.
    if (card.theirs?.length) {
      keep(id, card.dropped ? "dropped" : "edited");
      continue;
    }
    cards.delete(id);
    next.cards.splice(next.cards.indexOf(card), 1);
    next.removed.push({ id, title: card.title, at: version });
    for (const other of next.cards) {
      if (!other.after.includes(id)) continue;
      other.after = other.after.filter((each) => each !== id);
      other.changed = version;
    }
    touched();
  }
  for (const id of removing) {
    const milestone = milestones.get(id);
    if (!milestone) continue;
    const inside = next.cards.filter((card) => card.milestone === id);
    // One the person put there keeps its milestone.
    if (inside.some((card) => card.theirs?.includes("place"))) {
      keep(id, "place");
      continue;
    }
    if (inside.length) {
      problems.push(`${id} still has ${inside.map((card) => card.id).join(", ")}: give them another milestone or remove them too.`);
      continue;
    }
    milestones.delete(id);
    next.milestones.splice(next.milestones.indexOf(milestone), 1);
    touched();
  }

  if (input.leftOut !== undefined) {
    if (!Array.isArray(input.leftOut) || input.leftOut.length > TREE.leftOut) problems.push(`leftOut is a list of at most ${TREE.leftOut} short lines.`);
    else {
      const leftOut = input.leftOut.map((each, index) => field(each, TREE.leftOutText, `leftOut[${index}]`, problems)).filter(Boolean);
      if (!same(leftOut, next.leftOut)) {
        if (previous) next.leftOutChanged = version;
        next.leftOut = leftOut;
        touched();
      }
    }
  }

  if (next.cards.length > TREE.cards) problems.push(`A plan proposes at most ${TREE.cards} cards, this would be ${next.cards.length}: merge some, or leave a part out and say so in leftOut.`);
  if (!next.cards.length && !problems.length) problems.push("A plan proposes at least one card.");
  if (next.milestones.length > TREE.milestones) problems.push(`A plan has at most ${TREE.milestones} milestones.`);
  for (const card of next.cards) {
    for (const id of card.after) {
      if (id === card.id) problems.push(`${card.id}.after names the card itself.`);
      else if (!cards.has(id)) problems.push(`${card.id}.after: there is no card ${id.slice(0, 40)}.`);
    }
  }
  const circle = problems.length ? null : circleOf(next.cards);
  if (circle) problems.push(`The cards wait for one another in a circle (${circle.join(" after ")}): break it in after.`);
  if (problems.length) {
    const more = problems.length > TOLD ? ` And ${problems.length - TOLD} more.` : "";
    throw new PlanError(`Nothing was changed. ${[...new Set(problems)].slice(0, TOLD).join(" ")}${more}`);
  }

  const changed = next.touched === true;
  delete next.touched;
  if (changed) {
    next.version = version;
    next.at = now;
    next.removed = next.removed.slice(-TREE.removed);
  }
  return { proposal: next, changed, kept: [...kept].map(([id, fields]) => ({ id, fields })) };
}

/**
 * One change by the person, on the newest tree. What it sets is theirs from now on. Changes `proposal` in place and answers
 * false when there is nothing to change.
 */
export function editTree(proposal, edit) {
  const card = proposal.cards.find((each) => each.id === edit?.card);
  if (!card) throw new PlanError("That card is no longer in the plan.", 409, "gone");
  if (proposal.created?.[card.id]) throw new PlanError("That card is already in the tracker.", 409, "closed");
  const theirs = new Set(card.theirs);
  const problems = [];
  let changed = false;
  const set = (name, value, mark = name) => {
    if (same(card[name] ?? null, value)) return;
    if (value === null || value === false) delete card[name];
    else card[name] = value;
    theirs.add(mark);
    changed = true;
  };

  if (edit.op === "drop") {
    set("dropped", edit.dropped === true ? true : null);
  } else if (edit.op === "card") {
    if (edit.title !== undefined) {
      const title = field(edit.title, TREE.title, "title", problems);
      if (title === "") problems.push("title is empty.");
      else if (title) set("title", title);
    }
    if (edit.body !== undefined) {
      const body = field(edit.body, TREE.body, "body", problems, { oneLine: false });
      if (body !== null) set("body", body);
    }
    if (edit.estimate !== undefined) {
      const estimate = estimateOf(edit.estimate, "estimate", problems);
      if (estimate !== undefined) set("estimate", estimate);
    }
  } else if (edit.op === "move") {
    const to = edit.milestone ?? null;
    if (to !== null && !proposal.milestones.some((milestone) => milestone.id === to)) throw new PlanError("That milestone is no longer in the plan.", 409, "gone");
    const before = edit.before ?? null;
    if (before !== null && (before === card.id || !proposal.cards.some((each) => each.id === before && (each.milestone ?? null) === to))) {
      throw new PlanError("The plan changed: look at it again.", 409, "gone");
    }
    const was = ordered(proposal).map((each) => each.id).join();
    const from = card.milestone ?? null;
    card.milestone = to;
    proposal.cards.splice(proposal.cards.indexOf(card), 1);
    place(proposal.cards, card, before);
    if (from !== to || ordered(proposal).map((each) => each.id).join() !== was) {
      theirs.add("place");
      changed = true;
    }
  } else if (edit.op === "choice") {
    if (!card.overlaps || !CHOICES.includes(edit.choice)) throw new PlanError("choice is update, link or create, on a card that overlaps another.");
    if (edit.choice !== "create" && proposal.target && !writable(card.overlaps, proposal.target)) {
      throw new PlanError("That card is not where this plan goes: it is left as it is.", 409, "elsewhere");
    }
    if (card.overlaps.choice !== edit.choice) set("overlaps", { ...card.overlaps, choice: edit.choice }, "choice");
  } else {
    throw new PlanError("op is drop, card, move or choice.");
  }
  if (problems.length) throw new PlanError(problems.join(" "));
  if (!changed) return false;
  card.theirs = [...theirs];
  proposal.version += 1;
  return true;
}

/** An existing card as its plan's person sees it: whether a yes may write on it, where the plan has a destination. */
const overlapView = ({ auto: _auto, ...overlaps }, target) => ({ ...overlaps, ...(target ? { writable: writable(overlaps, target) } : {}) });

/** A filing as somebody who is not the plan's person sees it: nothing of the cards that were on the board already. */
function shared(proposal, filing) {
  const theirs = new Set(proposal.cards.filter((card) => card.overlaps).map((card) => card.id));
  /* What a card to write on or link to was called, found or not. */
  const keys = new Set([...Object.values(filing.updated).map((each) => each.key), ...proposal.cards.flatMap((card) => (card.overlaps ? [card.overlaps.id] : []))]);
  const { like: _like, ...target } = filing.target;
  return {
    ...filing,
    target,
    updated: Object.fromEntries(Object.keys(filing.updated).map((id) => [id, { key: "" }])),
    diff: filing.diff.filter((each) => !theirs.has(each.card) || !keys.has(each.key)),
    ...(filing.undo ? { undo: { ...filing.undo, kept: filing.undo.kept.filter((each) => !keys.has(each.key)) } } : {}),
  };
}

/**
 * The proposal as it is shown. The person gets every field; a voice gets the bodies of the cards it names (`bodies`), since a
 * hundred bodies would fill its context.
 */
export function proposalView(proposal, { bodies, mine = true } = {}) {
  if (!proposal) return null;
  const { version, title, beside, besideChanged, project, projectChanged, milestones, leftOut, leftOutChanged, removed, seen, decision, refused, target, targetChanged, created = {} } = proposal;
  const made = filingView(proposal);
  const filing = made && !mine ? shared(proposal, made) : made;
  const { like, ...place } = target ?? {};
  return {
    version,
    title,
    ...(beside ? { beside } : {}),
    ...(besideChanged ? { besideChanged } : {}),
    ...(target ? { target: mine && like ? { ...place, like } : place } : {}),
    ...(targetChanged ? { targetChanged } : {}),
    ...(filing ? { filing } : {}),
    ...(project ? { project } : {}),
    ...(projectChanged ? { projectChanged } : {}),
    milestones,
    cards: ordered(proposal).map(({ body, key: _key, ...card }) => ({
      ...card,
      // The board was read as the plan's person: anybody else learns that there is such a card, nothing of it.
      ...(card.overlaps ? { overlaps: mine ? overlapView(card.overlaps, target) : { choice: card.overlaps.choice, private: true } } : {}),
      ...(bodies === undefined || bodies.includes(card.id) ? { body } : {}),
      ...(created[card.id] ? { created: created[card.id] } : {}),
    })),
    leftOut,
    ...(leftOutChanged ? { leftOutChanged } : {}),
    removed,
    seen,
    ...(decision ? { decision } : {}),
    ...(refused ? { refused } : {}),
  };
}
