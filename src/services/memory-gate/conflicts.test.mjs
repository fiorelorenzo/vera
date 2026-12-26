import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFLICT_CLASSES, CONFLICT_LIMITS, answerConflict, confirmMemory, confirmedChecker, checkConfirmation, checkContradiction, valueKey, conflictRequest, createConflictStore, checkVerdicts, findConflicts, isInOpenConflict, listOpenConflicts, listSettledConflicts, pairKey, planConflictPairs, quoteFoundIn, undoSettled } from "./conflicts.mjs";
import { dryRunConflicts, formatReport, readOnly } from "./conflicts-dry-run.mjs";
import { MERGE_TOOL, NARRATION_TOOL, consolidateFacts } from "./consolidate.mjs";

const NOW = Date.parse("2026-12-19T12:00:00Z");
const DAY = 86_400_000;
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const fact = (id, text, over = {}) => ({ id, text, fact_type: "world", tags: ["project:site"], entities: "", mentioned_at: ago(1), ...over });

const TAILS = ["Friday noon", "Tuesday dusk", "Sunday dawn", "Thursday night", "Wednesday lunch", "Saturday brunch"];
const NOUNS = ["zebra stripes ledger", "walnut harvest barrel", "harbour tide almanac", "quartz crystal mine", "lantern festival route", "meadow orchard fence"];

/** A pair of one subject: an older memory under one tag and a newer one under another, sharing the entity `subject` and some wording. */
const pairOf = (n, { olderDays = 10, newerDays = 2, olderOver = {}, newerOver = {} } = {}) => [
  fact(`a${n}`, `The ${NOUNS[n]} runs on Monday`, { entities: `subject${n}`, tags: ["project:alpha"], mentioned_at: ago(olderDays), ...olderOver }),
  fact(`b${n}`, `The ${NOUNS[n]} moved to ${TAILS[n]}`, { entities: `subject${n}`, tags: ["project:beta"], mentioned_at: ago(newerDays), ...newerOver }),
];

/** The values the double gives: the last word of each text, which the pairs of these tests end on differently. */
const lastWords = (a, b) => ({ valueA: a.trim().split(" ").pop(), valueB: b.trim().split(" ").pop() });

/** The memory model double: reads the pairs of a request and answers by `table["<older id>><newer id>"]` (a verdict object), `none` for the others. */
function modelDouble(table) {
  const asked = [];
  const confirms = [];
  const proofs = [];
  const callModel = async (request) => {
    const text = request.messages[0].content;
    if (request.toolChoice === "confirm_replacement") {
      // The confirm pass: one pair. Unless the table's `confirm` says otherwise, the double quotes the whole text of each memory.
      const [, a, b] = /\nA \[([^\]]+)\][^\n]*\nB \[([^\]]+)\]/.exec(text);
      confirms.push(`${a}>${b}`);
      const bodyOf = (tag) => new RegExp(`^${tag} \\[[^\\]]+\\] \\([^)]*\\) (.*)$`, "m").exec(text)[1];
      const input = table[`${a}>${b}`]?.confirm ?? { oldQuote: bodyOf("A"), newQuote: bodyOf("B") };
      return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input }] };
    }
    if (request.toolChoice === "confirm_contradiction") {
      // The proof: one pair. Unless the table's `proof` says otherwise (an object of quotes, or `null` for none), the double quotes the whole text of each memory.
      const [, a, b] = /(?:^|\n)A \[([^\]]+)\][^\n]*\nB \[([^\]]+)\]/.exec(text);
      proofs.push(`${a}>${b}`);
      const bodyOf = (tag) => new RegExp(`^${tag} \\[[^\\]]+\\] \\([^)]*\\) (.*)$`, "m").exec(text)[1];
      const given = table[`${a}>${b}`]?.proof;
      const input = given === null ? { attribute: "", quoteA: "", quoteB: "" } : given ?? { attribute: "the subject's state", quoteA: bodyOf("A"), quoteB: bodyOf("B"), ...lastWords(bodyOf("A"), bodyOf("B")) };
      return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input }] };
    }
    const verdicts = [];
    for (const m of text.matchAll(/(P\d+)\nA \[([^\]]+)\][^\n]*\nB \[([^\]]+)\]\)? ?[^\n]*/g)) {
      asked.push(`${m[2]}>${m[3]}`);
      const given = table[`${m[2]}>${m[3]}`];
      // A verdict that says the newer memory replaces the older quotes, unless the table says otherwise, the last three words of B (never a phrase of A).
      const lastThree = m[0].split("\n")[2].trim().split(" ").slice(-3).join(" ");
      verdicts.push({ pair: m[1], olderId: m[2], newerId: m[3], ...(given ? { sameSubject: true, bothCanHold: false, newerReplaces: false, clearFromText: false, attribute: "the subject's state", ...(given.newerReplaces === true ? { replacingQuote: lastThree } : {}), ...given } : { class: "no_conflict" }) });
    }
    return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: { verdicts } }] };
  };
  return { callModel, asked, confirms, proofs };
}

function fakeBank({ failPatch = false } = {}) {
  const calls = [];
  const call = async (method, path, options = {}) => {
    calls.push({ method, path, body: options.body });
    if (failPatch && method === "PATCH") throw Object.assign(new Error("PATCH answered 500"), { status: 500 });
    if (path === "/config" && method === "GET") return { config: { retain_strategies: { consolidated: { retain_extraction_mode: "verbatim" } } } };
    if (path.startsWith("/documents/") && method === "GET") return { memory_unit_count: 1 };
    return {};
  };
  return { call, calls, patches: () => calls.filter((c) => c.method === "PATCH") };
}

