import { test } from "node:test";
import assert from "node:assert/strict";
import { CONSOLIDATE_LIMITS, MERGE_TOOL, NARRATION_TOOL, checkMerges, consolidateFacts, mergedDocumentId, narrationCandidates, numbersOf, planClusters, planClustersOffThread } from "./consolidate.mjs";

const NOW = Date.parse("2026-11-18T12:00:00Z");
const ago = (days) => new Date(NOW - days * 86_400_000).toISOString();
const fact = (id, text, over = {}) => ({ id, text, fact_type: "world", tags: ["project:site"], entities: "", mentioned_at: ago(1), ...over });

test("facts that share a rare entity and wording, or two rare entities in another language, are grouped; a shared common entity or another scope is not", () => {
  const facts = [
    fact("a", "PR #691 tracks every schema regeneration with its cost", { entities: "PR #691, schema regeneration", mentioned_at: ago(2) }),
    fact("b", "PR #691 implements full tracking of schema regenerations and their cost", { entities: "PR #691, schema regeneration", mentioned_at: ago(1) }),
    fact("c", "La PR #691 registra ogni rigenerazione dello schema", { entities: "PR #691, schema regeneration", mentioned_at: ago(3) }),
    fact("d", "Lorenzo prefers short answers", { entities: "Lorenzo" }),
    fact("e", "Lorenzo works from Italy", { entities: "Lorenzo" }),
    fact("f", "PR #691 tracks every schema regeneration with its cost", { entities: "PR #691, schema regeneration", tags: ["project:other"] }),
  ];
  const clusters = planClusters(facts);
  assert.deepEqual(clusters.map((c) => [c.scope, c.ids]), [[["project:site"], ["b", "a", "c"]]], "newest first, one scope, the shared-name pair left apart");
});

test("a group never grows past the size cap: the strongest links join first", () => {
  const facts = Array.from({ length: 12 }, (_, i) => fact(`f${i}`, `Release ${i} of the deploy pipeline shipped with tag v1.${i}`, { entities: "deploy pipeline, release tag" }));
  const clusters = planClusters(facts, { limits: { ...CONSOLIDATE_LIMITS, commonEntityMin: 20, maxClusterSize: 5 } });
  assert.ok(clusters.length >= 2);
  assert.ok(clusters.every((c) => c.ids.length <= 5));
});

test("the clustering also runs in a worker thread with the same answer", async () => {
  const facts = [fact("a", "The staging form answers 403 on every submit", { entities: "staging form" }), fact("b", "The staging form answers 403 on each submit, even in production", { entities: "staging form" })];
  assert.deepEqual(await planClustersOffThread(facts), planClusters(facts));
});

test("a merge passes only with ids of its group, two or more, each once, a text, and every number of its sources", () => {
  const group = [fact("a", "Sprint 2026-18 weighs about 70 points"), fact("b", "Sprint 2026-18 weight estimated at 70 points on October 05, 2026"), fact("c", "Something else")];
  const merges = checkMerges(group, {
    merges: [
      { ids: ["a", "b"], text: "[a] (world, 2026-11-17) Sprint 2026-18 weighs about 70 points (estimate of October 5, 2026)" },
      { ids: ["a", "c"], text: "x 2026 18 70" },
      { ids: ["c"], text: "alone" },
      { ids: ["c", "zz"], text: "foreign" },
    ],
  });
  assert.deepEqual(merges.map((m) => m.dropped ?? "ok"), ["ok", "a fact already in another merge", "fewer than two facts", "an id that is not in the group"]);
  assert.equal(merges[0].text, "Sprint 2026-18 weighs about 70 points (estimate of October 5, 2026)", "the opening of an input line the model copied is not part of the memory");
  const lost = checkMerges(group, { merges: [{ ids: ["a", "b"], text: "Sprint 2026-18 weighs about 70 points" }] });
  assert.match(lost[0].dropped, /numbers of the sources missing from the text: 5/, "the date of the estimate would be lost");
  assert.deepEqual([...numbersOf("v1.05 on 2026-11-05")], ["1", "5", "2026", "11"]);
});

test("narration is found among experiences by their opening words, in English and Italian, and the model decides; a world fact or a rule about agents is not a candidate", () => {
  const exp = (id, text) => fact(id, text, { fact_type: "experience", mentioned_at: ago(30) });
  const facts = [exp("n1", "Assistant merged 10 issues to main"), exp("n2", "L'assistente ha aperto la PR #12"), exp("n3", "The agent pushed the branch"), exp("k", "Agents must never push to main"), fact("w", "Assistant tools time out after 60 s")];
  assert.deepEqual(narrationCandidates(facts, { now: NOW }).map((f) => f.id), ["n1", "n2", "n3"]);
  assert.deepEqual(narrationCandidates([fact("r", "Assistant merged 2 issues", { fact_type: "experience", mentioned_at: ago(3) })], { now: NOW }), [], "last week's work is still how a session picks up");
});

