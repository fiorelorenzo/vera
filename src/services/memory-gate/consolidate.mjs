// The consolidation step of the memory cleanup. Hindsight's own consolidation (facts into observations) only acts on new memories,
// so the facts that already repeat each other stay. This step merges them, with the memory model the tenant chose in Settings
// (`models.routing.memoryAgent`, `memory-model.mjs`):
//
//   - candidates are found mechanically, never by the model: within one scope (the same set of tags, as Hindsight scopes its observations),
//     two facts are linked when they share an entity few facts of that scope name and some wording, or two such entities whatever the
//     language, or most of their wording; links are joined into groups of at most `maxClusterSize`, strongest first;
//   - the model reads one group at a time and answers, by a forced tool call, which of its facts state the same thing and the one memory
//     that replaces them, keeping every detail, and which of them contradict each other: those are never merged, they go to the conflict path
//     (`conflicts.mjs`). Facts in different languages may be merged (the owner's call, 2026-11-18);
//   - an answer is checked before anything changes: only ids of the group, each in one merge, two or more per merge, a text of reasonable
//     length, and every number of the sources still in the text (a date, a version, a count, an id). A merge that fails a check is dropped;
//   - a merge is applied as a new memory (a synchronous retain with the `consolidated` strategy, which stores the text verbatim, under the
//     document id `consolidated-<hash of the sources' ids>`) and only once that document holds a memory are its sources INVALIDATED, with a
//     reason that names the document. Hindsight answers a retain whose extraction found nothing with success and stores an empty document
//     (5 of 259 merges on the live archive, 2026-11-18 and 19), so the document is read back and an empty one deleted, its sources kept.
//     Nothing is deleted otherwise: reverting the sources and deleting the document undoes a merge;
//   - facts that only narrate what an assistant or an agent did in a past session are found by their opening words, the model says which of
//     them record nothing durable, and those are invalidated.
//
// A run reads at most `clustersPerRun` groups and `narrationPerRun` narration candidates, so the cost of a run is bounded (about thirty model
// calls) and an old archive is worked through over several runs. A dry run asks the model the same questions and changes nothing.
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { normalizeFact } from "./cleanup.mjs";

export const CONSOLIDATE_LIMITS = Object.freeze({
  clustersPerRun: 100,
  maxClusterSize: 8,
  narrationPerRun: 400,
  narrationBatch: 40,
  narrationMinAgeDays: 14,
  /** An entity named by more than this share of a scope's facts (and more than `commonEntityMin` of them) links nothing: "the owner", a product name. */
  commonEntityShare: 0.05,
  commonEntityMin: 20,
  /** A word or an entity shared by more facts than this proposes no pair: it would only add pairs the link score refuses, at quadratic cost. */
  maxPosting: 30,
  maxMergedChars: 2000,
  modelTimeoutMs: 120_000,
  /**
   * How long a merge's retain may take. It makes one call to Hindsight's model, and Hindsight runs every model call of the process through a
   * couple of slots that its own consolidation of observations (started by the merges themselves) holds for 95 to 130 s per call: on
   * 2026-11-19 one retain was still waiting at 120 s. Giving up is safe, since Hindsight cancels a retain whose client hung up and stores nothing.
   */
  retainTimeoutMs: 600_000,
});

/** The bank's retain strategy that stores a merged memory as written: the model already wrote the fact, and a second extraction could split or reword it. */
export const CONSOLIDATED_STRATEGY = Object.freeze({ name: "consolidated", overrides: { retain_extraction_mode: "verbatim" } });

const timeOf = (value) => {
  const ms = Date.parse(value ?? "");
  return Number.isNaN(ms) ? null : ms;
};
export const lastSeen = (fact) => Math.max(timeOf(fact.date) ?? 0, timeOf(fact.mentioned_at) ?? 0) || null;

