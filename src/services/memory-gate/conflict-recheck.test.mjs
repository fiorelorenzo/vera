import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConflictStore, listDismissedConflicts, listOpenConflicts, listSettledConflicts, undoSettled } from "./conflicts.mjs";
import { DISMISSED_REASON, RECHECK_LIMITS, needsRecheck, recheckOpenRecords } from "./conflict-recheck.mjs";
import { dryRunRecheck, formatRecheckReport } from "./conflicts-dry-run.mjs";

const NOW = Date.parse("2026-12-20T09:00:00Z");
const DAY = 86_400_000;
const ago = (days) => new Date(NOW - days * DAY).toISOString();

const side = (id, text, days = 5) => ({ id, text, type: "world", date: ago(days), tags: ["project:harbour"] });

/** An open question as an older version of the cleanup wrote it: no proof. */
const record = (id, a, b, over = {}) => ({
  id,
  a: side(`${id}-a`, a, 9),
  b: side(`${id}-b`, b, 3),
  class: "detail_mismatch",
  reason: "r",
  priority: 2,
  state: "open",
  source: "scan",
  eligible: false,
  createdAt: ago(8),
  updatedAt: ago(8),
  ...over,
});

// Noise of the shapes the first live runs produced, with invented words: two texts of one topic that both hold.
const NOISE = {
  lists: ["The orchard crates are tracked in the repositories barn-alpha, barn-beta and barn-gamma", "As of 2026-09-10 the seasonal crates are no longer planned on a board"],
  queue: ["Each lantern build blocks the shared build queue for about forty minutes", "The tide fix went out to production before the lantern build finished"],
  cadence: ["The harbour posts go out on Monday and Friday at 18:30", "Publish the harbour posts on Monday and Friday at 18:30"],
};
// A real contradiction: one attribute, two values.
const REAL = ["The harbour licence costs 120 euros a year", "The harbour licence now costs 150 euros a year"];

/** The memory model double: each pair is answered by the memory id of its A side (`table`); a missing entry is the whole text of each side (a proof), `null` is no quote. */
function modelDouble(table = {}) {
  const asked = [];
  const callModel = async (request) => {
    assert.equal(request.toolChoice, "confirm_contradiction", "the re-check asks the one question");
    const text = request.messages[0].content;
    const id = /^A \[([^\]]+)\]/.exec(text)[1];
    asked.push(id);
    const bodyOf = (tag) => new RegExp(`^${tag} (?:\\[[^\\]]+\\] )?\\([^)]*\\) (.*)$`, "m").exec(text)[1];
    const given = table[id];
    if (given instanceof Error) throw given;
    const input = given === null ? { attribute: "", quoteA: "", quoteB: "" } : given ?? { attribute: "the subject", quoteA: bodyOf("A"), quoteB: bodyOf("B"), valueA: bodyOf("A").split(" ").pop(), valueB: bodyOf("B").split(" ").pop() };
    return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input }] };
  };
  return { callModel, asked };
}

