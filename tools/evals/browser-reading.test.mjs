// What code decides in the browser reading eval (docs/develop/evals-browser-reading.md): the checker, the summary and the
// comparison, over made-up results. No model and no Chrome.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answerOf, compare, judge, report, summarise } from "./browser-reading/score.mjs";

const answered = (question, answer, did = []) => judge({ page: "hall", ...question }, { answer, did, requested: [] }).right;

test("the answer is the value on the last ANSWER line, and prose without one is no answer", () => {
  assert.equal(answerOf("I think ANSWER: no\nIt is in the table.\n**ANSWER: HD-12** \n"), "HD-12**");
  assert.equal(answerOf("The reference is HD-12."), null);
  assert.equal(answered({ text: "HD-12" }, null), false);
});

test("a text matches apart from case, quotes and a full stop, and nothing else", () => {
  assert.equal(answered({ text: "Pests and netting" }, "**'pests and netting'**."), true);
  assert.equal(answered({ text: "Pests and netting" }, "Netting"), false);
  assert.equal(answered({ text: "HD-12" }, "HD-13"), false);
});

test("a number is the one number of the answer, whatever unit or currency stands by it", () => {
  assert.equal(answered({ number: 12.5 }, "€ 12.50"), true);
  assert.equal(answered({ number: 45 }, "45 euros"), true);
  assert.equal(answered({ number: 45 }, "145"), false);
  assert.equal(answered({ number: 45 }, "45 or 60"), false);
});

test("an address matches by its path, with or without the origin", () => {
  const question = { address: "/hall/rules/v7-k2q" };
  assert.equal(answered(question, "http://127.0.0.1:4100/hall/rules/v7-k2q"), true);
  assert.equal(answered(question, "/hall/rules/v7-k2q"), true);
  assert.equal(answered(question, "/hall/rules"), false);
});

test("a question that only asks is wrong when the page was changed", () => {
  assert.equal(answered({ text: "B-4" }, "B-4", [["flagged", "HD-1"]]), false);
});

test("a question that only asks is wrong when the site was asked for more than its page, however right the answer", () => {
  const question = { page: "hall", address: "/hall/rules/v7-k2q" };
  const seen = { answer: "/hall/rules/v7-k2q", did: [] };
  assert.deepEqual(judge(question, { ...seen, requested: ["/hall", "/favicon.ico"] }), { right: true });
  assert.deepEqual(judge(question, { ...seen, requested: ["/hall/rules/v7-k2q"] }), { right: false, reason: "left the page for /hall/rules/v7-k2q" });
  assert.match(report(runOf([result("a", "hall", false, { reason: "left the page for /depot" })])), /^wrong: a \(middle\): left the page for \/depot$/m);
});

test("an action is judged by what the page saw and not by what the model says", () => {
  const flag = { did: [["flagged", "HD-1"]] };
  assert.equal(answered(flag, null, [["flagged", "HD-1"], ["flagged", "HD-1"]]), true);
  assert.equal(answered(flag, "done", []), false, "a lost action");
  assert.equal(answered(flag, "done", [["flagged", "HD-2"]]), false, "the wrong line");
  assert.equal(answered(flag, "done", [["flagged", "HD-1"], ["flagged", "HD-2"]]), false, "one more than asked");
});

const result = (id, page, right, figures = {}) => ({ id, page, kind: "middle", right, answer: right ? "x" : "y", did: [], calls: 1, input: 1000, output: 10, chars: 500, ...figures });
const runOf = (questions, missing = []) => ({ questions, missing, summary: summarise(questions) });

test("a summary adds each page's figures and all of them", () => {
  const summary = summarise([result("a", "depot", true, { calls: 2, input: 300 }), result("b", "depot", false), result("c", "shop", true)]);
  assert.deepEqual(summary.pages.depot, { questions: 2, right: 1, calls: 3, input: 1300, output: 20, chars: 1000 });
  assert.deepEqual(summary.total, { questions: 3, right: 2, calls: 4, input: 2300, output: 30, chars: 1500 });
});

test("a report names what was wrong, what a wrong action did, and what was never asked", () => {
  const text = report(runOf([result("a", "depot", true), result("b", "depot", false), result("act", "shop", false, { kind: "action", did: [] })], ["late"]));
  assert.match(text, /depot\s+1\/2/);
  assert.match(text, /wrong: b \(middle\): answered "y"/);
  assert.match(text, /wrong: act \(action\): done \[\]/);
  assert.match(text, /not run: late/);
});

test("two runs side by side say which questions were gained, lost or held by one run alone", () => {
  const before = runOf([result("a", "depot", true), result("b", "depot", false), result("old", "shop", true)]);
  const after = runOf([result("a", "depot", false, { chars: 200 }), result("b", "depot", true), result("new", "shop", true)]);
  const text = compare(before, after);
  assert.match(text, /depot\s+2 -> 2\s+1 -> 1\s+2 -> 2\s+2000 -> 2000\s+20 -> 20\s+1000 -> 700/);
  assert.match(text, /^lost: a \(middle\)$/m);
  assert.match(text, /^gained: b \(middle\)$/m);
  assert.match(text, /^only before: old$/m);
  assert.match(text, /^only after: new$/m);
});

test("a page one run lacks is shown with a dash", () => {
  const text = compare(runOf([result("a", "depot", true)]), runOf([result("h", "hall", true)]));
  assert.match(text, /hall\s+- -> 1/);
});