/** The entities Hindsight listed for a fact (a comma-separated string, or a list), lower case. */
export function entitiesOf(fact) {
  const raw = Array.isArray(fact.entities) ? fact.entities : String(fact.entities ?? "").split(",");
  return [...new Set(raw.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
}

/** The words two facts are compared on: those of three characters or more, and every one with a digit. */
export function wordsOf(text) {
  return new Set(normalizeFact(text).split(" ").filter((w) => w.length >= 3 || /\d/.test(w)));
}

/** Every run of digits in a text, without leading zeros: what a merged memory must still carry of its sources ("05" and "5" are one). */
export function numbersOf(text) {
  return new Set((String(text ?? "").match(/\d+/g) ?? []).map((n) => n.replace(/^0+(?=\d)/, "")));
}

const jaccard = (a, b) => {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared += 1;
  return shared / (a.size + b.size - shared);
};

/** How strongly two facts of one scope are linked, or 0: a rare entity they share and some wording, two rare entities, or most of their wording. */
export function linkScore(a, b, rare) {
  let sharedRare = 0;
  for (const e of a.entities) if (rare.has(e) && b.entities.includes(e)) sharedRare += 1;
  const words = jaccard(a.words, b.words);
  if (sharedRare >= 2) return 1 + words;
  if (sharedRare === 1 && words >= 0.25) return 0.5 + words;
  if (words >= 0.5) return words;
  return 0;
}

/** The most facts of a set one entity may name and still tell two of them apart. */
const entityCeiling = (rows, limits) => Math.max(limits.commonEntityMin, rows.length * limits.commonEntityShare);

/** The entities named by two rows or more but not by a large share of the set: the ones that say two facts are about one thing. */
export function rareEntities(rows, limits = CONSOLIDATE_LIMITS) {
  const df = new Map();
  for (const row of rows) for (const e of row.entities) df.set(e, (df.get(e) ?? 0) + 1);
  const ceiling = entityCeiling(rows, limits);
  return new Set([...df].filter(([, n]) => n >= 2 && n <= ceiling).map(([e]) => e));
}

/**
 * The pairs of rows worth scoring, found from the postings of rare entities and rare words, so a set of thousands of facts is never compared pair by
 * pair: `rare` (the entities named by two facts or more but not by a large share of the set) and `shared`, a map from `i * rows.length + j` to a count
 * that weighs a shared rare entity 1000 and a shared rare word 1 (a pair below 3 cannot reach a link).
 *
 * @param {Array<{ entities: string[], words: Set<string> }>} rows
 */
export function candidatePairs(rows, limits = CONSOLIDATE_LIMITS) {
  const rare = rareEntities(rows, limits);
  const ceiling = entityCeiling(rows, limits);
  // Candidate pairs come from the postings of rare entities and of rare words, so a scope of thousands of facts is never compared pair by pair.
  const wdf = new Map();
  for (const row of rows) for (const w of row.words) wdf.set(w, (wdf.get(w) ?? 0) + 1);
  const postings = new Map();
  const post = (key, i) => {
    if (!postings.has(key)) postings.set(key, []);
    postings.get(key).push(i);
  };
  rows.forEach((row, i) => {
    for (const e of row.entities) if (rare.has(e)) post(`e:${e}`, i);
    for (const w of row.words) if ((wdf.get(w) ?? 0) >= 2 && (wdf.get(w) ?? 0) <= ceiling) post(`w:${w}`, i);
  });
  // Count, per pair, the rare entities and rare words it shares (one pass over the postings, numeric keys), and score only the pairs that
  // share a rare entity or three rare words: the others cannot reach a link, and scoring every pair was most of a run's time.
  const shared = new Map();
  for (const [key, members] of postings) {
    if (members.length > limits.maxPosting) continue;
    const weight = key.startsWith("e:") ? 1000 : 1;
    for (let x = 0; x < members.length; x += 1) {
      for (let y = x + 1; y < members.length; y += 1) {
        const pair = members[x] * rows.length + members[y];
        shared.set(pair, (shared.get(pair) ?? 0) + weight);
      }
    }
  }
  return { rare, shared };
}

/**
 * The groups of facts worth showing the model, strongest first. Pure: the tests call it on rows, the run on what Hindsight listed.
 *
 * @param {Array<{ id: string, text: string, fact_type: string, tags?: string[], entities?: string|string[], date?: string, mentioned_at?: string }>} facts
 * @returns {Array<{ scope: string[], ids: string[], score: number }>}
 */
export function planClusters(facts, { limits = CONSOLIDATE_LIMITS } = {}) {
  const scopes = new Map();
  for (const fact of facts) {
    if (fact.fact_type !== "world" && fact.fact_type !== "experience") continue;
    const tags = [...(fact.tags ?? [])].sort();
    const key = JSON.stringify(tags);
    if (!scopes.has(key)) scopes.set(key, { tags, rows: [] });
    scopes.get(key).rows.push({ id: fact.id, entities: entitiesOf(fact), words: wordsOf(fact.text), seen: lastSeen(fact) ?? 0 });
  }
  const clusters = [];
  for (const { tags, rows } of scopes.values()) {
    if (rows.length < 2) continue;
    const { rare, shared } = candidatePairs(rows, limits);
    const edges = [];
    for (const [pair, count] of shared) {
      if (count < 3) continue;
      const i = Math.floor(pair / rows.length);
      const j = pair % rows.length;
      const score = linkScore(rows[i], rows[j], rare);
      if (score > 0) edges.push([i, j, score]);
    }
    // Kruskal with a size cap: the strongest links join first, and a join that would pass `maxClusterSize` is skipped.
    const parent = rows.map((_, i) => i);
    const size = rows.map(() => 1);
    const best = rows.map(() => 0);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const ordered = edges.sort((a, b) => b[2] - a[2]);
    for (const [i, j, score] of ordered) {
      const a = find(i);
      const b = find(j);
      if (a === b || size[a] + size[b] > limits.maxClusterSize) continue;
      parent[b] = a;
      size[a] += size[b];
      best[a] = Math.max(best[a], best[b], score);
    }
    const groups = new Map();
    rows.forEach((row, i) => {
      const root = find(i);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(row);
    });
    for (const [root, members] of groups) {
      if (members.length < 2) continue;
      members.sort((a, b) => b.seen - a.seen || a.id.localeCompare(b.id));
      clusters.push({ scope: tags, ids: members.map((m) => m.id), score: best[root] });
    }
  }
  return clusters.sort((a, b) => b.score - a.score || b.ids.length - a.ids.length || a.ids[0].localeCompare(b.ids[0]));
}

/** `planClusters` in a worker thread (`cluster-worker.mjs`): a few seconds of CPU on a large archive, which the gate's event loop must not spend. */
export function planClustersOffThread(facts, { limits = CONSOLIDATE_LIMITS } = {}) {
  const slim = facts.map(({ id, text, fact_type, tags, entities, date, mentioned_at }) => ({ id, text, fact_type, tags, entities, date, mentioned_at }));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./cluster-worker.mjs", import.meta.url), { workerData: { facts: slim, limits: { ...limits } } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => (code === 0 ? null : reject(new Error(`the clustering worker stopped with code ${code}`))));
  });
}