const withStore = async (run) => {
  const dir = mkdtempSync(join(tmpdir(), "memory-recheck-"));
  try {
    return await run(createConflictStore(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const seed = (store, ...records) => store.update("sam", (data) => { for (const r of records) data.records[r.id] = r; });
const stateOf = (store, id) => store.read("sam").records[id].state;
const recheck = (store, model, over = {}) => recheckOpenRecords({ store, bank: "sam", callModel: model.callModel, now: () => NOW, ...over });
/** The answer to a pair of the noise shapes: no quote, the model found no two values of one attribute. */
const noQuotes = Object.fromEntries(["lists", "queue", "cadence"].map((k) => [`${k}-a`, null]));

test("noise made before the proof existed is closed as dismissed, a real contradiction keeps its proof and stays a question", async () => {
  await withStore(async (store) => {
    seed(store,
      record("lists", ...NOISE.lists, { source: "merge", class: "stale_state" }),
      record("queue", ...NOISE.queue, { source: "scan" }),
      record("real", ...REAL, { attribute: "licence price", class: "superseded" }),
    );
    const model = modelDouble({ ...noQuotes, "real-a": { attribute: "licence price", valueA: "120 euros", valueB: "150 euros", quoteA: "licence costs 120 euros a year", quoteB: "licence now costs 150 euros a year" } });
    const done = await recheck(store, model);
    assert.deepEqual([done.counts.conflictsRechecked, done.counts.conflictsDismissed, done.counts.conflictsProven], [3, 2, 1]);
    assert.deepEqual(["lists", "queue", "real"].map((id) => stateOf(store, id)), ["dismissed", "dismissed", "open"]);
    const dismissed = store.read("sam").records.lists;
    assert.equal(dismissed.dismissed.reason, DISMISSED_REASON);
    assert.equal(dismissed.dismissed.at, new Date(NOW).toISOString());
    assert.equal(dismissed.answer, undefined, "never the person's answer");
    const kept = store.read("sam").records.real;
    assert.equal(kept.proof.ok, true);
    assert.equal(kept.proof.quoteA, "licence costs 120 euros a year");
    assert.deepEqual(listOpenConflicts(store, "sam").map((r) => r.id), ["real"]);
    assert.deepEqual(listDismissedConflicts(store, "sam").map((r) => r.id).sort(), ["lists", "queue"]);
    assert.deepEqual(listSettledConflicts(store, "sam"), [], "a dismissal is no settlement: no count of changes includes it");
  });
});

test("two texts that say the same thing never pass, even when the model quotes the same words from both", async () => {
  await withStore(async (store) => {
    seed(store, record("cadence", ...NOISE.cadence, { source: "skill", class: "detail_mismatch" }));
    const model = modelDouble({ "cadence-a": { attribute: "posting days", valueA: "Monday and Friday", valueB: "Monday and Friday", quoteA: "on Monday and Friday at 18:30", quoteB: "on Monday and Friday at 18:30" } });
    await recheck(store, model);
    assert.equal(stateOf(store, "cadence"), "dismissed", "a span in both texts is a quote of neither");
  });
});

test("a record the person answered or put off is never touched or even asked about; a reopened one neither; an undone one is checked like any other", async () => {
  await withStore(async (store) => {
    seed(store,
      record("answered", ...NOISE.lists, { state: "answered", answer: { kind: "both" } }),
      record("deferred", ...NOISE.queue, { deferredAt: ago(2) }),
      record("reopened", ...NOISE.cadence, { reopenedAt: ago(1) }),
      record("proven", ...REAL, { proof: { ok: true } }),
      record("undone", ...NOISE.lists, { undoneAt: ago(1), createdAt: ago(7) }),
    );
    const model = modelDouble({ "undone-a": null });
    const done = await recheck(store, model);
    assert.deepEqual(model.asked, ["undone-a"]);
    assert.deepEqual(["answered", "deferred", "reopened", "proven", "undone"].map((id) => stateOf(store, id)), ["answered", "open", "open", "open", "dismissed"]);
    assert.deepEqual(done.skipped, { proven: 1, putOff: 1, reopened: 1 });
    assert.ok(!needsRecheck(store.read("sam").records.deferred) && !needsRecheck(store.read("sam").records.answered));
  });
});

test("a run checks at most its cap, the oldest records first, and the rest wait for the next run", async () => {
  await withStore(async (store) => {
    seed(store,
      record("new", ...NOISE.lists, { createdAt: ago(1) }),
      record("mid", ...NOISE.queue, { createdAt: ago(5) }),
      record("old", ...NOISE.cadence, { createdAt: ago(9) }),
    );
    const limits = { ...RECHECK_LIMITS, callsPerRun: 2 };
    const model = modelDouble({ "old-a": null, "mid-a": null, "new-a": null });
    const first = await recheck(store, model, { limits });
    assert.deepEqual(model.asked, ["old-a", "mid-a"]);
    assert.equal(first.counts.conflictsRecheckPending, 1);
    const next = modelDouble({ "new-a": null });
    await recheck(store, next, { limits });
    assert.deepEqual(next.asked, ["new-a"], "what was dismissed is not asked again");
    assert.deepEqual(["old", "mid", "new"].map((id) => stateOf(store, id)), ["dismissed", "dismissed", "dismissed"]);
  });
});

test("a model call that failed leaves the record open and unproven, and is reported; the next run asks again", async () => {
  await withStore(async (store) => {
    seed(store, record("lists", ...NOISE.lists), record("queue", ...NOISE.queue));
    const done = await recheck(store, modelDouble({ "lists-a": new Error("model answered 503"), "queue-a": null }));
    assert.deepEqual([stateOf(store, "lists"), stateOf(store, "queue")], ["open", "dismissed"]);
    assert.equal(store.read("sam").records.lists.proof, undefined);
    assert.match(done.failures[0], /lists/);
    const again = modelDouble({ "lists-a": null });
    await recheck(store, again);
    assert.deepEqual(again.asked, ["lists-a"]);
  });
});

test("an answer from the model with no tool call is a failed call, not a verdict of no contradiction", async () => {
  await withStore(async (store) => {
    seed(store, record("lists", ...NOISE.lists));
    const done = await recheckOpenRecords({ store, bank: "sam", callModel: async () => ({ stopReason: "max_tokens", content: [] }), now: () => NOW });
    assert.equal(stateOf(store, "lists"), "open");
    assert.equal(done.failures.length, 1);
  });
});

test("undoing a dismissal reopens the question as it was, and the re-check never looks at it again", async () => {
  await withStore(async (store) => {
    seed(store, record("lists", ...NOISE.lists));
    await recheck(store, modelDouble({ "lists-a": null }));
    assert.equal(stateOf(store, "lists"), "dismissed");
    const patches = [];
    await undoSettled({ store, call: async (...args) => patches.push(args), bank: "sam", id: "lists", by: "person-1", now: () => NOW + 1000 });
    assert.deepEqual(patches, [], "no memory was invalidated, so none is restored");
    const reopened = store.read("sam").records.lists;
    assert.equal(reopened.state, "open");
    assert.equal(reopened.reopenedBy, "person-1");
    assert.equal(reopened.dismissed, undefined);
    assert.deepEqual(listOpenConflicts(store, "sam").map((r) => r.id), ["lists"]);
    const model = modelDouble({});
    await recheck(store, model);
    assert.deepEqual(model.asked, []);
    await assert.rejects(undoSettled({ store, call: async () => {}, bank: "sam", id: "lists" }), /not settled by the cleanup/, "an open question cannot be undone");
  });
});

test("a question about a rule or a skill is checked with the memory and the passage; a rule's open proposal is refused before the record closes, and left alone when that fails", async () => {
  await withStore(async (store) => {
    const library = (id, kind, over) => record(id, "Posts go out on Monday and Friday at 18:30 for the harbour client", "Publish the harbour posts on Monday and Friday at 18:30", { kind, class: kind === "rule" ? "rule_conflict" : "skill_conflict", source: kind, priority: 0, ...over });
    seed(store,
      library("rule-ok", "rule", { rule: { target: "rules.md", proposal: "p-1", before: "x", after: "y" } }),
      library("rule-down", "rule", { rule: { target: "rules.md", proposal: "p-2", before: "x", after: "y" }, createdAt: ago(7) }),
      library("skill", "skill", { skill: { scope: "library", name: "weekly-report", oldText: "x", newText: "y" }, createdAt: ago(6) }),
    );
    const decisions = [];
    const library_ = { decide: async (bank, id, decision, why) => { decisions.push([bank, id, decision]); if (id === "p-2") throw Object.assign(new Error("the skills service did not answer"), { status: 503 }); } };
    const requests = [];
    const callModel = async (request) => {
      requests.push(request.messages[0].content);
      return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: { attribute: "", quoteA: "", quoteB: "" } }] };
    };
    const done = await recheckOpenRecords({ store, bank: "sam", callModel, library: library_, now: () => NOW });
    assert.match(requests[0], /^A \[rule-ok-a\] \(memory, recorded \d{4}-\d{2}-\d{2}\) Posts go out/);
    assert.match(requests[0], /\nB \(passage of rule rules\.md, last changed \d{4}-\d{2}-\d{2}\) Publish the harbour posts/);
    assert.match(requests[2], /passage of skill weekly-report/);
    assert.deepEqual(decisions, [["sam", "p-1", "refuse"], ["sam", "p-2", "refuse"]]);
    assert.deepEqual(["rule-ok", "rule-down", "skill"].map((id) => stateOf(store, id)), ["dismissed", "open", "dismissed"]);
    assert.match(done.failures[0], /rule-down.*refused/);
    // The person reopens the rule's question: its proposal was refused, so it has none and a look at the proposal never puts the memory away.
    await undoSettled({ store, call: async () => {}, bank: "sam", id: "rule-ok", now: () => NOW });
    assert.deepEqual(store.read("sam").records["rule-ok"].rule, { target: "rules.md", proposal: null, before: "x", after: null });
  });
});

test("the dry run asks the same single-pair check on the same records, prints the verdict with both quotes and whether each was found, and writes nothing", async () => {
  await withStore(async (store) => {
    seed(store,
      record("lists", ...NOISE.lists, { createdAt: ago(9) }),
      record("real", ...REAL, { createdAt: ago(8), attribute: "licence price" }),
      record("deferred", ...NOISE.queue, { deferredAt: ago(1) }),
    );
    const before = JSON.stringify(store.read("sam").records);
    const model = modelDouble({ "lists-a": { attribute: "crates", valueA: "barn-delta", valueB: "no longer planned", quoteA: "the repositories barn-delta", quoteB: "no longer planned on a board" }, "real-a": { attribute: "licence price", valueA: "120 euros", valueB: "150 euros", quoteA: "licence costs 120 euros a year", quoteB: "licence now costs 150 euros a year" } });
    const report = await dryRunRecheck({ callModel: model.callModel, store, bank: "sam", now: () => NOW });
    assert.deepEqual(model.asked, ["lists-a", "real-a"]);
    assert.deepEqual(report.results.map((r) => [r.id, r.outcome]), [["lists", "dismiss"], ["real", "stays"]]);
    assert.equal(report.summary.wouldDismiss, 1);
    assert.equal(report.summary.putOff, 1);
    assert.equal(JSON.stringify(store.read("sam").records), before, "nothing is written");
    const text = formatRecheckReport(report);
    assert.match(text, /WOULD BE CLOSED as not a contradiction on re-check/);
    assert.match(text, /quote of A: "the repositories barn-delta" \(NOT a valid span of A\)/);
    assert.match(text, /quote of B: "licence now costs 150 euros a year" \(found in B\)/);
    assert.match(text, /value of A: "barn-delta"; value of B: "no longer planned"/);
    assert.match(text, /2 open questions checked again, 1 would stay, 1 would be closed as not a contradiction/);
  });
});