const withStore = async (run) => {
  const dir = mkdtempSync(join(tmpdir(), "memory-conflicts-"));
  try {
    return await run(createConflictStore(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const step = (over) => ({ bank: "sam", now: () => NOW, ...over });

test("a contradicting pair saved under two different tags is a candidate in one run, newest first; a judged pair and an unrelated memory are not", async () => {
  await withStore(async (store) => {
    const [oldA, newA] = pairOf(1);
    const facts = [oldA, newA, fact("other", "Lunch is at noon on Sundays", { entities: "lunch", tags: ["project:alpha"] })];
    assert.deepEqual(planConflictPairs(facts).pairs.map((p) => [p.a, p.b]), [["a1", "b1"]]);
    assert.deepEqual(planConflictPairs(facts, { judged: [pairKey("b1", "a1")] }).pairs, [], "a judged pair is never offered again, whichever side is named first");

    const { callModel, asked } = modelDouble({ "a1>b1": { class: "real_conflict", reason: "two slots" } });
    const bank = fakeBank();
    const done = await findConflicts(step({ call: bank.call, callModel, facts, store }));
    assert.deepEqual(asked, ["a1>b1"], "older first, tags of both sides irrelevant");
    assert.equal(done.counts.conflictsFound, 1);
    const [record] = listOpenConflicts(store, "sam");
    assert.deepEqual([record.a.tags, record.b.tags], [["project:alpha"], ["project:beta"]], "the record keeps both memories with their tags");
  });
});

test("a backlog larger than the cap of model calls is covered over several runs, newest first, and a covered archive costs no model call", async () => {
  await withStore(async (store) => {
    const facts = [1, 2, 3, 4, 5].flatMap((n) => pairOf(n, { newerDays: n }));
    const table = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`a${n}>b${n}`, { class: "real_conflict", reason: "x" }]));
    const limits = { ...CONFLICT_LIMITS, callsPerRun: 1, pairsPerCall: 2 };
    const seen = [];
    for (const expected of [2, 2, 1]) {
      const { callModel, asked } = modelDouble(table);
      const done = await findConflicts(step({ call: fakeBank().call, callModel, facts, store, limits }));
      assert.equal(done.counts.conflictModelCalls, 1);
      assert.equal(asked.length, expected);
      seen.push(...asked);
    }
    assert.deepEqual(seen, ["a1>b1", "a2>b2", "a3>b3", "a4>b4", "a5>b5"], "the newest memories first");
    assert.equal(listOpenConflicts(store, "sam").length, 5);
    const last = modelDouble(table);
    const done = await findConflicts(step({ call: fakeBank().call, callModel: last.callModel, facts, store, limits }));
    assert.deepEqual([done.counts.conflictModelCalls, last.asked.length, done.counts.conflictPairsPending], [0, 0, 0]);
  });
});

test("six pairs are classified into the six classes, and a second run (or a forgotten judgement) never makes a second record for a pair", async () => {
  await withStore(async (store) => {
    const facts = CONFLICT_CLASSES.flatMap((_, i) => pairOf(i));
    const table = Object.fromEntries(CONFLICT_CLASSES.map((cls, i) => [`a${i}>b${i}`, { class: cls, reason: `why ${cls}`, newerReplaces: false, topic: i === 3 ? "behaviour" : "other" }]));
    const first = modelDouble(table);
    await findConflicts(step({ call: fakeBank().call, callModel: first.callModel, facts, store }));
    const classOf = Object.fromEntries(Object.values(store.read("sam").records).map((r) => [r.a.id, r.class]));
    assert.deepEqual(CONFLICT_CLASSES.map((_, i) => classOf[`a${i}`]), CONFLICT_CLASSES);
    const second = modelDouble(table);
    await findConflicts(step({ call: fakeBank().call, callModel: second.callModel, facts, store }));
    assert.deepEqual(second.asked, [], "judged pairs are not asked again");
    // Even with the judgements lost, the pair has one record: its key is the same whichever run finds it.
    rmSync(join(store.dir, "sam.judged.json"));
    const third = modelDouble(table);
    const done = await findConflicts(step({ call: fakeBank().call, callModel: third.callModel, facts, store }));
    assert.equal(third.asked.length, 6);
    assert.equal(done.counts.conflictsFound, 0);
    assert.equal(Object.keys(store.read("sam").records).length, 6);
  });
});

test("a merge group whose facts changed state is not merged: it yields no memory and its pair becomes a conflict record; a group that only repeats still merges", async () => {
  const group = [
    fact("a", "The relay is disconnected since the update", { entities: "relay, update", mentioned_at: ago(5) }),
    fact("b", "The relay is connected again since the update", { entities: "relay, update", mentioned_at: ago(1) }),
  ];
  const bank = fakeBank();
  const model = async (request) => ({ stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: request.toolChoice === MERGE_TOOL.name ? { merges: [{ ids: ["a", "b"], text: "The relay is connected again since the update." }], conflicts: [{ ids: ["a", "b"], reason: "disconnected, then connected" }] } : request.toolChoice === NARRATION_TOOL.name ? { verdicts: [] } : {} }] });
  const merged = await consolidateFacts({ call: bank.call, callModel: model, facts: group, now: () => NOW });
  assert.deepEqual(merged.counts, { merged: 0, mergedInto: 0, narration: 0 });
  assert.ok(!bank.calls.some((c) => c.path === "/memories"), "no merged memory is stored");
  assert.ok(!bank.calls.some((c) => c.method === "PATCH" && c.path.startsWith("/memories/")), "no source is invalidated");
  assert.deepEqual(merged.conflicts.map((c) => c.ids), [["a", "b"]]);

  await withStore(async (store) => {
    // The pair shares nothing the scan would find under two tags: only the merge step's report brings it in.
    const { callModel, asked } = modelDouble({ "a>b": { class: "stale_state", reason: "reconnected", newerReplaces: true, clearFromText: true, proof: { attribute: "relay state", valueA: "alpha", valueB: "beta", quoteA: "alpha one two three", quoteB: "beta one two three" } } });
    await findConflicts(step({ call: bank.call, callModel, facts: group.map((f, i) => ({ ...f, entities: "", text: `${["alpha", "beta"][i]} one two three` })), store, seeds: merged.conflicts }));
    assert.deepEqual(asked, ["a>b"]);
    assert.equal(Object.values(store.read("sam").records)[0].source, "merge");
  });
});

test("a stale pair is settled with the older memory invalidated and restorable; a detail mismatch, a flat denial and equal dates stay open", async () => {
  await withStore(async (store) => {
    const facts = [...pairOf(1), ...pairOf(2), ...pairOf(3), ...pairOf(4, { olderDays: 3, newerDays: 3 })];
    const { callModel } = modelDouble({
      "a1>b1": { class: "stale_state", reason: "the channel is back", newerReplaces: true, clearFromText: true },
      "a2>b2": { class: "detail_mismatch", reason: "two numbers", newerReplaces: true, clearFromText: true },
      "a3>b3": { class: "superseded", reason: "maybe", newerReplaces: false },
      "a4>b4": { class: "superseded", reason: "same instant", newerReplaces: true, clearFromText: true },
    });
    const bank = fakeBank();
    const done = await findConflicts(step({ call: bank.call, callModel, facts, store }));
    assert.equal(done.counts.conflictsSettled, 1);
    assert.deepEqual(bank.patches().map((c) => [c.path, c.body.state]), [["/memories/a1", "invalidated"]], "the older side only, never deleted");
    assert.match(bank.patches()[0].body.reason, /^cleanup: a stale state by b1 \(the subject.s state\): the channel is back \(older: "The walnut harvest barrel runs on Monday"; newer: "The walnut harvest barrel moved to Tuesday dusk"\)/);
    assert.deepEqual(listOpenConflicts(store, "sam").map((r) => r.id).sort(), ["a2", "a3", "a4"].map((o, i) => pairKey(o, `b${i + 2}`)).sort());
    const [settled] = listSettledConflicts(store, "sam");
    assert.equal(settled.a.id, "a1");

    const undo = fakeBank();
    await undoSettled({ store, call: undo.call, bank: "sam", id: settled.id, now: () => NOW });
    assert.deepEqual(undo.patches().map((c) => [c.path, c.body.state]), [["/memories/a1", "valid"]]);
    assert.equal(store.read("sam").records[settled.id].state, "open", "it becomes a question");
    const again = fakeBank();
    await findConflicts(step({ call: again.call, callModel, facts, store }));
    assert.deepEqual(again.patches(), [], "the cleanup does not settle what the person undid");
    await assert.rejects(undoSettled({ store, call: undo.call, bank: "sam", id: pairKey("a2", "b2") }), /not settled/);
  });
});

test("a confirmed memory stays valid and a newer memory contradicting it opens a conflict instead of winning by recency", async () => {
  await withStore(async (store) => {
    const facts = pairOf(1);
    confirmMemory(store, "sam", "a1", { by: "the person", now: () => NOW });
    const { callModel } = modelDouble({ "a1>b1": { class: "superseded", reason: "a newer slot", newerReplaces: true, clearFromText: true } });
    const bank = fakeBank();
    const done = await findConflicts(step({ call: bank.call, callModel, facts, store, isConfirmed: confirmedChecker(store, "sam") }));
    assert.deepEqual(bank.patches(), [], "the confirmed memory is not invalidated");
    assert.equal(done.counts.conflictsSettled, 0);
    assert.equal(listOpenConflicts(store, "sam").length, 1, "and the pair is a question");
    assert.equal(confirmedChecker(store, "sam")({ id: "x", document_id: "d" }), false);
  });
});

