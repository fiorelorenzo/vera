// A voice's correction (decided 2026-12-19, docs/develop/decisions.md, "Memory and skills"): when a voice records that earlier memories no longer hold, the memories it
// names are invalidated, never deleted, with the correction as the reason, and the correction is stored as a memory the person confirmed. Until now a correction
// was one more memory ("the earlier notes saying X no longer hold") and the wrong one kept coming back in recall beside it.
//
// Each invalidated memory is kept as a settled conflict record (`source: "correction"`, the older side `a`, the correction `b`), the same shape the cleanup's
// own settlements have, so the Maintenance tab lists it with an undo (`undoSettled`: the memory is valid again and the pair becomes an open question). An open
// conflict that named an invalidated memory has nothing left to ask and is closed the way the cleanup closes one whose side is gone.
import { createHash } from "node:crypto";
import { CONSOLIDATED_STRATEGY, ensureConsolidatedStrategy } from "./consolidate.mjs";
import { pairKey, recordedAt } from "./conflicts.mjs";

export const CORRECTION_LIMITS = Object.freeze({ maxIds: 10, maxTextChars: 2000, maxReasonChars: 400, maxTags: 20 });

const toolError = (message, status = 400) => Object.assign(new Error(message), { status });

/** A memory as the record keeps it: the shape `conflicts.mjs` snapshots (the REST read names the fact type `type`, a listing `fact_type`). */
const snapshot = (unit) => {
  const when = recordedAt({ mentioned_at: unit.mentioned_at, created_at: unit.created_at, date: unit.date });
  return {
    id: unit.id,
    text: String(unit.text ?? "").slice(0, CORRECTION_LIMITS.maxTextChars),
    type: unit.fact_type ?? unit.type,
    date: when === null ? null : new Date(when).toISOString(),
    tags: [...(unit.tags ?? [])],
  };
};

/** The id of a correction's document: the same ids and text always name the same document, so a retried call finds what it stored instead of storing it twice. */
const documentIdOf = (ids, text) => `correction-${createHash("sha256").update(`${[...ids].sort().join(",")}\n${text}`).digest("hex").slice(0, 16)}`;

/**
 * Invalidates the memories `ids` and stores `text` in their place as a confirmed memory.
 *
 * Only facts (world or experience) can be invalidated: an observation is derived, so naming one is refused and the facts it rests on are listed for the voice to
 * name instead. A memory that is already invalidated is left as it is and reported. Nothing is stored when any id is unknown or an observation.
 *
 * @param {object} args
 * @param {ReturnType<import("./conflicts.mjs").createConflictStore>} args.store
 * @param {(method: string, path: string, options?: object) => Promise<any>} args.call - the bank's REST client with the real key.
 * @param {string} args.bank
 * @param {string[]} args.ids - the memories that no longer hold.
 * @param {string} args.text - the corrected memory, one self-contained fact.
 * @param {string} [args.reason] - why the earlier ones no longer hold; the text is the reason when none is given.
 * @param {string[]} [args.tags] - the tags the correction carries: the caller's, the voice's and these, besides the tags of the memories it replaces.
 * @param {string|null} [args.by]
 * @returns {Promise<{ stored: string, document: string, invalidated: string[], alreadyInvalid: string[] }>}
 */
