// A recall result that belongs to an open conflict is marked in code, by the gate, not by a prompt (decided 2026-12-19, docs/develop/decisions.md, "Memory and skills"): the
// voice that reads it asks the person the question the Memory page shows before it acts on the memory, and the answer closes the conflict for every voice and every
// machine of that person (`answer_memory_conflict`, `gate-tools.mjs`). On 18 December a voice recalled two memories that contradict each other, picked one and published.
//
// What a marked recall carries, besides its results: `open_conflicts`, one entry per open conflict (its id, both memories with their dates and tags, what each answer does,
// and the rewrite the cleanup proposed when it did), a `notice` that says what to do, and on each marked result `open_conflict_ids`. A result is marked when its own id
// is in a conflict, or, for an observation, when a fact it was built from is: Hindsight drops a raw fact an observation covers (the gate asks for `prefer_observations`),
// so the contradicting facts are often seen only through an observation. The sources of an observation come with the result only when the call asks for them, so on a bank
// that has an open conflict the gate asks for them itself and takes them out of the answer again (`stripSources`), leaving the voice the recall it would have had.
import { isInOpenConflict } from "./conflicts.mjs";
import { kindOf } from "./library-answers.mjs";

const NOTICE = "Some of these memories belong to a conflict nobody has settled: two memories that cannot both hold. Do not act on a memory with open_conflict_ids. Ask the person which one holds (the question is in open_conflicts), then call answer_memory_conflict with their answer.";

const ANSWERS = Object.freeze({
  keep_a: "The first memory holds; the second is invalidated.",
  keep_b: "The second memory holds; the first is invalidated.",
  both: "Both hold, at different times or about different subjects; both are kept (with proposed_rewrite, apply_rewrite true stores it and invalidates both).",
  own: "Neither as written: the person gives the memory in their own words (text); both are invalidated.",
  later: "Not now: nothing changes and the question moves to the end of the list.",
});

/** Whether `bank` has an open conflict: the only case in which a recall asks Hindsight for the sources of its observations. */
export const hasOpenConflicts = (store, bank) => Object.values(store.read(bank).records).some((record) => record.state === "open" && kindOf(record) === "memory");

const memoryOf = (side) => ({ id: side.id, text: side.text, date: side.date, tags: side.tags });

/** The question of one conflict, as the Memory page asks it. */
const questionOf = (record) => ({
  id: record.id,
  question: "These two memories cannot both hold. Which one is right?",
  reason: record.reason,
  first: memoryOf(record.a),
  second: memoryOf(record.b),
  answers: ANSWERS,
  ...(record.proposedRewrite ? { proposed_rewrite: record.proposedRewrite } : {}),
});

/**
 * Marks a recall answer (`{ results: [...] }`, MCP or REST) in place. Returns whether it changed anything.
 *
 * @param {object} payload
 * @param {ReturnType<import("./conflicts.mjs").createConflictStore>} store
 * @param {string} bank
 * @param {{ stripSources?: boolean }} [options] - take the sources of observations out of the answer: the gate asked for them, the caller did not.
 */
export function markRecall(payload, store, bank, { stripSources = false } = {}) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.results)) return false;
  let changed = false;
  const ids = new Set();
  for (const result of payload.results) {
    if (typeof result?.id === "string") ids.add(result.id);
    for (const source of Array.isArray(result?.source_fact_ids) ? result.source_fact_ids : []) ids.add(source);
  }
  const marked = ids.size > 0 ? isInOpenConflict(store, bank, [...ids]) : new Map();
  if (marked.size > 0) {
    const { records } = store.read(bank);
    const used = new Map();
    for (const result of payload.results) {
      const of = new Set([result?.id, ...(Array.isArray(result?.source_fact_ids) ? result.source_fact_ids : [])].flatMap((id) => marked.get(id) ?? []));
      if (of.size === 0) continue;
      result.open_conflict_ids = [...of];
      for (const id of of) if (records[id]) used.set(id, questionOf(records[id]));
    }
    if (used.size > 0) {
      payload.open_conflicts = [...used.values()];
      payload.notice = NOTICE;
      changed = true;
    }
  }
  if (stripSources) {
    if ("source_facts" in payload) {
      delete payload.source_facts;
      changed = true;
    }
    for (const result of payload.results) {
      if (result && "source_fact_ids" in result) {
        delete result.source_fact_ids;
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Marks the recall inside an MCP tool result (the JSON in its text part, and `structuredContent` when the server sent it). Returns whether the result changed.
 * An error result is left alone.
 */
export function markToolResult(result, store, bank, options) {
  if (!result || typeof result !== "object" || result.isError === true) return false;
  let changed = false;
  if (result.structuredContent && markRecall(result.structuredContent, store, bank, options)) changed = true;
  for (const part of Array.isArray(result.content) ? result.content : []) {
    if (part?.type !== "text" || typeof part.text !== "string" || !part.text.trimStart().startsWith("{")) continue;
    let parsed;
    try {
      parsed = JSON.parse(part.text);
    } catch {
      continue;
    }
    if (markRecall(parsed, store, bank, options)) {
      part.text = JSON.stringify(parsed);
      changed = true;
    }
  }
  return changed;
}