test("answers: keep one side, both, a rewrite only on a yes, one of the person's own, later; each confirms what stays and nothing is deleted", async () => {
  await withStore(async (store) => {
    const facts = [1, 2, 3, 4, 5].flatMap((n) => pairOf(n));
    const table = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`a${n}>b${n}`, { class: n === 3 ? "different_context" : "real_conflict", reason: "r", rewrite: n === 3 ? "Reports run Monday in spring and Friday after" : undefined, topic: n === 5 ? "behaviour" : n === 4 ? "money_dates" : "other" }]));
    await findConflicts(step({ call: fakeBank().call, callModel: modelDouble(table).callModel, facts, store }));
    const id = (n) => pairKey(`a${n}`, `b${n}`);
    assert.deepEqual(listOpenConflicts(store, "sam").slice(0, 2).map((r) => r.a.id), ["a5", "a4"], "what changes behaviour first, then money and dates");
    assert.deepEqual([...isInOpenConflict(store, "sam", ["a1", "zzz"]).keys()], ["a1"]);

    const keepA = fakeBank();
    await answerConflict({ store, call: keepA.call, bank: "sam", id: id(1), answer: { kind: "keep_a" }, by: "the person", now: () => NOW });
    assert.deepEqual(keepA.patches().map((c) => c.path), ["/memories/b1"]);
    const keepB = fakeBank();
    await answerConflict({ store, call: keepB.call, bank: "sam", id: id(2), answer: { kind: "keep_b" }, now: () => NOW });
    assert.deepEqual(keepB.patches().map((c) => c.path), ["/memories/a2"]);
    let checker = confirmedChecker(store, "sam");
    assert.deepEqual([checker({ id: "a1" }), checker({ id: "b1" }), checker({ id: "b2" })], [true, false, true]);

    const bothNo = fakeBank();
    await answerConflict({ store, call: bothNo.call, bank: "sam", id: id(3), answer: { kind: "both" }, now: () => NOW });
    assert.deepEqual(bothNo.calls, [], "a proposed rewrite is not applied without a yes");
    checker = confirmedChecker(store, "sam");
    assert.deepEqual([checker({ id: "a3" }), checker({ id: "b3" })], [true, true]);

    const own = fakeBank();
    await answerConflict({ store, call: own.call, bank: "sam", id: id(4), answer: { kind: "own", text: "Reports run every other week" }, now: () => NOW });
    const retain = own.calls.find((c) => c.method === "POST" && c.path === "/memories");
    assert.equal(retain.body.items[0].content, "Reports run every other week");
    assert.deepEqual(retain.body.items[0].tags.sort(), ["project:alpha", "project:beta"]);
    assert.deepEqual(own.patches().map((c) => c.path), ["/memories/a4", "/memories/b4"], "stored first, then both invalidated");
    assert.equal(confirmedChecker(store, "sam")({ id: "any", document_id: retain.body.items[0].document_id }), true, "the answer's own memory is confirmed");

    const later = fakeBank();
    await answerConflict({ store, call: later.call, bank: "sam", id: id(5), answer: { kind: "later" }, now: () => NOW });
    assert.deepEqual(later.calls, []);
    assert.equal(listOpenConflicts(store, "sam").length, 1);
    await assert.rejects(answerConflict({ store, call: later.call, bank: "sam", id: id(1), answer: { kind: "keep_b" } }), /already closed/);
    await assert.rejects(answerConflict({ store, call: later.call, bank: "sam", id: id(5), answer: { kind: "own", text: " " } }), /needs its text/);
  });

  await withStore(async (store) => {
    const facts = pairOf(3);
    await findConflicts(step({ call: fakeBank().call, callModel: modelDouble({ "a3>b3": { class: "different_context", reason: "r", rewrite: "Reports run Monday in spring and Friday after" } }).callModel, facts, store }));
    const yes = fakeBank();
    await answerConflict({ store, call: yes.call, bank: "sam", id: pairKey("a3", "b3"), answer: { kind: "both", applyRewrite: true }, now: () => NOW });
    assert.equal(yes.calls.find((c) => c.method === "POST").body.items[0].content, "Reports run Monday in spring and Friday after");
    assert.deepEqual(yes.patches().map((c) => c.path), ["/memories/a3", "/memories/b3"]);
  });
});

/** `n` stale pairs, each of its own subject and wording, every one a settle candidate. */
const stalePairs = (n) => Array.from({ length: n }, (_, i) => [
  fact(`o${i}`, `The tok${i}a tok${i}b tok${i}c channel is disconnected`, { entities: `subject${i}`, mentioned_at: ago(10) }),
  fact(`n${i}`, `The tok${i}a tok${i}b tok${i}c channel is connected again`, { entities: `subject${i}`, mentioned_at: ago(2) }),
]).flat();
const allStale = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`o${i}>n${i}`, { class: "stale_state", reason: "reconnected", newerReplaces: true, clearFromText: true }]));

test("the first run on an archive settles at most 20; the next run settles the rest", async () => {
  await withStore(async (store) => {
    const facts = stalePairs(25);
    const first = fakeBank();
    const done = await findConflicts(step({ call: first.call, callModel: modelDouble(allStale(25)).callModel, facts, store }));
    assert.equal(done.counts.conflictsSettled, 20);
    assert.equal(first.patches().length, 20);
    const second = fakeBank();
    const next = await findConflicts(step({ call: second.call, callModel: modelDouble({}).callModel, facts, store }));
    assert.equal(next.counts.conflictsSettled, 5, "the record file exists now: the normal cap applies");
  });
});

test("a dry run lists what it would do and writes nothing: no record, no judged file, no request to Hindsight but a read", async () => {
  await withStore(async (store) => {
    const facts = [...stalePairs(25), ...pairOf(90, { olderOver: {}, newerOver: {} })];
    const requests = [];
    const call = async (method, path, options) => {
      requests.push(`${method} ${path}`);
      if (method !== "GET") throw new Error(`a dry run wrote: ${method} ${path}`);
      if (path === "/memories/list") return { items: options.query.type === "world" ? facts : [] };
      return {};
    };
    const table = { ...allStale(25), "a90>b90": { class: "detail_mismatch", reason: "two days" } };
    const report = await dryRunConflicts({ call, callModel: modelDouble(table).callModel, store, bank: "sam", calls: 10, now: () => NOW });
    assert.deepEqual(report.failures, []);
    assert.equal(report.summary.contradicting, 26);
    assert.equal(report.summary.byClass.stale_state, 25);
    assert.equal(report.summary.byClass.detail_mismatch, 1);
    assert.equal(report.summary.wouldSettle, 20, "the first run's cap");
    assert.equal(report.summary.wouldStayOpen, 6);
    assert.ok(report.proposals.filter((p) => p.wouldSettle).every((p) => p.wouldInvalidate === p.a.id));
    assert.ok(requests.every((r) => r.startsWith("GET ")));
    assert.deepEqual(readdirSync(store.dir), [], "no record file, no judged file");
    const text = formatReport(report);
    assert.match(text, /WOULD SETTLE: invalidate the older, o\d+/);
    assert.match(text, /would settle: 20 \(cap 20, the first run on this archive\); would stay open: 6/);
    assert.match(text, /signals: sameSubject=true bothCanHold=false newerReplaces=true clearFromText=true, overlap score/);
    await assert.rejects(readOnly(call)("PATCH", "/memories/x"), /refused PATCH/);
  });
});

test("the older side is the one recorded first, whatever the listing order and the event dates say: only that one is invalidated", async () => {
  await withStore(async (store) => {
    // Listed newest first, and the memory recorded first carries an event date months ahead of the one recorded later.
    const facts = [
      fact("late", "The tokq1 tokq2 tokq3 plan is active again", { entities: "plan subject", mentioned_at: ago(2), date: ago(-90) }),
      fact("early", "The tokq1 tokq2 tokq3 plan is paused", { entities: "plan subject", mentioned_at: ago(10), date: ago(-30) }),
    ];
    assert.deepEqual(planConflictPairs(facts).pairs.map((p) => [p.a, p.b]), [["early", "late"]]);
    const { callModel, asked } = modelDouble({ "early>late": { class: "stale_state", reason: "active again", newerReplaces: true, clearFromText: true } });
    const bank = fakeBank();
    // A merge group names them in the listing's order: the pair is still oriented by when each was recorded.
    await findConflicts(step({ call: bank.call, callModel, facts, store, seeds: [{ ids: ["late", "early"] }] }));
    assert.deepEqual(asked, ["early>late"]);
    assert.deepEqual(bank.patches().map((c) => c.path), ["/memories/early"]);
    const [record] = listSettledConflicts(store, "sam");
    assert.deepEqual([record.a.id, record.b.id, record.a.date < record.b.date], ["early", "late", true]);
  });
});

