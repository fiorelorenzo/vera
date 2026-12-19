import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFLICT_CLASSES, CONFLICT_LIMITS, answerConflict, confirmMemory, confirmedChecker, createConflictStore, findConflicts, isInOpenConflict, listOpenConflicts, listSettledConflicts, pairKey, planConflictPairs, undoSettled } from "./conflicts.mjs";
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

/** The memory model double: reads the pairs of a request and answers by `table["<older id>><newer id>"]` (a verdict object), `none` for the others. */
function modelDouble(table) {
  const asked = [];
  const callModel = async (request) => {
    const text = request.messages[0].content;
    const verdicts = [];
    for (const m of text.matchAll(/(P\d+)\nA \[([^\]]+)\][^\n]*\nB \[([^\]]+)\]/g)) {
      asked.push(`${m[2]}>${m[3]}`);
      const given = table[`${m[2]}>${m[3]}`];
      verdicts.push({ pair: m[1], ...(given ? { sameSubject: true, bothCanHold: false, newerReplaces: false, clearFromText: false, ...given } : { class: "no_conflict" }) });
    }
    return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: { verdicts } }] };
  };
  return { callModel, asked };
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
    const { callModel, asked } = modelDouble({ "a>b": { class: "stale_state", reason: "reconnected", newerReplaces: true, clearFromText: true } });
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
    assert.match(bank.patches()[0].body.reason, /^cleanup: a stale state by b1: the channel is back/);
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