/** The opening words of a memory that narrates what an assistant or an agent did, in English or Italian. */
export const NARRATION = /^\s*(?:(?:the|an?)\s+)?(?:assistant|agent|claude(?: code)?|codex|omp|worker)\b|^\s*(?:l['\u2019]\s*)?(?:assistente|agente)\b/i;

/**
 * The facts a run asks the model about as possible narration: experiences, by their opening words, never by the model alone, and only once they
 * are `narrationMinAgeDays` old (what was done last week is still how a session picks up where the last one stopped). A world fact that starts
 * the same way is a fact about the world.
 */
export function narrationCandidates(facts, { now = Date.now(), limits = CONSOLIDATE_LIMITS } = {}) {
  const cutoff = now - limits.narrationMinAgeDays * 86_400_000;
  return facts.filter((f) => f.fact_type === "experience" && NARRATION.test(String(f.text ?? "")) && (lastSeen(f) ?? now) < cutoff);
}

export const MERGE_TOOL = Object.freeze({
  name: "record_merges",
  description: "Record the groups of facts that one memory can replace, each with that memory, and the facts that contradict each other, which no memory may replace. An empty list when there is nothing of either.",
  input_schema: {
    type: "object",
    properties: {
      merges: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ids: { type: "array", items: { type: "string" }, description: "The ids of the facts this memory replaces, two or more." },
            text: { type: "string", description: "The one memory that replaces them, keeping every detail of every fact." },
          },
          required: ["ids", "text"],
        },
      },
      conflicts: {
        type: "array",
        description: "Facts that cannot all hold: a later one changes a state, a number, a date, a decision or a preference an earlier one recorded. They are never merged.",
        items: {
          type: "object",
          properties: {
            ids: { type: "array", items: { type: "string" }, description: "The ids of the facts that contradict each other, two or more." },
            reason: { type: "string", description: "What cannot hold at once, in one sentence." },
          },
          required: ["ids", "reason"],
        },
      },
    },
    required: ["merges"],
  },
});