test("pairs that can both be true are no_conflict, the default: judged once, never a record or a question", async () => {
  await withStore(async (store) => {
    const facts = [
      fact("s1", "Shifts of site north for the first week of the autumn month: ward one ends at 06:00, ward two at 07:00 (shift list rows, site)", { entities: "shift list", mentioned_at: ago(9) }),
      fact("s2", "Three rows of site south were hit in the spring month: ward nine, ward ten, ward eleven (shift list rows, site)", { entities: "shift list", mentioned_at: ago(8) }),
      fact("i1", "The user intends to move the exchange assets to a wallet of their own or to another regulated exchange (exchange assets account)", { entities: "exchange assets", mentioned_at: ago(7) }),
      fact("i2", "The exchange closes its business in the country and the account is closed on the last day of the year (exchange assets account)", { entities: "exchange assets", mentioned_at: ago(6) }),
      fact("d1", "The dependency bot pull requests on the fork were closed (dependency bot fork)", { entities: "dependency bot", mentioned_at: ago(5) }),
      fact("d2", "The alerts of the database driver in the fork were dismissed as tolerable risk (dependency bot fork)", { entities: "dependency bot", mentioned_at: ago(4) }),
    ];
    const first = modelDouble({});
    let seenRequest;
    const callModel = (request) => { seenRequest = request; return first.callModel(request); };
    const done = await findConflicts(step({ call: fakeBank().call, callModel, facts, store }));
    assert.ok(done.counts.conflictPairsJudged >= 3, "the pairs were asked");
    assert.deepEqual(listOpenConflicts(store, "sam"), []);
    assert.deepEqual(Object.keys(store.read("sam").records), []);
    assert.equal(seenRequest.tools[0].input_schema.properties.verdicts.items.properties.class.enum[0], "no_conflict");
    assert.match(seenRequest.system, /The default is no_conflict/);
    const second = modelDouble({});
    await findConflicts(step({ call: fakeBank().call, callModel: second.callModel, facts, store }));
    assert.deepEqual(second.asked, [], "a pair judged no_conflict is not asked again");
  });
});

test("what the model writes as a class never settles by itself: the structured facts and the overlap decide", async () => {
  await withStore(async (store) => {
    // Two memories of one product that share a topic only: the first is about the size of a tool list, the second about a sentence in client calls.
    const facts = [
      fact("tl-a", "The tool descriptions of the gadget library grew the context of the chat voice a lot", { entities: "gadget library", mentioned_at: ago(9) }),
      fact("tl-b", "The calls of the client voices to the gadget library lack the intent sentence", { entities: "gadget library", mentioned_at: ago(3) }),
      // The same attribute of the same thing, but the pair only shares a topic's wording: open at most, never settled.
      fact("sv-a", "Zorblat trial xq1 xq2 xq3 xq4 xq5 xq6 ends on the last day of the year", { entities: "zorblat", mentioned_at: ago(9) }),
      fact("sv-b", "Zorblat trial now ends one month later after the extension zz1 zz2 zz3 zz4", { entities: "zorblat", mentioned_at: ago(3) }),
      // A class that contradicts the model's own facts: they agree.
      fact("ag-a", "The quasar report is sent on Monday morning", { entities: "quasar report", mentioned_at: ago(9) }),
      fact("ag-b", "The quasar report is sent on Monday morning to the whole team", { entities: "quasar report", mentioned_at: ago(3) }),
    ];
    const settle = { class: "stale_state", newerReplaces: true, clearFromText: true, reason: "later state" };
    const { callModel } = modelDouble({
      "tl-a>tl-b": { ...settle, sameSubject: false, reason: "different subjects, but the two memories given here could be read as an update" },
      "sv-a>sv-b": settle,
      "ag-a>ag-b": { ...settle, bothCanHold: true, reason: "these agree" },
    });
    const bank = fakeBank();
    const done = await findConflicts(step({ call: bank.call, callModel, facts, store }));
    assert.deepEqual(bank.patches(), [], "nothing is invalidated");
    assert.deepEqual(Object.values(store.read("sam").records).map((r) => r.a.id), ["sv-a"], "only the same-subject contradiction is kept, as a question");
    const [record] = listOpenConflicts(store, "sam");
    assert.equal(record.eligible, false, "its overlap is under the settle threshold");
    assert.ok(record.score < CONFLICT_LIMITS.settleMinScore);
    assert.deepEqual(record.signals, { sameSubject: true, bothCanHold: false, newerReplaces: true, clearFromText: true });
    assert.equal(done.counts.conflictsSettled, 0);
  });
});

