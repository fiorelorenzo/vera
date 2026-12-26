// What one access of an app outside Vera saved into a person's archive, told by the tag the head puts on each of its memories
// (`access:<16 hex>`), and removing it (docs/develop/outside-doors.md, "Who is in"). Removing invalidates, never deletes, so what was
// removed can be put back.
//
// Every listing asks Hindsight for `all_strict` (`all` and `any` also answer every memory with no tag at all), and each item is then
// checked for the tag itself: nothing is changed that does not carry it. A memory the person confirmed, corrected or edited stays.
import { confirmedChecker } from "./conflicts.mjs";

export const ACCESS_TAG = /^access:[0-9a-f]{16}$/;
/** What the head starts the `document_id` of each of the access's saves with: how one still being extracted is told (`services/outside/functions.js`). */
export const documentPrefix = (tag) => `access-${tag.slice("access:".length)}-`;
const PAGE = 100;
const TYPES = ["world", "experience"];
export const REASON = "removed by the person: saved by an app outside Vera whose access they chose to forget";
/** How long a removal waits for saves still being extracted before it gives up; what is left can be removed again. */
export const REMOVAL_MS = 10 * 60 * 1000;

const listAll = async (call, path, query, key) => {
  const found = [];
  for (let offset = 0; ; offset += PAGE) {
    const items = (await call("GET", path, { query: { ...query, limit: PAGE, offset } }))?.[key] ?? [];
    found.push(...items);
    if (items.length < PAGE) return found;
  }
};

/** The facts of the access in one state, both types, and no other memory whatever the listing answers. */
const factsOf = async (call, tag, state) =>
  (await Promise.all(TYPES.map((type) => listAll(call, "/memories/list", { type, state, tags: tag, tags_match: "all_strict" }, "items")))).flat().filter((fact) => Array.isArray(fact.tags) && fact.tags.includes(tag));

/** The facts there that a removal takes: not one the person made theirs by confirming, correcting or editing it. */
async function removable({ store, call, bank, tag }) {
  const confirmed = confirmedChecker(store, bank);
  return (await factsOf(call, tag, "valid")).filter((fact) => !confirmed(fact) && !fact.edited_at);
}

/** The documents of the archive's saves still being extracted. */
export const pendingSaves = async (call) =>
  (await Promise.all(["pending", "processing"].map((status) => listAll(call, "/operations", { status, type: "retain" }, "operations")))).flat().map((operation) => operation.document_id ?? "");

/** Whether one of those is the access's; `pending` is read when the caller has not. */
async function saving({ call, tag, pending }) {
  const prefix = documentPrefix(tag);
  return (await (pending ?? pendingSaves(call))).some((document) => document.startsWith(prefix));
}

/** The removed facts that can be put back: the ones on the list that are still invalidated for this and nothing else since. */
async function restorable({ store, call, bank, tag }) {
  const ids = new Set(store.read(bank).forgotten?.[tag] ?? []);
  if (ids.size === 0) return [];
  return (await factsOf(call, tag, "invalidated")).filter((fact) => ids.has(fact.id) && fact.invalidation_reason === REASON);
}

/** `{ saved, removed, saving }`: the facts a removal would take, those removed that can be put back, and whether some are still being extracted. */
export async function remembered(args) {
  const [busy, saved, removed] = await Promise.all([saving(args), removable(args), restorable(args)]);
  return { saved: saved.length, removed: removed.length, saving: busy };
}

/**
 * Invalidates every fact of the access, those still being saved included: it goes on until nothing is left and nothing is on its way.
 * What Hindsight derived from them it drops itself. The ids are written down before anything is changed, so a removal that stops
 * halfway can be undone. `stopped()` is asked before every write: an archive erased or paused meanwhile is left alone.
 */
export async function forget({ store, call, bank, tag, now = Date.now, stopped = () => false, wait = () => new Promise((resolve) => setTimeout(resolve, 2000)) }) {
  const deadline = now() + REMOVAL_MS;
  for (;;) {
    /* Asked first: a save that finishes after this answer is still seen by the listing below. */
    const busy = await saving({ call, tag });
    const facts = await removable({ store, call, bank, tag });
    if (stopped() || (facts.length === 0 && !busy)) return;
    if (now() > deadline) throw new Error("the removal did not finish in time");
    if (facts.length > 0) {
      store.update(bank, (data) => {
        data.forgotten ??= {};
        data.forgotten[tag] = [...new Set([...(data.forgotten[tag] ?? []), ...facts.map((fact) => fact.id)])];
      }, new Date(now()));
      for (const { id } of facts) {
        if (stopped()) return;
        await call("PATCH", `/memories/${encodeURIComponent(id)}`, { body: { state: "invalidated", reason: REASON }, okStatuses: [404] });
      }
    } else {
      await wait();
    }
  }
}

/** Puts back what `forget` removed and leaves the list with what could not be. */
export async function restore({ store, call, bank, tag, now = Date.now, stopped = () => false }) {
  for (const { id } of await restorable({ store, call, bank, tag })) {
    if (stopped()) return;
    await call("PATCH", `/memories/${encodeURIComponent(id)}`, { body: { state: "valid", reason: "put back by the person" }, okStatuses: [404] });
  }
  if (stopped()) return;
  const left = (await restorable({ store, call, bank, tag })).map((fact) => fact.id);
  store.update(bank, (data) => {
    data.forgotten ??= {};
    if (left.length > 0) data.forgotten[tag] = left;
    else delete data.forgotten[tag];
  }, new Date(now()));
}