/** A fake bank: records every call; `failRetain` answers the retain with 500, `emptyRetain` stores a document with no memory in it. */
function fakeBank({ failRetain = false, emptyRetain = false, strategies = {} } = {}) {
  const calls = [];
  const call = async (method, path, options = {}) => {
    calls.push({ method, path, body: options.body });
    if (path === "/config" && method === "GET") return { bank_id: "sam", config: { retain_strategies: strategies } };
    if (path === "/memories" && method === "POST" && failRetain) throw Object.assign(new Error("POST /memories answered 500"), { status: 500 });
    if (path.startsWith("/documents/") && method === "GET") return { id: decodeURIComponent(path.slice(11)), memory_unit_count: emptyRetain ? 0 : 1 };
    return {};
  };
  return { call, calls };
}

const answering = (byTool) => async (request) => ({ stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: byTool[request.toolChoice](request) }] });

test("a merge is stored as a new verbatim memory first, and only then are its sources invalidated with the document's name; narration is invalidated", async () => {
  const facts = [
    fact("a", "PR #691 tracks every schema regeneration with its cost", { entities: "PR #691, schema regeneration", mentioned_at: ago(3) }),
    fact("b", "PR #691 implements tracking of schema regenerations and their cost", { entities: "PR #691, schema regeneration", mentioned_at: ago(1) }),
    fact("n", "Assistant merged 10 issues to main", { fact_type: "experience", mentioned_at: ago(30) }),
  ];
  const bank = fakeBank({ strategies: { fast: { retain_extraction_mode: "concise" } } });
  const model = answering({
    [MERGE_TOOL.name]: () => ({ merges: [{ ids: ["a", "b"], text: "PR #691 tracks every schema regeneration and its cost." }] }),
    [NARRATION_TOOL.name]: () => ({ verdicts: [{ id: "n", durable: "" }, { id: "not-asked", durable: "" }, { id: "kept", durable: "a lesson" }] }),
  });
  const done = await consolidateFacts({ call: bank.call, callModel: model, facts, now: () => NOW });
  assert.deepEqual(done.counts, { merged: 2, mergedInto: 1, narration: 1 });
  assert.deepEqual(done.failures, []);
  const writes = bank.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(writes, ["PATCH /config", "POST /memories", "PATCH /memories/a", "PATCH /memories/b", "PATCH /memories/n"]);
  assert.deepEqual(bank.calls[1].body, { updates: { retain_strategies: { fast: { retain_extraction_mode: "concise" }, consolidated: { retain_extraction_mode: "verbatim" } } } }, "the bank's other strategies are kept");
  const item = bank.calls[2].body.items[0];
  assert.equal(bank.calls[2].body.async, false, "stored before anything is invalidated");
  assert.equal(item.strategy, "consolidated");
  assert.equal(item.document_id, mergedDocumentId(["b", "a"]));
  assert.deepEqual(item.tags, ["project:site"]);
  assert.equal(item.timestamp, ago(1), "as recent as its newest source");
  assert.deepEqual(item.metadata, { merged_from: "a,b" });
  const patches = bank.calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/memories/"));
  assert.deepEqual(patches[0].body, { state: "invalidated", reason: `cleanup: merged into ${item.document_id}` });
  assert.deepEqual(patches[2].body, { state: "invalidated", reason: "cleanup: narration of a past session" });
});

test("a merge whose memory could not be stored invalidates nothing; a dry run writes nothing at all", async () => {
  const facts = [fact("a", "PR #691 tracks schema regeneration cost", { entities: "PR #691, schema regeneration" }), fact("b", "PR #691 tracks the cost of schema regenerations", { entities: "PR #691, schema regeneration" })];
  const model = answering({ [MERGE_TOOL.name]: () => ({ merges: [{ ids: ["a", "b"], text: "PR #691 tracks the cost of every schema regeneration." }] }), [NARRATION_TOOL.name]: () => ({ verdicts: [] }) });
  const limits = CONSOLIDATE_LIMITS;
  const failing = fakeBank({ failRetain: true, strategies: { consolidated: { retain_extraction_mode: "verbatim" } } });
  const done = await consolidateFacts({ call: failing.call, callModel: model, facts, limits });
  assert.deepEqual(done.counts, { merged: 0, mergedInto: 0, narration: 0 });
  assert.match(done.failures[0], /retain consolidated-.*500/);
  assert.ok(!failing.calls.some((c) => c.method === "PATCH"), "the strategy was there and no source was touched");
  const empty = fakeBank({ emptyRetain: true, strategies: { consolidated: { retain_extraction_mode: "verbatim" } } });
  const none = await consolidateFacts({ call: empty.call, callModel: model, facts, limits });
  assert.deepEqual(none.counts, { merged: 0, mergedInto: 0, narration: 0 });
  assert.match(none.failures[0], /retain consolidated-.*stored no memory/);
  assert.ok(!empty.calls.some((c) => c.method === "PATCH"), "a merge Hindsight stored nothing from keeps its sources");
  assert.deepEqual(empty.calls.filter((c) => c.method === "DELETE").map((c) => c.path), [`/documents/${mergedDocumentId(["a", "b"])}`], "and its empty document is removed");
  const dry = fakeBank();
  const proposed = await consolidateFacts({ call: dry.call, callModel: model, facts, limits, dryRun: true });
  assert.deepEqual(dry.calls, []);
  assert.deepEqual(proposed.proposals.merges.map((m) => m.ids), [["a", "b"]]);
});