test("a settle needs every condition: unclear text, a still-holding pair, or an equal date each leave a real contradiction open", async () => {
  await withStore(async (store) => {
    const facts = [...stalePairs(3)];
    const base = { class: "superseded", newerReplaces: true, clearFromText: true, reason: "r" };
    const { callModel } = modelDouble({
      "o0>n0": { ...base, clearFromText: false },
      "o1>n1": { ...base, newerReplaces: false },
      "o2>n2": base,
    });
    const bank = fakeBank();
    await findConflicts(step({ call: bank.call, callModel, facts, store }));
    assert.deepEqual(bank.patches().map((c) => c.path), ["/memories/o2"]);
    assert.equal(listOpenConflicts(store, "sam").length, 2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Settling needs the newer memory to say so itself (LOR-1425)

test("a quote counts only when it is a span of the newer memory, of three words or more, that the older memory does not also contain", () => {
  const newer = "The pipeline went from about 24 minutes to about 10 minutes,\n  measured on the first run.";
  const older = "The pipeline takes about 35 minutes.";
  assert.equal(quoteFoundIn("went from about 24 minutes to about 10 minutes", newer, older), true);
  assert.equal(quoteFoundIn("“WENT   from about 24 minutes…”", newer, older), true, "case, whitespace and a quote mark or an ellipsis around it are ignored");
  assert.equal(quoteFoundIn("went from about 22 minutes to about 10 minutes", newer, older), false, "a paraphrase is not a span");
  assert.equal(quoteFoundIn("about 10", newer, older), false, "two words are too few");
  assert.equal(quoteFoundIn("", newer, older), false);
  assert.equal(quoteFoundIn("The pipeline takes about 35 minutes", "The pipeline takes about 35 minutes today", older), false, "a phrase the older memory has says nothing about a change");
  assert.equal(quoteFoundIn("x ".repeat(200), "x ".repeat(300), older), false, "a span as long as the memory is not a quote");
});

test("the prompt asks for the attribute and the quote, and keeps a decision and a capability, or a start and an end, both true", () => {
  const request = conflictRequest([{ label: "P1", a: fact("a", "one"), b: fact("b", "two") }]);
  const props = request.tools[0].input_schema.properties.verdicts.items;
  assert.ok(props.properties.attribute && props.properties.replacingQuote);
  assert.ok(props.required.includes("attribute") && props.required.includes("replacingQuote"));
  assert.match(request.system, /copied word for word/);
  assert.match(request.system, /decision, a preference or a rule of the person, and a fact about what a tool can or cannot do, both hold/);
});

// The 13 pairs the live cleanup settled on 19 December that went through the conflict step, in invented wording: 6 right, 7 wrong. `model` is what the
// double answers; the wrong ones carry what a loose model answered (every signal generous) with the quotes the code must refuse.
const LIVE = {
  right: [
    { name: "an old CI duration against a later measured one", source: "merge", entities: "dashboard ci, runners", older: "A full unit-test pass of the dashboard CI on the main branch takes about 35 minutes and holds both runners.", newer: "The dashboard CI full pass went from about 24 minutes to about 10 minutes, measured on the first main-branch run after the cache change.", quote: "went from about 24 minutes to about 10 minutes", attribute: "CI run duration", cls: "superseded" },
    { name: "a ticket-status snapshot against a later one", source: "merge", entities: "sprint board, ticket status", older: "Ticket status on the board: 33 in Test, 16 Approved, 1 In progress (TK-20), 1 Blocked (TK-11).", newer: "The sprint board now holds 36 in Test, 1 In progress (TK-31) and 1 Blocked (TK-11). Current ticket status.", quote: "now holds 36 in Test", attribute: "sprint ticket counts", cls: "stale_state" },
    { name: "failures listed as found against the updated status of the same cycle", source: "merge", entities: "test cycle, qa failures", older: "The tester found 4 failing qa checks in the test cycle today: TK-1, TK-2, TK-3 and TK-4.", newer: "Updated status of the test cycle: 4 qa failures in total, TK-1 and TK-2 with root cause identified, TK-3 unconfirmed, TK-4 to investigate.", quote: "Updated status of the test cycle", attribute: "state of the qa failures", cls: "stale_state" },
    { name: "an import not completed against the same import fully completed later that day", source: "merge", entities: "demo import, staging facility", older: "The demo import on the staging facility is not completed: the structure is cloned but the full import was not run.", newer: "The demo dataset was fully imported into the staging facility with the import script.", quote: "was fully imported into the staging facility", attribute: "import status", cls: "superseded" },
    { name: "the voice publishes without asking against the owner's later review request (one)", source: "scan", entities: "shop voice, business post", older: "The owner said the shop voice publishes its jobs end to end without asking: the business post, the social posts and the blog articles.", newer: "The owner wants to review the text of the shop's business post before it is published. The chat voice must not publish on its own without his approval.", quote: "wants to review the text of the shop's business post before it is published", attribute: "whether the voice publishes without approval", cls: "superseded" },
    { name: "the voice publishes without asking against the owner's later review request (two)", source: "scan", entities: "shop voice, business post", older: "The shop voice publishes the business post directly, without asking the owner. It asks only for payments, deletions without a bin and messages to people.", newer: "The owner wants to review the text of the shop's business post before it is published. The chat voice must not publish on its own without his approval.", quote: "must not publish on its own without his approval", attribute: "whether the voice publishes without approval", cls: "superseded" },
  ],
  wrong: [
    { name: "a queue-blocking duration against a deploy that went out before CI finished (merge, little shared)", source: "merge", entities: "dashboard", older: "With two shared runners, every PR of the dashboard holds the CI queue for about 40 minutes.", newer: "The download fix went to production before the dashboard CI finished, because the PR was already green and had tested the same files. The CI takes about 35 minutes per pass.", quote: "went to production before the dashboard CI finished", attribute: "CI duration", cls: "superseded", why: "a valid quote, but the pair shares only a topic: the real overlap is under the floor" },
    { name: "a capability fact against the owner's decision to live with it (merge, little shared)", source: "merge", entities: "booking calendar", older: "The booking widget shows the calendar in the visitor's browser language and no URL parameter forces it; a fixed language per page needs four booking pages made by the web editor, because the assistant has no access to the widget.", newer: "The owner decided the booking calendar may stay in the visitor's browser language, without separate links per language. Not urgent.", quote: "may stay in the visitor's browser language", attribute: "calendar language", cls: "superseded", why: "a valid quote, but the real overlap is under the floor" },
    { name: "a server pinned to one account against how to send as the group address (one)", source: "scan", entities: "google server, group address", older: "The google server was pinned to the main address on 18 Dec: its tenant file identity was changed and calls made as the group address are refused.", newer: "To send as the group address through the google server, use from_email with the group address and from_name team. The server is pinned to the main address, so group sends must set the from address explicitly.", quote: "", attribute: "which address the google server uses", cls: "superseded", why: "the newer memory does not say the older state is gone: no quote" },
    { name: "a server pinned to one account against how to send as the group address (two)", source: "scan", entities: "google server, group address", older: "The google server is bound to the main address. The saved access was renamed from the group address, so searches as the group address are refused.", newer: "To send as the group address through the google server, use from_email with the group address and from_name team. The server is pinned to the main address, so group sends must set the from address explicitly.", quote: "the server will accept group sends now", attribute: "which address the google server uses", cls: "superseded", why: "a quote the newer memory does not contain" },
    { name: "a server pinned to one account against how to send as the group address (three)", source: "scan", entities: "google server, group address", older: "The tenant file of the google server still lists the group address as identity and as address; it must be updated to the main address.", newer: "To send as the group address through the google server, use from_email with the group address and from_name team. The server is pinned to the main address, so group sends must set the from address explicitly.", quote: "from_email with", attribute: "google server identity", cls: "superseded", why: "a quote of two words" },
    { name: "an unfixed config mismatch against the same server's usage note", source: "scan", entities: "google server, group address", older: "On the dev box the hooks file still names the old key of the google server, which was renamed since. The mismatch probably makes the mail check treat the team as an unsigned mailbox (unverified). Not fixed as of 22 Nov.", newer: "To send as the group address through the google server, use from_email with the group address and from_name team. The server is pinned to the main address, so group sends must set the from address explicitly.", quote: "the google server", attribute: "mail check configuration", cls: "stale_state", why: "a quote that is three words but also in the older memory" },
    { name: "a sprint's goal and status at its start against its closing totals", source: "scan", entities: "sprint 21, story points", older: "Sprint 21 runs from 24 Nov to 11 Dec with its goal set from the browser, in state future; the connected account is the user's.", newer: "Sprint 21 (24/11 to 11/12) closed with 508 story points over 135 approved tickets, 105 added after the start; more than four times the previous sprint, because tickets were added during the sprint.", quote: "", attribute: "sprint 21 state", cls: "stale_state", why: "the closing totals do not say the start state was wrong: no quote" },
  ],
};

const livePair = (item, n) => {
  const base = [`o${n}`, `n${n}`];
  return [
    fact(base[0], item.older, { entities: item.entities, mentioned_at: ago(12), tags: ["project:alpha"] }),
    fact(base[1], item.newer, { entities: item.entities, mentioned_at: ago(3), tags: ["project:beta"] }),
  ];
};

for (const [kind, items] of Object.entries(LIVE)) {
  items.forEach((item, n) => {
    test(`live pair, ${kind}: ${item.name} ${kind === "right" ? "may settle with a valid quote" : "never settles"}`, async () => {
      await withStore(async (store) => {
        const facts = livePair(item, n);
        const { callModel } = modelDouble({ [`o${n}>n${n}`]: { class: item.cls, reason: "the newer one says so", newerReplaces: true, clearFromText: true, attribute: item.attribute, replacingQuote: item.quote } });
        const bank = fakeBank();
        const seeds = item.source === "merge" ? [{ ids: [`o${n}`, `n${n}`] }] : [];
        await findConflicts(step({ call: bank.call, callModel, facts, store, seeds }));
        const [record] = Object.values(store.read("sam").records);
        assert.equal(record.source, item.source);
        assert.equal(record.attribute, item.attribute);
        if (kind === "right") {
          assert.ok(record.score >= CONFLICT_LIMITS.settleMinScore, `the real overlap ${record.score} is over the floor`);
          assert.equal(record.quoteFound, true);
          assert.deepEqual(bank.patches().map((c) => c.path), [`/memories/o${n}`]);
          assert.ok(bank.patches()[0].body.reason.includes(`older: "${item.older}"`) && bank.patches()[0].body.reason.includes(`newer: "${item.newer}"`), "the reason carries both confirmed quotes");
        } else {
          assert.deepEqual(bank.patches(), [], item.why);
          assert.equal(listOpenConflicts(store, "sam").length, 1, "it stays an open question");
          assert.equal(record.eligible, false);
        }
      });
    });
  });
}

test("a pair of the merge step has no free score: the same text overlap and floor as a scanned pair decide, and a valid quote cannot lift it", async () => {
  await withStore(async (store) => {
    const facts = [
      fact("m-old", "Zeta worker alpha one two three runs nightly", { entities: "", mentioned_at: ago(8) }),
      fact("m-new", "Totally different words about the nightly planning now moved to May", { entities: "", mentioned_at: ago(2) }),
    ];
    const { callModel } = modelDouble({ "m-old>m-new": { class: "superseded", reason: "r", newerReplaces: true, clearFromText: true, replacingQuote: "now moved to May" } });
    const bank = fakeBank();
    await findConflicts(step({ call: bank.call, callModel, facts, store, seeds: [{ ids: ["m-old", "m-new"] }] }));
    const [record] = Object.values(store.read("sam").records);
    assert.equal(record.source, "merge");
    assert.equal(record.score, 0, "no shared entity and no shared wording");
    assert.equal(record.quoteFound, true);
    assert.equal(record.eligible, false);
    assert.deepEqual(bank.patches(), []);
  });
});

test("a pair without a named attribute stays open, and a record from before the quote existed is never settled by a later run", async () => {
  await withStore(async (store) => {
    const facts = [...pairOf(1), ...pairOf(2)];
    const { callModel } = modelDouble({ "a1>b1": { class: "stale_state", reason: "r", newerReplaces: true, clearFromText: true, attribute: "  " }, "a2>b2": { class: "stale_state", reason: "r", newerReplaces: true, clearFromText: true } });
    const first = fakeBank();
    await findConflicts(step({ call: first.call, callModel, facts, store }));
    assert.deepEqual(first.patches().map((c) => c.path), ["/memories/a2"]);
    // An open record an older version wrote: eligible, with no quote fields.
    store.update("sam", (data) => {
      data.records[pairKey("a1", "b1")] = { ...data.records[pairKey("a1", "b1")], eligible: true, replacingQuote: undefined, quoteFound: undefined, attribute: undefined };
    });
    const second = fakeBank();
    await findConflicts(step({ call: second.call, callModel: modelDouble({}).callModel, facts, store }));
    assert.deepEqual(second.patches(), []);
  });
});

test("the dry run prints the quote, whether it was found, and the attribute", async () => {
  await withStore(async (store) => {
    const facts = [...pairOf(1), ...pairOf(2)];
    const call = async (method, path, options) => (method === "GET" && path === "/memories/list" ? { items: options.query.type === "world" ? facts : [] } : {});
    const table = {
      "a1>b1": { class: "stale_state", reason: "r", newerReplaces: true, clearFromText: true, attribute: "weekly slot", replacingQuote: "moved to Tuesday dusk" },
      "a2>b2": { class: "stale_state", reason: "r", newerReplaces: true, clearFromText: true, attribute: "weekly slot", replacingQuote: "was never here" },
    };
    const report = await dryRunConflicts({ call, callModel: modelDouble(table).callModel, store, bank: "sam", calls: 2, now: () => NOW });
    const text = formatReport(report);
    assert.match(text, /attribute: weekly slot/);
    assert.match(text, /quote of the newer: "moved to Tuesday dusk" \(found in the newer memory\)/);
    assert.match(text, /quote of the newer: "was never here" \(NOT a valid span of the newer memory\)/);
    assert.equal(report.summary.wouldSettle, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Alignment and the confirm pass (LOR-1425)

test("a batch answered out of order settles nothing on another pair's facts: the verdicts that do not echo their pair's ids are dropped, counted, and their pairs asked again", async () => {
  await withStore(async (store) => {
    const facts = [...pairOf(1), ...pairOf(2), ...pairOf(3)];
    const table = {
      "a1>b1": { class: "stale_state", reason: "one", newerReplaces: true, clearFromText: true },
      "a2>b2": { class: "stale_state", reason: "two", newerReplaces: true, clearFromText: true },
      "a3>b3": { class: "detail_mismatch", reason: "three" },
    };
    const inner = modelDouble(table).callModel;
    // A model that keeps its verdicts but hangs each one under the label of another pair: P1 gets the next pair's verdict, and so on round.
    const callModel = async (request) => {
      const answer = await inner(request);
      const input = answer.content[0].input;
      if (Array.isArray(input.verdicts)) {
        const labels = input.verdicts.map((v) => v.pair);
        input.verdicts.forEach((v, i) => { v.pair = labels[(i + 1) % labels.length]; });
      }
      return answer;
    };
    const bank = fakeBank();
    const done = await findConflicts(step({ call: bank.call, callModel, facts, store }));
    assert.deepEqual(bank.patches(), [], "no pair is settled on another's signals");
    assert.deepEqual(Object.keys(store.read("sam").records), []);
    assert.equal(done.counts.conflictVerdictsMisaligned, 3);
    assert.equal(done.counts.conflictPairsJudged, 0);
    assert.equal(store.judged("sam").size, 0, "a pair whose answer was lost is asked again");
    // The same answer in order: all three are judged and the two stale pairs settle.
    const again = fakeBank();
    const ok = await findConflicts(step({ call: again.call, callModel: inner, facts, store }));
    assert.equal(ok.counts.conflictVerdictsMisaligned, 0);
    assert.equal(again.patches().length, 2);
  });
});

test("a verdict echoing the right ids under a swapped label, or no ids at all, is dropped", () => {
  const pairs = [{ label: "P1", a: fact("a1", "x"), b: fact("b1", "y") }, { label: "P2", a: fact("a2", "x"), b: fact("b2", "y") }];
  const v = (pair, olderId, newerId) => ({ pair, olderId, newerId, class: "real_conflict", sameSubject: true, bothCanHold: false });
  const { verdicts, misaligned } = checkVerdicts(pairs, { verdicts: [v("P1", "a2", "b2"), v("P2", "a2", "b2"), { ...v("P1", "a1", "b1"), olderId: undefined }] });
  assert.deepEqual([...verdicts.keys()], ["P2"]);
  assert.deepEqual([...misaligned], ["P1"]);
});

// The Rebase case in neutral wording: the older memory states a company's registration details and no billing at all, the newer one that the billing moved to that company.
const BILLING = {
  older: "Acme Holding Ltd has its registered office in Springfield, 1 Main Street; it is entered in the Springfield chamber of commerce; tax code, company number and registry number are on file.",
  newer: "The move of the workspace billing for example.test to Acme Holding Ltd is under way and the provider accepted the new details. It used to be billed to the founder with a personal tax number and a different invoicing code.",
};

test("the confirm pass: a quote of the older memory about the same attribute is required, so a company's registration details never lose to its billing move", async () => {
  await withStore(async (store) => {
    const facts = [
      fact("bo", BILLING.older, { entities: "acme holding, workspace billing", mentioned_at: ago(15) }),
      fact("bn", BILLING.newer, { entities: "acme holding, workspace billing", mentioned_at: ago(1) }),
    ];
    // The first call is as generous as the live one was, with a quote of the newer memory that really is there; the confirm pass asks for the older side and cannot find one.
    const generous = { class: "superseded", reason: "billing moved", newerReplaces: true, clearFromText: true, attribute: "entity holding the workspace billing", replacingQuote: "It used to be billed to the founder with a personal tax number" };
    for (const [oldQuote, why] of [["", "the older memory says nothing of billing: no quote"], ["Acme Holding Ltd is billed for the workspace", "a quote the older memory does not contain"], ["Acme Holding Ltd has its registered office", "a span that is there but does not state the attribute's old value, and shares no term"]]) {
      const { callModel, confirms } = modelDouble({ "bo>bn": { ...generous, confirm: { oldQuote, newQuote: "It used to be billed to the founder with a personal tax number" } } });
      const bank = fakeBank();
      const run = (st) => findConflicts(step({ call: bank.call, callModel, facts, store: st }));
      await withStore(run);
      assert.deepEqual(bank.patches(), [], why);
      assert.deepEqual(confirms, ["bo>bn"]);
    }
    const { callModel } = modelDouble({ "bo>bn": { ...generous, confirm: { oldQuote: "Acme Holding Ltd has its registered office in Springfield", newQuote: "It used to be billed to the founder with a personal tax number" } } });
    const bank = fakeBank();
    await findConflicts(step({ call: bank.call, callModel, facts, store }));
    const [record] = Object.values(store.read("sam").records);
    assert.equal(record.confirm.oldFound, true);
    assert.equal(record.confirm.newFound, true);
    assert.deepEqual(record.confirm.sharedTerms, [], "the two quotes share no term");
    assert.equal(record.eligible, false);
    assert.deepEqual(bank.patches(), []);
    assert.equal(listOpenConflicts(store, "sam").length, 1, "it stays an open question");
  });
});

test("the confirm pass settles a pair whose two quotes are found in their own memories and share a term; each right live pair needs it", async () => {
  for (const item of LIVE.right) {
    await withStore(async (store) => {
      const facts = livePair(item, 0);
      const { callModel, confirms } = modelDouble({ "o0>n0": { class: item.cls, reason: "r", newerReplaces: true, clearFromText: true, attribute: item.attribute, replacingQuote: item.quote } });
      const bank = fakeBank();
      await findConflicts(step({ call: bank.call, callModel, facts, store, seeds: item.source === "merge" ? [{ ids: ["o0", "n0"] }] : [] }));
      assert.deepEqual(confirms, ["o0>n0"], item.name);
      const [record] = Object.values(store.read("sam").records);
      assert.equal(record.confirm.ok, true, item.name);
      assert.ok(record.confirm.sharedTerms.length > 0);
      assert.deepEqual(bank.patches().map((c) => c.path), ["/memories/o0"], item.name);
    });
  }
});

test("a confirm quote is checked against its own memory: swapped sides, a paraphrase, two words, or no shared term fail", () => {
  const older = { text: "Monitoring runs entirely in the free tier, so the cost of the scanner must be estimated first." };
  const newer = { text: "The scanner was activated as a 30 day trial." };
  assert.equal(checkConfirmation(older, newer, { oldQuote: "the cost of the scanner must be estimated first", newQuote: "The scanner was activated as a 30 day trial" }).ok, true);
  assert.equal(checkConfirmation(older, newer, { oldQuote: "The scanner was activated as a 30 day trial", newQuote: "the cost of the scanner must be estimated first" }).ok, false, "swapped");
  assert.equal(checkConfirmation(older, newer, { oldQuote: "the cost of the scanner must be estimated first", newQuote: "scanner started a trial" }).newFound, false, "a paraphrase");
  assert.equal(checkConfirmation(older, newer, { oldQuote: "estimated first", newQuote: "The scanner was activated as a 30 day trial" }).oldFound, false, "two words");
  assert.equal(checkConfirmation(older, newer, { oldQuote: "Monitoring runs entirely in the free tier", newQuote: "activated as a 30 day trial" }).ok, false, "no shared term");
  assert.equal(checkConfirmation(older, newer, {}).ok, false);
});

test("a failed confirm call leaves the pair an open question and is reported", async () => {
  await withStore(async (store) => {
    const facts = pairOf(1);
    const inner = modelDouble({ "a1>b1": { class: "stale_state", reason: "r", newerReplaces: true, clearFromText: true } }).callModel;
    const callModel = async (request) => {
      if (request.toolChoice === "confirm_replacement") throw new Error("model down");
      return inner(request);
    };
    const bank = fakeBank();
    const done = await findConflicts(step({ call: bank.call, callModel, facts, store }));
    assert.deepEqual(bank.patches(), []);
    assert.deepEqual(done.failures, ["model: model down"]);
    assert.equal(listOpenConflicts(store, "sam").length, 1);
  });
});

test("the dry run prints the confirm pass: both quotes, whether each was found, the shared terms and entities, and the dropped verdicts", async () => {
  await withStore(async (store) => {
    const facts = [...pairOf(1), ...pairOf(2)];
    const call = async (method, path, options) => (method === "GET" && path === "/memories/list" ? { items: options.query.type === "world" ? facts : [] } : {});
    const table = {
      "a1>b1": { class: "stale_state", reason: "r", newerReplaces: true, clearFromText: true, attribute: "weekly slot" },
      "a2>b2": { class: "stale_state", reason: "r", newerReplaces: true, clearFromText: true, attribute: "weekly slot", confirm: { oldQuote: "never in the older memory", newQuote: "moved to Sunday dawn" } },
    };
    const report = await dryRunConflicts({ call, callModel: modelDouble(table).callModel, store, bank: "sam", calls: 2, now: () => NOW });
    const text = formatReport(report);
    assert.match(text, /confirm pass: passed/);
    assert.match(text, /older quote: "The walnut harvest barrel runs on Monday" \(found in the older memory\)/);
    assert.match(text, /shared terms: .*walnut/);
    assert.match(text, /confirm pass: FAILED, stays open/);
    assert.match(text, /older quote: "never in the older memory" \(NOT a valid span of the older memory\)/);
    assert.match(text, /shared rare entities: subject1/);
    assert.match(text, /0 verdicts dropped for ids that were not their pair's, 2 confirm calls/);
    assert.equal(report.summary.wouldSettle, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The proof a question needs (LOR-1428)

test("a pair is a question only with a proof, whatever its class or source: noise is judged and never recorded, a real contradiction is recorded with its two quotes", async () => {
  await withStore(async (store) => {
    // Pairs 1 and 2 are a contradiction and a mere shared topic found by the scan; the merge step's group is a third of the topic kind.
    const facts = [...pairOf(1), ...pairOf(2), fact("m-old", "The lantern build blocks the shared queue for about forty minutes", { entities: "lantern", mentioned_at: ago(8) }), fact("m-new", "The tide fix went out before the lantern build finished", { entities: "lantern", mentioned_at: ago(2) })];
    const table = {
      "a1>b1": { class: "detail_mismatch", reason: "two slots" },
      "a2>b2": { class: "real_conflict", reason: "the verdict was wrong", proof: null },
      "m-old>m-new": { class: "stale_state", reason: "the verdict was wrong", proof: null },
    };
    const first = modelDouble(table);
    const done = await findConflicts(step({ call: fakeBank().call, callModel: first.callModel, facts, store, seeds: [{ ids: ["m-old", "m-new"] }] }));
    assert.deepEqual(first.proofs.sort(), ["a1>b1", "a2>b2", "m-old>m-new"], "one single-pair check for each pair the verdict called a contradiction");
    assert.deepEqual([done.counts.conflictsFound, done.counts.conflictsUnproven, done.counts.conflictProofCalls], [1, 2, 3]);
    const [record] = listOpenConflicts(store, "sam");
    assert.deepEqual([record.a.id, record.proof.ok, record.proof.attribute], ["a1", true, "the subject's state"]);
    assert.match(record.proof.quoteA, /runs on Monday/);
    assert.match(record.proof.quoteB, /moved to Tuesday dusk/);
    assert.equal(Object.keys(store.read("sam").records).length, 1);
    // Judged all the same: a later run neither asks the verdict nor the proof again.
    const second = modelDouble(table);
    await findConflicts(step({ call: fakeBank().call, callModel: second.callModel, facts, store, seeds: [{ ids: ["m-old", "m-new"] }] }));
    assert.deepEqual([second.asked, second.proofs], [[], []]);
  });
});

test("the dry run lists the pairs the proof refused beside the questions, with the quotes it got", async () => {
  await withStore(async (store) => {
    const facts = [...pairOf(1), ...pairOf(2)];
    const call = async (method, path, options) => (method === "GET" && path === "/memories/list" ? { items: options.query.type === "world" ? facts : [] } : {});
    const table = { "a1>b1": { class: "real_conflict", reason: "two slots" }, "a2>b2": { class: "real_conflict", reason: "only a shared topic", proof: { attribute: "slot", quoteA: "a made up span", quoteB: "" } } };
    const report = await dryRunConflicts({ call, callModel: modelDouble(table).callModel, store, bank: "sam", calls: 2, now: () => NOW });
    assert.deepEqual([report.proposals.length, report.unproven.length, report.summary.unproven], [1, 1, 1]);
    const text = formatReport(report);
    assert.match(text, /NOT A QUESTION: the verdict called it a contradiction and the proof refused it/);
    assert.match(text, /proof: FAILED, attribute: slot/);
    assert.match(text, /quote of A: "a made up span" \(NOT a valid span of A\)/);
    assert.match(text, /1 of them refused by the proof/);
    assert.deepEqual(Object.keys(store.read("sam").records), [], "nothing is written");
  });
});

test("a proof call that failed records nothing and leaves the pair unjudged, so the next run asks again", async () => {
  await withStore(async (store) => {
    const facts = pairOf(1);
    const table = { "a1>b1": { class: "real_conflict", reason: "two slots" } };
    const inner = modelDouble(table).callModel;
    const broken = async (request) => {
      if (request.toolChoice === "confirm_contradiction") throw new Error("model answered 503");
      return inner(request);
    };
    const done = await findConflicts(step({ call: fakeBank().call, callModel: broken, facts, store }));
    assert.deepEqual([done.counts.conflictsFound, done.counts.conflictsUnproven], [0, 0]);
    assert.match(done.failures[0], /503/);
    assert.equal(store.judged("sam").size, 0);
    const again = modelDouble(table);
    const next = await findConflicts(step({ call: fakeBank().call, callModel: again.callModel, facts, store }));
    assert.equal(next.counts.conflictsFound, 1);
  });
});

test("a proof is two verbatim quotes of different sides that share a term: a span both memories hold, a paraphrase, two words, a swapped side or no shared term is none", () => {
  const a = "The harbour licence costs 120 euros a year and renews in March";
  const b = "The harbour licence now costs 150 euros a year and renews in March";
  const good = { attribute: "licence price", valueA: "120 euros", valueB: "150 euros", quoteA: "licence costs 120 euros a year", quoteB: "licence now costs 150 euros a year" };
  assert.equal(checkContradiction(a, b, good).ok, true);
  const no = (over) => checkContradiction(a, b, { ...good, ...over }).ok;
  assert.equal(no({ quoteA: "renews in March", quoteB: "renews in March", valueA: "March", valueB: "April" }), false, "the same span in both texts says nothing");
  assert.equal(no({ quoteB: "the licence price rose to 150 euros" }), false, "a paraphrase is not in the text");
  assert.equal(no({ quoteA: "costs 120", valueA: "120" }), false, "fewer than three words");
  assert.equal(no({ quoteA: good.quoteB, quoteB: good.quoteA, valueA: "150 euros", valueB: "120 euros" }), false, "each quote is of its own side");
  assert.equal(checkContradiction("Alpha beta gamma delta", "Zulu yankee xray whisky", { attribute: "x", valueA: "gamma", valueB: "xray", quoteA: "alpha beta gamma", quoteB: "zulu yankee xray" }).ok, false, "no term in common: not about one thing");
  assert.equal(checkContradiction(a, b, undefined).ok, false);
});

// The four shapes the first live re-check let through (invented words): a value must be in its quote and differ from the other once normalised, and the attribute must name one measure.
const proof = (textA, textB, input) => checkContradiction(textA, textB, input);

test("the same value worded two ways is no contradiction: a binding and a pin, the same dates in two forms, an expiry and its length", () => {
  assert.equal(proof("The orchard feed is bound to ada@example.test since the move", "The orchard feed was pinned to ADA@example.test after the move", { attribute: "account of the orchard feed", valueA: "ada@example.test", valueB: "Ada@Example.test", quoteA: "feed is bound to ada@example.test since", quoteB: "feed was pinned to ADA@example.test after" }).ok, false);
  assert.equal(proof("Sprint 2026-21 runs 24 Nov to 11 Dec", "Sprint 2026-21 (24/11 - 11/12) closed with 508 points", { attribute: "sprint dates", valueA: "24 Nov to 11 Dec", valueB: "24/11 - 11/12", quoteA: "Sprint 2026-21 runs 24 Nov to 11 Dec", quoteB: "Sprint 2026-21 (24/11 - 11/12) closed" }).ok, false);
  assert.equal(proof("The kiosk session expires for inactivity", "The kiosk logs out after 30 minutes of inactivity", { attribute: "", valueA: "expires", valueB: "logs out", quoteA: "kiosk session expires for inactivity", quoteB: "kiosk logs out after 30 minutes of inactivity" }).ok, false, "no single measure named");
});

test("two different measures are no contradiction, and a value that is not in its quote or is missing fails", () => {
  const a = "Each lantern build blocks the shared queue for about forty minutes";
  const b = "A unit-test run of the lantern build takes about thirty-five minutes";
  assert.equal(proof(a, b, { attribute: "", valueA: "forty minutes", valueB: "thirty-five minutes", quoteA: "lantern build blocks the shared queue for about forty minutes", quoteB: "unit-test run of the lantern build takes about thirty-five minutes" }).ok, false, "the model says no one measure");
  const real = { attribute: "build time", valueA: "forty minutes", valueB: "thirty-five minutes", quoteA: "lantern build blocks the shared queue for about forty minutes", quoteB: "unit-test run of the lantern build takes about thirty-five minutes" };
  assert.equal(proof(a, b, real).ok, true);
  assert.equal(proof(a, b, { ...real, valueB: "twenty minutes" }).ok, false, "a value that is not in its quote");
  assert.equal(proof(a, b, { ...real, valueA: "" }).ok, false);
  assert.equal(proof(a, b, { ...real, valueB: undefined }).ok, false);
});

test("real contradictions keep their proof: a price in decimal commas, a ticket closed and waiting, a number linked and no longer linked", () => {
  assert.equal(proof("The harbour pass costs 8,10 euros a month", "The harbour pass now costs 9,88 euros a month", { attribute: "pass price", valueA: "8,10 euros", valueB: "9,88 euros", quoteA: "harbour pass costs 8,10 euros a month", quoteB: "harbour pass now costs 9,88 euros a month" }).ok, true);
  assert.equal(proof("Ticket orchard-12 is closed since Monday", "Ticket orchard-12 is waiting for the supplier", { attribute: "ticket status", valueA: "closed", valueB: "waiting", quoteA: "Ticket orchard-12 is closed", quoteB: "Ticket orchard-12 is waiting for" }).ok, true);
  assert.equal(proof("The number +39 000 000 0001 is linked to the kiosk line", "The number +39 000 000 0001 is no longer linked to the kiosk line", { attribute: "number linked to the kiosk line", valueA: "linked", valueB: "no longer linked", quoteA: "0001 is linked to the kiosk line", quoteB: "0001 is no longer linked to the kiosk line" }).ok, true);
  assert.equal(valueKey("8,10"), valueKey("8.10"), "a decimal comma is a point");
  assert.notEqual(valueKey("8,10 euros"), valueKey("9,88 euros"));
  assert.equal(valueKey("Février"), valueKey("fevrier"), "accents aside");
});

test("a verdict that says both can hold is no contradiction, a different context included", () => {
  const pair = { label: "P1", a: fact("x", "one"), b: fact("y", "two") };
  const verdict = (over) => ({ verdicts: [{ pair: "P1", olderId: "x", newerId: "y", class: "different_context", sameSubject: true, bothCanHold: true, newerReplaces: false, clearFromText: false, attribute: "slot", replacingQuote: "", ...over }] });
  assert.equal(checkVerdicts([pair], verdict({})).verdicts.size, 0);
  assert.equal(checkVerdicts([pair], verdict({ bothCanHold: false })).verdicts.size, 1);
});

test("a memory an app saved settles nothing by itself: the pair is asked to the person", async () => {
  await withStore(async (store) => {
    const facts = pairOf(1, { newerOver: { tags: ["app:claude-code"] } });
    const { callModel } = modelDouble({ "a1>b1": { class: "superseded", reason: "it moved", newerReplaces: true, clearFromText: true } });
    const bank = fakeBank();
    const done = await findConflicts(step({ call: bank.call, callModel, facts, store }));
    assert.equal(done.counts.conflictsSettled, 0);
    assert.deepEqual(bank.patches(), []);
    assert.deepEqual(listOpenConflicts(store, "sam").map((record) => record.a.id), ["a1"]);
  });
});
