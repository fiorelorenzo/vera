import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareRuns, expectScore, formatComparison, main, parseQueries, recallOnce } from "./memory-recall-compare.mjs";

const run = (label, queries, limit = 3) => ({ label, bank: "b", limit, at: "x", queries });
const q = (id, ids, { ms = 10, expect = [], texts = {} } = {}) => ({ id, query: `query ${id}`, expect, ms, results: ids.map((i) => ({ id: i, type: "world", text: texts[i] ?? `text ${i}` })) });

test("the queries file is an array of strings or objects, each with a text, a unique id and an optional list of expected strings", () => {
  assert.deepEqual(parseQueries(["a b", { id: "x", query: " c ", expect: ["d"] }]), [{ id: "q1", query: "a b", expect: [] }, { id: "x", query: "c", expect: ["d"] }]);
  assert.throws(() => parseQueries([]), /at least one/);
  assert.throws(() => parseQueries([{ query: "  " }]), /no text/);
  assert.throws(() => parseQueries([{ id: "a", query: "x" }, { id: "a", query: "y" }]), /two queries are called a/);
  assert.throws(() => parseQueries([{ query: "x", expect: "y" }]), /expect must be a list/);
});

test("two runs are compared by memory id: what they share, whether the first result held, what each found of the expected strings, and the time", () => {
  const first = run("before", [
    q("a", ["1", "2", "3"], { expect: ["alpha", "beta"], texts: { 1: "Alpha here", 2: "beta there" }, ms: 900 }),
    q("b", ["4", "5", "6"], { ms: 1000 }),
  ]);
  const second = run("after", [
    q("a", ["1", "9", "8"], { expect: ["alpha", "beta"], texts: { 1: "Alpha here", 9: "nothing" }, ms: 100 }),
    q("b", ["6", "5", "4"], { ms: 120 }),
  ]);
  const { rows, summary } = compareRuns(first, second);
  assert.deepEqual(rows.map((r) => [r.id, r.shared, r.sameFirst, r.expectBefore, r.expectAfter]), [["a", 1, true, 2, 1], ["b", 3, false, null, null]]);
  assert.equal(summary.meanOverlap, (1 / 3 + 1) / 2);
  assert.deepEqual([summary.sameFirst, summary.judged, summary.expectBefore, summary.expectAfter, summary.expectTotal], [1, 1, 2, 1, 2]);
  assert.deepEqual([summary.medianMsBefore, summary.medianMsAfter], [950, 110]);
  const text = formatComparison({ rows, summary }, { before: "before", after: "after" });
  assert.match(text, /^a \| 1\/3 \(33%\) \| yes \| 2\/2 -> 1\/2 \| 900 -> 100$/m);
  assert.match(text, /before found 2 of 2, after found 1/);
});

test("only the top limit of the smaller run is compared, and a second run of other queries is refused", () => {
  const long = run("a", [q("a", ["1", "2", "3", "4", "5"])], 5);
  const short = run("b", [q("a", ["1", "2", "9"])], 3);
  assert.equal(compareRuns(long, short).rows[0].shared, 2);
  assert.throws(() => compareRuns(long, run("b", [q("z", ["1"])])), /no query a/);
  assert.throws(() => compareRuns(long, run("b", [{ ...q("a", ["1"]), query: "other" }])), /not the same text/);
  assert.equal(expectScore(["X", "y"], [{ text: "an x" }]), 1, "case does not matter");
});

test("the recall is the only call made, as a POST with the key in a header, and the key is in no output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recall-compare-"));
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.authorization, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ results: [{ id: "m1", type: "world", text: "uno" }, { id: "m2", type: "observation", text: "due" }] }), { status: 200 });
  };
  const out = [];
  try {
    writeFileSync(join(dir, "queries.json"), JSON.stringify(["una domanda", { id: "two", query: "second", expect: ["due"] }]));
    const logs = [];
    const code = await main(["run", "--bank", "my bank", "--queries", join(dir, "queries.json"), "--out", join(dir, "before.json"), "--limit", "1", "--label", "before", "--url", "http://hs.test:8888/"], { env: { HINDSIGHT_API_KEY: "hs-super-secret" }, log: (l) => logs.push(l), fetch });
    assert.equal(code, 0);
    assert.equal(calls.length, 4, "each query is asked twice: the second answer is the one timed");
    for (const c of calls) {
      assert.equal(c.url, "http://hs.test:8888/v1/default/banks/my%20bank/memories/recall");
      assert.equal(c.method, "POST");
      assert.equal(c.auth, "Bearer hs-super-secret");
      assert.equal(c.body.prefer_observations, true, "the recall an agent gets through the gate");
    }
    const written = readFileSync(join(dir, "before.json"), "utf8");
    assert.ok(!written.includes("hs-super-secret") && !logs.join("\n").includes("hs-super-secret"));
    const saved = JSON.parse(written);
    assert.equal(saved.limit, 1);
    assert.deepEqual(saved.queries[1].results, [{ id: "m1", type: "world", text: "uno" }], "only the top `limit`");
    assert.equal(await main(["diff", join(dir, "before.json"), join(dir, "before.json")], { log: (l) => out.push(l) }), 0);
    assert.match(out.join("\n"), /2 queries: mean overlap of the top results 100%, same first result in 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a recall that does not answer 200 stops the run by name, with no result written", async () => {
  await assert.rejects(recallOnce({ url: "http://x", bank: "b", key: "k", query: "q", fetch: async () => new Response("no", { status: 503 }) }), /recall answered 503/);
});