export const NARRATION_TOOL = Object.freeze({
  name: "record_verdicts",
  description: "One verdict per memory: what a future session could use from it, or an empty string when it only narrates what an assistant or an agent did.",
  input_schema: {
    type: "object",
    properties: {
      verdicts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            durable: { type: "string", description: "The decision, rule, lesson, cause, fix, configuration, behaviour of a system or fact about a person, project or client this memory records; empty when it records none." },
          },
          required: ["id", "durable"],
        },
      },
    },
    required: ["verdicts"],
  },
});

const MERGE_SYSTEM = [
  "You tidy the long-term memory of a personal assistant. You are given facts from one subject area.",
  "Find groups of two or more facts that state the same thing, or describe the same decision, event, system, person or preference, so that one memory can replace them without losing anything.",
  "For each group write that memory: keep every detail of every fact in it (names, numbers, dates, versions, identifiers, reasons and conditions).",
  "Write only the memory itself: never the bracketed id or the parenthesis with the kind and date that open each line of the input.",
  "Never merge facts that contradict each other: when a later fact changes a state, a number, a date, a decision or a preference that an earlier one recorded, or two facts cannot both hold, put them in `conflicts` and leave them out of every merge. Only facts that repeat each other are merged.",
  "Facts in different languages may be merged; write the memory in the language most of the group uses.",
  "Do not merge facts that only share a topic. When in doubt, leave a fact out of every group.",
  `Answer only by calling ${MERGE_TOOL.name}.`,
].join(" ");

const NARRATION_SYSTEM = [
  "You review memories kept by a personal assistant. Some only narrate what an assistant or an agent did in a past session: steps taken, progress, status, tool calls, a ticket moved, a branch pushed, waiting for an answer.",
  "For every memory, write in `durable` the one thing a future session could use from it: a decision and its reason, a rule or a standing instruction, a preference, a mistake and what to do instead,",
  "a cause and its fix, how a system or a tool behaves, a configuration, or a fact about a person, a project or a client. Phrasing as an action does not make a memory narration.",
  "Write an empty `durable` only when the memory records none of these. When in doubt, write what it records.",
  `Answer only by calling ${NARRATION_TOOL.name}, with one verdict for every memory.`,
].join(" ");

const line = (fact) => `[${fact.id}] (${fact.fact_type}${fact.mentioned_at || fact.date ? `, ${String(fact.mentioned_at || fact.date).slice(0, 10)}` : ""}) ${String(fact.text).replace(/\s+/g, " ").trim()}`;

/** The request for one group: the system prompt, the facts one per line, and the forced tool. */
export function mergeRequest(facts) {
  return { system: MERGE_SYSTEM, messages: [{ role: "user", content: `Facts:\n${facts.map(line).join("\n")}` }], tools: [MERGE_TOOL], toolChoice: MERGE_TOOL.name, maxTokens: 4000 };
}

export function narrationRequest(facts) {
  return { system: NARRATION_SYSTEM, messages: [{ role: "user", content: `Memories:\n${facts.map(line).join("\n")}` }], tools: [NARRATION_TOOL], toolChoice: NARRATION_TOOL.name, maxTokens: 6000 };
}

/** The arguments of the forced tool call in a model's answer, or null (prose, a cut answer, another tool). */
export function toolInput(answer, name) {
  if (!answer || answer.stopReason === "max_tokens") return null;
  const block = (answer.content ?? []).find((b) => b?.type === "tool_use" && b.name === name);
  return block?.input && typeof block.input === "object" ? block.input : null;
}

/**
 * The merges of a model's answer that pass every check, each `{ ids, text, dropped? }`; a merge that fails one is returned with `dropped` (the
 * reason) so a dry run can show it. Checks: ids of the group only, each in one merge, two or more, a text of 1 to `maxMergedChars` characters,
 * and every number of the sources still in the text.
 *
 * @param {Array<{ id: string, text: string }>} facts - the group the model was shown.
 */