export async function correctMemory({ store, call, bank, ids, text, reason = "", tags = [], by = null, now = Date.now }) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id).trim()).filter(Boolean))];
  if (wanted.length === 0) throw toolError("name the memories that no longer hold (memory_ids)");
  if (wanted.length > CORRECTION_LIMITS.maxIds) throw toolError(`name at most ${CORRECTION_LIMITS.maxIds} memories at once`);
  const corrected = String(text ?? "").trim();
  if (!corrected) throw toolError("the corrected memory needs its text");
  if (corrected.length > CORRECTION_LIMITS.maxTextChars) throw toolError(`the corrected memory is at most ${CORRECTION_LIMITS.maxTextChars} characters`);
  const why = String(reason ?? "").trim().slice(0, CORRECTION_LIMITS.maxReasonChars);

  const units = await Promise.all(wanted.map(async (id) => {
    try {
      return await call("GET", `/memories/${encodeURIComponent(id)}`);
    } catch (err) {
      if (err.status === 404 || err.status === 422) throw toolError(`memory ${id} does not exist in this archive`, 404);
      throw err;
    }
  }));
  for (const unit of units) {
    const type = unit?.fact_type ?? unit?.type;
    if (type !== "world" && type !== "experience") {
      const sources = (unit?.source_memory_ids ?? []).slice(0, 8);
      throw toolError(`memory ${unit?.id ?? "?"} is an observation, which is derived and cannot be invalidated: name the facts it rests on${sources.length ? ` (${sources.join(", ")})` : ""}`);
    }
  }
  const live = units.filter((unit) => unit.state !== "invalidated");
  const alreadyInvalid = units.filter((unit) => unit.state === "invalidated").map((unit) => unit.id);
  if (live.length === 0) return { stored: null, document: null, invalidated: [], alreadyInvalid };

  const at = new Date(now()).toISOString();
  const document = documentIdOf(wanted, corrected);
  let unit = null;
  const found = await call("GET", `/documents/${encodeURIComponent(document)}`, { okStatuses: [404] });
  if (found?.memory_unit_count > 0) {
    unit = (await call("GET", "/memories/list", { query: { document_id: document, state: "valid", limit: 5 } }))?.items?.[0] ?? null;
  }
  if (!unit) {
    await ensureConsolidatedStrategy(call);
    await call("POST", "/memories", {
      body: {
        async: false,
        items: [{
          content: corrected,
          context: "A correction the person gave: the earlier memories it replaces no longer hold",
          tags: [...new Set([...tags, ...units.flatMap((u) => u.tags ?? [])])].slice(0, 50),
          document_id: document,
          strategy: CONSOLIDATED_STRATEGY.name,
          metadata: { confirmed_by_person: "1", corrects: live.map((u) => u.id).join(",") },
          timestamp: at,
        }],
      },
      timeoutMs: 600_000,
    });
    unit = (await call("GET", "/memories/list", { query: { document_id: document, state: "valid", limit: 5 } }))?.items?.[0] ?? null;
    if (!unit) {
      await call("DELETE", `/documents/${encodeURIComponent(document)}`).catch(() => {});
      throw toolError("Hindsight stored no memory from that text, so nothing was changed", 502);
    }
  }

  const note = `corrected${by ? ` by ${by}` : ""}: ${why || corrected}`.slice(0, 500);
  const invalidation = `${note} (replaced by ${unit.id})`.slice(0, 500);
  const invalidated = [];
  const failures = [];
  for (const old of live) {
    try {
      await call("PATCH", `/memories/${encodeURIComponent(old.id)}`, { body: { state: "invalidated", reason: invalidation } });
      invalidated.push(old);
    } catch (err) {
      if (err.status === 404) continue;
      failures.push(`${old.id}: ${err.message}`);
    }
  }

  store.update(bank, (data) => {
    data.confirmedDocuments[document] ??= { at, by, correction: true };
    const gone = new Set(invalidated.map((old) => old.id));
    for (const old of invalidated) {
      const id = pairKey(old.id, unit.id);
      data.records[id] ??= {
        id,
        a: snapshot(old),
        b: snapshot(unit),
        class: "superseded",
        reason: why || corrected,
        priority: 2,
        state: "settled",
        source: "correction",
        eligible: false,
        createdAt: at,
        updatedAt: at,
        settled: { invalidated: old.id, reason: invalidation, at, ...(by ? { by } : {}) },
      };
    }
    // A question that named an invalidated memory has nothing left to ask.
    for (const record of Object.values(data.records)) {
      if (record.state === "open" && (gone.has(record.a.id) || gone.has(record.b.id))) {
        record.state = "settled";
        record.settled = { gone: true, at };
        record.updatedAt = at;
      }
    }
  }, new Date(now()));

  if (failures.length > 0) {
    throw toolError(`the correction is stored as ${unit.id}, but Hindsight did not invalidate ${failures.join("; ")}${invalidated.length ? `; invalidated: ${invalidated.map((o) => o.id).join(", ")}` : ""}`, 502);
  }
  return { stored: unit.id, document, invalidated: invalidated.map((old) => old.id), alreadyInvalid };
}
