// The memory cleanup. One pass over one Hindsight bank that leaves it tidier and never loses a fact for good:
//
//   - failed consolidation is reset so the next consolidation picks it up (`POST /consolidation/recover`);
//   - a failed or cancelled retain is NEVER retried, and its record is kept: a retain carries a whole document under its id and Hindsight
//     replaces the document on every retain, so retrying an old one puts back an older copy of a document sent again since (a first
//     run on a live archive cut four sessions back to their copy of two weeks before). The record is the only place its text still is;
//   - any other operation record older than a month that has finished, failed or been cancelled is dropped (the list Hindsight keeps only grows);
//   - a mental model still at Hindsight's placeholder a day after it was last refreshed is refreshed, and removed a week after it was made; one whose
//     tags no memory carries and that nobody refreshed for a month (a scratch project's, an abandoned one's) is removed: a coding agent working in
//     that project again makes it anew. A model whose content the listing does not carry is left alone;
//   - a fact (world or experience) that repeats another with the same tags (case, accents and most punctuation aside), one with fewer than six
//     letters and digits, and an experience last seen longer ago than the tenant's `memory.cleanup.staleExperienceDays` are INVALIDATED, never
//     deleted: Hindsight moves the row to its archive, keeps it, and can revert it.
//   - with the memory model (`consolidate.mjs`): facts that state the same thing are merged into one new memory and the sources are
//     invalidated, and facts that only narrate what an assistant did in a past session are invalidated.
//   - with the memory model too (`conflicts.mjs`): memories that cannot both hold are looked for across every tag, classified and kept as conflict records beside
//     this state (never in Hindsight). A pair is a question only with a proof (two verbatim quotes stating different values of one attribute), and a few older questions
//     made without one are checked again each run, those that are no contradiction being closed as dismissed (`conflict-recheck.mjs`). Only a stale or a clearly superseded memory
//     is invalidated by the run, with its reason and an undo; every other pair stays a question for the person. A memory the person confirmed is never invalidated or merged by any step.
//   - with the memory model too (`themes.mjs`): the archive's catalogue of themes, with a canonical name and aliases for each, is brought up to date. Entities and
//     memories are assigned to themes (mechanically where a theme already takes them), the model names the new subjects and says which themes are one subject, and the
//     catalogue is written to the cleanup's own directory, from where the memory gate serves it to the head. Nothing is written to Hindsight.
//
// Every rule above the last is mechanical and costs no tokens of its own (Hindsight re-derives the observations an invalidated fact fed, which
// is its own work); the last two ask the memory model, about thirty calls a run for the merge and at most sixty for the themes. A run invalidates at most `invalidationsPerRun` facts by
// the mechanical rules and merges at most `CONSOLIDATE_LIMITS.clustersPerRun` groups; the rest goes in the next run, so a first pass over an old
// archive never floods the model.
//
// It speaks to Hindsight with the real key, which only the memory gate's process holds (`server.mjs` runs it there). The state file (`state.json`
// under the cleanup's directory) keeps each bank's last report and when the last scheduled run started.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { consolidateFacts } from "./consolidate.mjs";
import { confirmedChecker, findConflicts, appSaved } from "./conflicts.mjs";
import { recheckOpenRecords } from "./conflict-recheck.mjs";
import { findLibraryConflicts } from "./library-conflicts.mjs";
import { reconcileRuleRecords } from "./library-answers.mjs";
import { mapThemesOffThread } from "./themes.mjs";
import { waitingWords } from "./payer.mjs";