export function checkMerges(facts, input, { limits = CONSOLIDATE_LIMITS } = {}) {
  const byId = new Map(facts.map((f) => [f.id, f]));
  const used = new Set();
  const out = [];
  for (const merge of Array.isArray(input?.merges) ? input.merges : []) {
    const ids = [...new Set((Array.isArray(merge?.ids) ? merge.ids : []).map(String))];
    // The model sometimes copies the opening of an input line (`[id] (kind, date)`): never part of a memory.
    const text = typeof merge?.text === "string" ? merge.text.trim().replace(/^(?:\[[^\]]{1,64}\]\s*)?(?:\((?:world|experience)\b[^)]{0,40}\)\s*)?/i, "").trim() : "";
    const drop = (dropped) => out.push({ ids, text, dropped });
    if (ids.length < 2) { drop("fewer than two facts"); continue; }
    if (ids.some((id) => !byId.has(id))) { drop("an id that is not in the group"); continue; }
    if (ids.some((id) => used.has(id))) { drop("a fact already in another merge"); continue; }
    if (text.length === 0 || text.length > limits.maxMergedChars) { drop("no text, or a text too long"); continue; }
    const kept = numbersOf(text);
    const lost = [...new Set(ids.flatMap((id) => [...numbersOf(byId.get(id).text)]))].filter((n) => !kept.has(n));
    if (lost.length > 0) { drop(`numbers of the sources missing from the text: ${lost.slice(0, 5).join(", ")}`); continue; }
    for (const id of ids) used.add(id);
    out.push({ ids, text });
  }
  return out;
}

/**
 * The groups of facts a model's answer reports as contradicting each other, each `{ ids, reason }`: ids of the group only, two or more.
 *
 * @param {Array<{ id: string }>} facts - the group the model was shown.
 */
export function checkConflicts(facts, input) {
  const known = new Set(facts.map((f) => f.id));
  const out = [];
  for (const item of Array.isArray(input?.conflicts) ? input.conflicts : []) {
    const ids = [...new Set((Array.isArray(item?.ids) ? item.ids : []).map(String))].filter((id) => known.has(id));
    if (ids.length >= 2) out.push({ ids, reason: typeof item?.reason === "string" ? item.reason.trim().slice(0, 500) : "" });
  }
  return out;
}

/** The document a merge is stored under: the same sources always give the same id, so a retry replaces instead of duplicating. */
export const mergedDocumentId = (ids) => `consolidated-${createHash("sha256").update([...ids].sort().join(",")).digest("hex").slice(0, 16)}`;

/**
 * Makes sure the bank has the `consolidated` retain strategy (reading the strategies it has and writing them back with this one), so a merged
 * memory is stored as written. `call` is the bank's REST client with the real key.
 */
export async function ensureConsolidatedStrategy(call) {
  const config = await call("GET", "/config");
  const strategies = { ...((config?.config ?? config)?.retain_strategies ?? {}) };
  const current = strategies[CONSOLIDATED_STRATEGY.name];
  if (current && Object.entries(CONSOLIDATED_STRATEGY.overrides).every(([k, v]) => current[k] === v)) return;
  strategies[CONSOLIDATED_STRATEGY.name] = { ...(current ?? {}), ...CONSOLIDATED_STRATEGY.overrides };
  await call("PATCH", "/config", { body: { updates: { retain_strategies: strategies } } });
}

/**
 * The consolidation step over one bank's listed facts. Returns the counts it adds to the run's report, the ids it invalidated (`invalidated`), the groups of facts that contradict each other and were not merged (`conflicts`) and, for a dry run, what it would do.
 *
 * @param {object} args
 * @param {(method: string, path: string, options?: object) => Promise<any>} args.call - the bank's REST client.
 * @param {(request: object) => Promise<{ content: object[], stopReason: string|null }>} args.callModel - the memory model, with its model id already set.
 * @param {object[]} args.facts - the bank's valid world and experience facts, as listed.
 * @param {Set<string>} [args.skip] - ids the run already plans to invalidate.
 * @param {(fact: object) => boolean} [args.isConfirmed] - a memory the person confirmed: never merged, never invalidated as narration.
 * @param {boolean} [args.dryRun]
 * @param {(entry: object) => void} [args.log]
 */
export async function consolidateFacts({ call, callModel, facts, skip = new Set(), isConfirmed = () => false, dryRun = false, now = Date.now, limits = CONSOLIDATE_LIMITS, log = () => {} }) {
  const live = facts.filter((f) => !skip.has(f.id) && !isConfirmed(f));
  const byId = new Map(live.map((f) => [f.id, f]));
  const counts = { merged: 0, mergedInto: 0, narration: 0 };
  const proposals = { merges: [], narration: [] };
  /** Groups of facts the model found contradicting each other: not merged, handed to the conflict path (`conflicts.mjs`). */
  const conflicts = [];
  const failures = [];
  const ask = async (request) => callModel({ ...request, timeoutMs: limits.modelTimeoutMs });

  if (!dryRun) await ensureConsolidatedStrategy(call);

  const clusters = (await planClustersOffThread(live, { limits })).slice(0, limits.clustersPerRun);
  const touched = new Set();
  for (const cluster of clusters) {
    const group = cluster.ids.map((id) => byId.get(id)).filter(Boolean);
    let answer;
    try {
      answer = await ask(mergeRequest(group));
    } catch (err) {
      failures.push(`model: ${err.message}`);
      continue;
    }
    const input = toolInput(answer, MERGE_TOOL.name);
    const reported = checkConflicts(group, input);
    const conflicting = new Set(reported.flatMap((c) => c.ids));
    for (const c of reported) conflicts.push({ ...c, scope: cluster.scope });
    for (const merge of checkMerges(group, input, { limits })) {
      if (!merge.dropped && merge.ids.some((id) => conflicting.has(id))) merge.dropped = "a fact reported as contradicting another";
      if (dryRun || merge.dropped) {
        proposals.merges.push({ ...merge, sources: merge.ids.map((id) => byId.get(id)?.text ?? null) });
        continue;
      }
      const sources = merge.ids.map((id) => byId.get(id));
      const documentId = mergedDocumentId(merge.ids);
      const newest = Math.max(...sources.map((f) => lastSeen(f) ?? 0));
      try {
        await call("POST", "/memories", {
          body: {
            async: false,
            items: [{
              content: merge.text,
              context: `Merged by the memory cleanup from ${merge.ids.length} memories`,
              tags: cluster.scope,
              document_id: documentId,
              strategy: CONSOLIDATED_STRATEGY.name,
              metadata: { merged_from: merge.ids.join(",") },
              ...(newest > 0 ? { timestamp: new Date(newest).toISOString() } : {}),
            }],
          },
          timeoutMs: limits.retainTimeoutMs,
        });
      } catch (err) {
        failures.push(`retain ${documentId}: ${err.message}`);
        continue;
      }
      try {
        const stored = await call("GET", `/documents/${encodeURIComponent(documentId)}`);
        if (!(stored?.memory_unit_count > 0)) {
          await call("DELETE", `/documents/${encodeURIComponent(documentId)}`).catch(() => {});
          failures.push(`retain ${documentId}: Hindsight stored no memory from the merged text`);
          continue;
        }
      } catch (err) {
        failures.push(`retain ${documentId}: reading it back failed: ${err.message}`);
        continue;
      }
      counts.mergedInto += 1;
      for (const id of merge.ids) {
        try {
          await call("PATCH", `/memories/${encodeURIComponent(id)}`, { body: { state: "invalidated", reason: `cleanup: merged into ${documentId}` } });
          counts.merged += 1;
          touched.add(id);
        } catch (err) {
          if (err.status !== 404) failures.push(`invalidate ${id}: ${err.message}`);
        }
      }
      log({ level: "info", msg: "memory cleanup merged facts", documentId, sources: merge.ids.length });
    }
  }

  const candidates = narrationCandidates(live.filter((f) => !touched.has(f.id)), { now: now(), limits }).slice(0, limits.narrationPerRun);
  for (let i = 0; i < candidates.length; i += limits.narrationBatch) {
    const batch = candidates.slice(i, i + limits.narrationBatch);
    let answer;
    try {
      answer = await ask(narrationRequest(batch));
    } catch (err) {
      failures.push(`model: ${err.message}`);
      continue;
    }
    const inBatch = new Set(batch.map((f) => f.id));
    // Only a memory the model gave an explicit empty verdict is narration: a memory it skipped, or one it found anything durable in, stays.
    const verdicts = toolInput(answer, NARRATION_TOOL.name)?.verdicts;
    const ids = [...new Set((Array.isArray(verdicts) ? verdicts : []).filter((v) => typeof v?.durable === "string" && v.durable.trim() === "").map((v) => String(v.id)))].filter((id) => inBatch.has(id));
    for (const id of ids) {
      if (dryRun) {
        proposals.narration.push({ id, text: byId.get(id)?.text ?? null });
        continue;
      }
      try {
        await call("PATCH", `/memories/${encodeURIComponent(id)}`, { body: { state: "invalidated", reason: "cleanup: narration of a past session" } });
        counts.narration += 1;
        touched.add(id);
      } catch (err) {
        if (err.status !== 404) failures.push(`invalidate ${id}: ${err.message}`);
      }
    }
  }
  return { counts, proposals, failures, invalidated: touched, conflicts };
}