export const CLEANUP_LIMITS = Object.freeze({
  invalidationsPerRun: 200,
  operationDeletesPerRun: 1000,
  operationKeepDays: 30,
  modelRefreshAfterHours: 24,
  modelRemoveAfterDays: 7,
  orphanModelAfterDays: 30,
  minFactChars: 6,
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PAGE = 5000;
/** Hindsight answers at most 100 operations (and banks) per page (422 above). */
const OPERATION_PAGE = 100;
/** What Hindsight writes into a mental model before its first refresh has produced anything. */
const PLACEHOLDER = /^\s*(generating content\W*)?$/i;
/** The operations that write a document; their records are never dropped (see the header). */
const RETAINS = new Set(["retain", "batch_retain"]);

/**
 * The text two facts are compared on: lower case, accents gone, punctuation gone except `+`, `#` and `-`, which can change what a fact says
 * (`-5` and `5`, `C#` and `C`), spaces collapsed.
 */
export function normalizeFact(text) {
  return String(text ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}+#-]+/gu, " ")
    .split(" ")
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .join(" ");
}

const timeOf = (value) => {
  const ms = Date.parse(value ?? "");
  return Number.isNaN(ms) ? null : ms;
};

/** The later of a fact's event date and its last mention: a memory retained today about an old event is not old. */
const lastSeen = (fact) => Math.max(timeOf(fact.date) ?? 0, timeOf(fact.mentioned_at) ?? 0) || null;

/**
 * Which facts a run invalidates and why, in the order it does so (duplicates, then the incomplete, then the stale), from the bank's listed facts.
 * Pure: the tests call it on rows, the run on what Hindsight listed. A row listed twice (Hindsight's pages are not ordered by id, so one can
 * straddle two pages) is one fact, never a duplicate of itself.
 *
 * @param {Array<{ id: string, text: string, fact_type: string, tags?: string[], date?: string, mentioned_at?: string }>} listed
 * @returns {Array<{ id: string, kind: "duplicates"|"incomplete"|"stale", reason: string }>}
 */
export function planFacts(listed, { now, staleExperienceDays, minFactChars = CLEANUP_LIMITS.minFactChars }) {
  const facts = [...new Map(listed.filter((f) => f.fact_type === "world" || f.fact_type === "experience").map((f) => [f.id, f])).values()];
  const chosen = new Map();
  const groups = new Map();
  for (const fact of facts) {
    // The same sentence under two projects' tags is two facts.
    const key = JSON.stringify([fact.fact_type, normalizeFact(fact.text), [...(fact.tags ?? [])].sort()]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(fact);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // The newest copy stays: it carries the latest mention.
    const [keep, ...rest] = [...group].sort((a, b) => (lastSeen(b) ?? 0) - (lastSeen(a) ?? 0) || String(a.id).localeCompare(String(b.id)));
    for (const fact of rest) chosen.set(fact.id, { id: fact.id, kind: "duplicates", reason: `cleanup: the same fact as ${keep.id}` });
  }
  for (const fact of facts) {
    if (chosen.has(fact.id)) continue;
    if (normalizeFact(fact.text).replace(/[^\p{L}\p{N}]/gu, "").length < minFactChars) chosen.set(fact.id, { id: fact.id, kind: "incomplete", reason: "cleanup: too short to mean anything" });
  }
  if (staleExperienceDays > 0) {
    const cutoff = now - staleExperienceDays * DAY;
    for (const fact of facts) {
      if (chosen.has(fact.id) || fact.fact_type !== "experience") continue;
      const at = lastSeen(fact);
      if (at !== null && at < cutoff) chosen.set(fact.id, { id: fact.id, kind: "stale", reason: `cleanup: an experience older than ${staleExperienceDays} days` });
    }
  }
  const order = { duplicates: 0, incomplete: 1, stale: 2 };
  return [...chosen.values()].sort((a, b) => order[a.kind] - order[b.kind]);
}

/**
 * What a run does to the bank's mental models: `refresh` or `remove`, with the reason. A model whose `content` is not a string (a listing that
 * left it out) is never judged: an unknown content is not a placeholder.
 *
 * @param {Array<{ id: string, content?: string, tags?: string[], created_at?: string, last_refreshed_at?: string }>} models
 * @param {Set<string>} bankTags - every tag at least one memory of the bank carries.
 */
export function planModels(models, bankTags, { now, limits = CLEANUP_LIMITS }) {
  const plan = [];
  for (const model of models) {
    if (typeof model.content !== "string") continue;
    const created = timeOf(model.created_at) ?? now;
    const refreshed = timeOf(model.last_refreshed_at) ?? created;
    const tags = model.tags ?? [];
    if (PLACEHOLDER.test(model.content)) {
      if (now - created >= limits.modelRemoveAfterDays * DAY) plan.push({ id: model.id, action: "remove", reason: "never produced any content" });
      else if (now - refreshed >= limits.modelRefreshAfterHours * HOUR) plan.push({ id: model.id, action: "refresh", reason: "still at the placeholder" });
      continue;
    }
    // A project's agent makes its models before it retains anything tagged with the project, so a young model with no tagged memory is a project
    // starting, not a dead one: only a month without a refresh says nobody uses it.
    if (tags.length > 0 && !tags.some((t) => bankTags.has(t)) && now - refreshed >= limits.orphanModelAfterDays * DAY) {
      plan.push({ id: model.id, action: "remove", reason: "no memory carries its tags and nobody refreshed it for a month" });
    }
  }
  return plan;
}

/**
 * Which operation records a run drops: one finished, failed or cancelled more than `operationKeepDays` ago, except a retain that did not
 * complete, whose record holds the only copy of its text. Nothing is ever retried (see the header).
 *
 * @param {Array<{ id: string, task_type: string, status: string, created_at?: string }>} ops
 * @returns {string[]}
 */
export function planOperations(ops, { now, limits = CLEANUP_LIMITS }) {
  const keep = limits.operationKeepDays * DAY;
  return ops
    .filter((op) => {
      const created = timeOf(op.created_at);
      if (created === null || now - created <= keep || !["completed", "failed", "cancelled"].includes(op.status)) return false;
      return op.status === "completed" || !RETAINS.has(op.task_type);
    })
    .slice(0, limits.operationDeletesPerRun)
    .map((op) => op.id);
}

/** How long to wait before each retry of a memory's state change that Hindsight answered with a 5xx (a database deadlock, measured on the first live run). */
const STATE_RETRY_DELAYS_MS = [1000, 4000];

/**
 * A small client of one bank's REST API with the real key. Throws an Error carrying `status` on anything but a 2xx or one of `okStatuses`.
 * A `PATCH /memories/<id>` (setting one memory's state, the same value however often it is sent) is sent again after a 5xx, twice at most: Hindsight
 * answered 500 to one on 2026-11-18 when its database detected a deadlock with its own consolidation. Nothing else is retried: a retain is not idempotent.
 * A call waits `timeoutMs` for its answer unless it names its own (a merge's retain does, see `CONSOLIDATE_LIMITS.retainTimeoutMs`).
 */
export function bankClient({ hindsightUrl, hindsightKey, bank, timeoutMs = 120_000, retryDelaysMs = STATE_RETRY_DELAYS_MS }) {
  const base = `${hindsightUrl.replace(/\/+$/, "")}/v1/default/banks/${encodeURIComponent(bank)}`;
  return async function call(method, path, { query, body, okStatuses = [], timeoutMs: waitMs = timeoutMs } = {}) {
    const url = new URL(`${base}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const retries = method === "PATCH" && /^\/memories\/[^/?]+$/.test(path) ? retryDelaysMs : [];
    for (let attempt = 0; ; attempt += 1) {
      let res;
      let text;
      try {
        res = await fetch(url, {
          method,
          redirect: "error",
          signal: AbortSignal.timeout(waitMs),
          headers: { authorization: `Bearer ${hindsightKey}`, ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        text = await res.text();
      } catch (err) {
        if (err?.name === "TimeoutError") throw new Error(`${method} ${path.split("?")[0]} got no answer within ${waitMs / 1000} s`);
        throw err;
      }
      if (res.status >= 500 && attempt < retries.length) {
        await new Promise((resolve) => setTimeout(resolve, retries[attempt]));
        continue;
      }
      if (!res.ok && !okStatuses.includes(res.status)) {
        const waiting = waitingWords(text);
        throw Object.assign(new Error(waiting ?? `${method} ${path.split("?")[0]} answered ${res.status}`), { status: res.status, ...(waiting === null ? {} : { waiting: true }) });
      }
      try {
        return text ? JSON.parse(text) : null;
      } catch {
        return null;
      }
    }
  };
}

export async function listAll(call, path, { query, key, page }) {
  const out = [];
  for (let offset = 0; ; offset += page) {
    const answer = await call("GET", path, { query: { ...query, limit: page, offset } });
    const items = answer?.[key] ?? [];
    out.push(...items);
    if (items.length < page) return out;
  }
}

const emptyCounts = () => ({ duplicates: 0, incomplete: 0, stale: 0, merged: 0, mergedInto: 0, narration: 0, themes: 0, themesCreated: 0, themesMerged: 0, themesRenamed: 0, themesDropped: 0, themeEntities: 0, themeMemories: 0, memoriesUnthemed: 0, themesPending: 0, themeModelCalls: 0, conflictsFound: 0, conflictsSettled: 0, conflictPairsJudged: 0, conflictModelCalls: 0, conflictPairsPending: 0, conflictVerdictsMisaligned: 0, conflictConfirmCalls: 0, conflictProofCalls: 0, conflictsUnproven: 0, conflictsRechecked: 0, conflictsProven: 0, conflictsDismissed: 0, conflictsRecheckPending: 0, libraryCandidates: 0, libraryPairsJudged: 0, libraryModelCalls: 0, libraryProposals: 0, libraryQuestions: 0, libraryPending: 0, libraryNoVerdict: 0, libraryProofCalls: 0, libraryUnproven: 0, modelsRefreshed: 0, modelsRemoved: 0, operationsRemoved: 0, consolidationRecovered: 0 });

/**
 * One pass over `bank`. Each step runs even when an earlier one failed; a failed step is a line in `errors` and makes the outcome `partial`
 * (`failed` when every step failed). A bank Hindsight does not have (a person who never retained anything) is a pass with nothing to do.
 * A run never retries an operation (see the header). `callModel` is the memory model (`memory-model.mjs`); without it the merge and themes steps are skipped. `themes` is the catalogue's store (`themes.mjs`); without it the themes step is skipped. `conflicts` is the conflict records' store (`conflicts.mjs`); without it the conflict step is skipped and no memory counts as confirmed. `library` is the gate's client of the skills service (`library-client.mjs`): with it and the memory model the memories are also compared with the rules and skills that reach the archive (`library-conflicts.mjs`; `group` says the archive is the group's, compared with the team's skills), and a rule proposal the person decided on the rules page closes its record.
 *
 * @returns {Promise<{ bank: string, trigger: string, startedAt: string, finishedAt: string, outcome: "done"|"partial"|"failed", counts: object, remaining: number, errors: string[] }>}
 */
export async function cleanBank({ hindsightUrl, hindsightKey, bank, trigger, staleExperienceDays, callModel = null, themes = null, conflicts = null, library = null, group = false, now = Date.now, limits = CLEANUP_LIMITS, log = () => {} }) {
  const call = bankClient({ hindsightUrl, hindsightKey, bank });
  const startedAt = now();
  const counts = emptyCounts();
  const errors = [];
  let remaining = 0;
  let steps = 0;
  const report = (outcome) => ({ bank, trigger, startedAt: new Date(startedAt).toISOString(), finishedAt: new Date(now()).toISOString(), outcome, counts, remaining, errors });
  const step = async (name, run) => {
    steps += 1;
    try {
      await run();
    } catch (err) {
      errors.push(`${name}: ${err.message}`);
    }
  };

  let stats;
  try {
    stats = await call("GET", "/stats");
  } catch (err) {
    if (err.status === 404) return report("done");
    stats = null;
  }

  await step("consolidation", async () => {
    const current = stats ?? (await call("GET", "/stats"));
    const failed = Number(current?.failed_consolidation ?? 0);
    if (failed > 0) {
      await call("POST", "/consolidation/recover");
      counts.consolidationRecovered = failed;
    }
  });

  await step("operations", async () => {
    const at = now();
    const ops = [];
    for (const status of ["failed", "cancelled", "completed"]) ops.push(...(await listAll(call, "/operations", { query: { status }, key: "operations", page: OPERATION_PAGE })));
    const failures = [];
    for (const id of planOperations(ops, { now: at, limits })) {
      try {
        // A child of a batch is gone once its parent is: 404 is the record already being away.
        await call("DELETE", `/operations/${encodeURIComponent(id)}/delete`, { okStatuses: [404] });
        counts.operationsRemoved += 1;
      } catch (err) {
        failures.push(err.message);
      }
    }
    if (failures.length > 0) throw new Error(`${failures.length} call(s) failed, the first: ${failures[0]}`);
  });

  await step("mental models", async () => {
    const models = await listAll(call, "/mental-models", { query: { detail: "content" }, key: "items", page: 1000 });
    const tagged = models.some((m) => (m.tags ?? []).length > 0);
    const bankTags = new Set(tagged ? (await listAll(call, "/tags", { key: "items", page: 1000 })).map((t) => t.tag) : []);
    for (const item of planModels(models, bankTags, { now: now(), limits })) {
      if (item.action === "refresh") {
        await call("POST", `/mental-models/${encodeURIComponent(item.id)}/refresh`);
        counts.modelsRefreshed += 1;
      } else {
        await call("DELETE", `/mental-models/${encodeURIComponent(item.id)}`, { okStatuses: [404] });
        counts.modelsRemoved += 1;
      }
    }
  });

  // A rule proposal the person decided on the rules page: approved closes its record, refused invalidates the memory it was about (with an undo).
  if (conflicts && library && !group) {
    await step("rule proposals", async () => {
      await reconcileRuleRecords({ store: conflicts, call, bank, library, now, log });
    });
  }

  let listed = null;
  let planned = new Set();
  let invalidated = new Set();
  let mergeConflicts = [];
  /** A memory the person confirmed: no step below invalidates or merges it. */
  let isConfirmed = () => false;
  await step("facts", async () => {
    const facts = [];
    for (const type of ["world", "experience"]) facts.push(...(await listAll(call, "/memories/list", { query: { type }, key: "items", page: PAGE })));
    listed = facts;
    if (conflicts) isConfirmed = confirmedChecker(conflicts, bank);
    const byId = new Map(facts.map((f) => [f.id, f]));
    const plan = planFacts(facts, { now: now(), staleExperienceDays, minFactChars: limits.minFactChars }).filter((item) => !isConfirmed(byId.get(item.id)));
    planned = new Set(plan.map((item) => item.id));
    const batch = plan.slice(0, limits.invalidationsPerRun);
    remaining = plan.length - batch.length;
    for (const item of batch) {
      try {
        await call("PATCH", `/memories/${encodeURIComponent(item.id)}`, { body: { state: "invalidated", reason: item.reason } });
        counts[item.kind] += 1;
      } catch (err) {
        // Gone since it was listed (invalidated by hand, or by a retain that replaced it): nothing to do, and nothing to count.
        if (err.status !== 404) throw err;
      }
    }
  });

  // The facts the mechanical rules already chose are left out: a copy the next run invalidates is no source for a merge.
  if (callModel && listed) {
    await step("merge", async () => {
      /* What an app saved is never merged: a merged memory would carry its words as the person's. */
      const skip = new Set([...planned, ...listed.filter(appSaved).map((fact) => fact.id)]);
      const done = await consolidateFacts({ call, callModel, facts: listed, skip, isConfirmed, now, log });
      invalidated = done.invalidated;
      mergeConflicts = done.conflicts;
      Object.assign(counts, { merged: done.counts.merged, mergedInto: done.counts.mergedInto, narration: done.counts.narration });
      if (done.failures.length > 0) throw new Error(`${done.failures.length} call(s) failed, the first: ${done.failures[0]}`);
    });
  }

  // Contradictions, across every tag: the facts the steps above invalidated are left out, and the groups the merge step refused to merge are judged first.
  if (callModel && conflicts && listed) {
    await step("conflicts", async () => {
      const gone = new Set([...planned, ...invalidated]);
      const done = await findConflicts({ call, callModel, facts: listed.filter((f) => !gone.has(f.id)), store: conflicts, bank, seeds: mergeConflicts, isConfirmed, now, log });
      Object.assign(counts, done.counts);
      for (const id of done.invalidated) invalidated.add(id);
      if (done.failures.length > 0) throw new Error(`${done.failures.length} call(s) failed, the first: ${done.failures[0]}`);
    });
  }

  // The open questions made before a question needed a proof, checked again a few a run, oldest first: one that is no contradiction is closed as dismissed (`conflict-recheck.mjs`).
  if (callModel && conflicts) {
    await step("recheck", async () => {
      const done = await recheckOpenRecords({ store: conflicts, bank, callModel, library, now, log });
      Object.assign(counts, done.counts);
      if (done.failures.length > 0) throw new Error(`${done.failures.length} call(s) failed, the first: ${done.failures[0]}`);
    });
  }

  // Memories against the rules and skills that reach the archive: a proposal to change a rule, or a question about a skill. Bounded like the steps above (a cap of model calls a run).
  if (callModel && conflicts && library && listed) {
    await step("rules and skills", async () => {
      const gone = new Set([...planned, ...invalidated]);
      /* What an app saved proposes no change to a rule or a skill. */
      const done = await findLibraryConflicts({ callModel, facts: listed.filter((f) => !gone.has(f.id) && !appSaved(f)), store: conflicts, bank, group, library, now, log });
      Object.assign(counts, done.counts);
      if (done.failures.length > 0) throw new Error(`${done.failures.length} call(s) failed, the first: ${done.failures[0]}`);
    });
  }

  // The facts this run invalidated are out of the map as well; merged memories made above join it in the next run, once listed.
  if (callModel && themes && listed) {
    await step("themes", async () => {
      const gone = new Set([...planned, ...invalidated]);
      const memories = listed.filter((f) => !gone.has(f.id));
      memories.push(...(await listAll(call, "/memories/list", { query: { type: "observation" }, key: "items", page: PAGE })));
      const done = await mapThemesOffThread({ bank, memories: memories.filter((f) => (f.state ?? "valid") === "valid"), callModel, store: themes, now, log });
      Object.assign(counts, done.counts);
      if (done.failures.length > 0) throw new Error(`${done.failures.length} call(s) failed, the first: ${done.failures[0]}`);
    });
  }

  return report(errors.length === 0 ? "done" : errors.length === steps ? "failed" : "partial");
}

/** Every bank Hindsight holds. */
export async function listBanks({ hindsightUrl, hindsightKey }) {
  const banks = [];
  for (let offset = 0; ; offset += OPERATION_PAGE) {
    const res = await fetch(`${hindsightUrl.replace(/\/+$/, "")}/v1/default/banks?limit=${OPERATION_PAGE}&offset=${offset}`, { redirect: "error", signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${hindsightKey}` } });
    if (!res.ok) throw new Error(`GET /banks answered ${res.status}`);
    const page = (await res.json())?.banks ?? [];
    banks.push(...page.map((b) => b.bank_id).filter((id) => typeof id === "string" && id !== ""));
    if (page.length < OPERATION_PAGE) return [...new Set(banks)];
  }
}

/** The cleanup's state, `{ banks: { [bank]: { last } }, lastScheduled: string|null }`, from `dir/state.json`. */
export function readState(dir) {
  try {
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    return { banks: state.banks ?? {}, lastScheduled: state.lastScheduled ?? null };
  } catch {
    return { banks: {}, lastScheduled: null };
  }
}

/** Writes the state whole (a temporary file renamed over the old one), 0600. */
export function writeState(dir, state) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `state.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, join(dir, "state.json"));
}
