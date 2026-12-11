// LOR-600: which gates are due a close, and that it goes out once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { closedAtOnLoad, gatesDueForClose, closeGates } from "./gate-close.mjs";
import { MAX_TAGS_PER_CLOSE } from "@assistant/core/push-tags.mjs";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-10-15T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

test("a record from before the close existed: an answered one, or one past the window, starts closed; a young unanswered one stays open", () => {
  assert.equal(closedAtOnLoad({ postedAt: iso(NOW - HOUR), resolvedAt: iso(NOW - 1000) }, NOW, 24 * HOUR), iso(NOW - 1000));
  assert.equal(closedAtOnLoad({ postedAt: iso(NOW - 30 * HOUR), decisionId: "d" }, NOW, 24 * HOUR), iso(NOW - 30 * HOUR));
  assert.equal(closedAtOnLoad({ postedAt: iso(NOW - HOUR), decisionId: "d" }, NOW, 24 * HOUR), undefined);
  assert.equal(closedAtOnLoad({ postedAt: iso(NOW - HOUR), closedAt: "x" }, NOW, 24 * HOUR), "x");
  assert.equal(closedAtOnLoad({ postedAt: "garbage", decisionId: "d" }, NOW, 24 * HOUR), undefined);
});

test("a record that carries a tag is never judged on load: an answered gate whose close failed is retried after a restart", () => {
  const answered = { postedAt: iso(NOW - 30 * HOUR), resolvedAt: iso(NOW - 29 * HOUR), decisionId: "d", tag: "gate-g1" };
  assert.equal(closedAtOnLoad(answered, NOW, 24 * HOUR), undefined);
  assert.equal(closedAtOnLoad({ ...answered, closedAt: "T" }, NOW, 24 * HOUR), "T");
});

test("due: a delivered gate that is no longer pending and not yet closed; never a pending, a closed or a never-delivered one", () => {
  const posted = {
    answered: { decisionId: "d1" },
    pending: { decisionId: "d2" },
    closed: { decisionId: "d3", closedAt: "t" },
    neverPushed: { runId: "r" },
  };
  assert.deepEqual(gatesDueForClose(posted, new Set(["pending"])).map(([id]) => id), ["answered"]);
  assert.deepEqual(gatesDueForClose(posted, new Set(["pending", "answered"])), []);
});

test("closing sends the record's own tag (or the gate's), stamps closedAt, saves, and a second pass has nothing due", async () => {
  const posted = { g1: { decisionId: "d1", tag: "run-LOR-9" }, g2: { decisionId: "d2" } };
  const sent = [];
  let saved = 0;
  const closed = await closeGates(gatesDueForClose(posted, new Set()), { close: async (tags) => sent.push(tags), save: () => { saved += 1; }, now: () => "T" });
  assert.equal(closed, 2);
  assert.deepEqual(sent, [["run-LOR-9", "gate-g2"]]);
  assert.equal(posted.g1.closedAt, "T");
  assert.equal(posted.g2.closedAt, "T");
  assert.equal(saved, 1);
  assert.deepEqual(gatesDueForClose(posted, new Set()), []);
});

test("a close that throws leaves its records due for the next pass and does not stop the others", async () => {
  const posted = {};
  for (let i = 0; i < MAX_TAGS_PER_CLOSE + 1; i += 1) posted[`g${i}`] = { decisionId: `d${i}` };
  const logs = [];
  let call = 0;
  const closed = await closeGates(gatesDueForClose(posted, new Set()), {
    close: async () => { call += 1; if (call === 1) throw new Error("no push service"); },
    save: () => {},
    log: (l) => logs.push(l),
  });
  assert.equal(closed, 1, "the second chunk still went out");
  assert.equal(gatesDueForClose(posted, new Set()).length, MAX_TAGS_PER_CLOSE, "the first chunk is retried");
  assert.match(logs[0], /no push service/);
});

test("a long list goes out in chunks of the push's limit", async () => {
  const posted = {};
  for (let i = 0; i < MAX_TAGS_PER_CLOSE * 2 + 3; i += 1) posted[`g${i}`] = { decisionId: `d${i}` };
  const sizes = [];
  await closeGates(gatesDueForClose(posted, new Set()), { close: async (tags) => sizes.push(tags.length), save: () => {} });
  assert.deepEqual(sizes, [MAX_TAGS_PER_CLOSE, MAX_TAGS_PER_CLOSE, 3]);
});

test("a silent gate never had a notification: nothing is due to be closed for it", () => {
  const posted = { screen: { decisionId: "head", silent: true }, pushed: { decisionId: "head" } };
  assert.deepEqual(gatesDueForClose(posted, new Set()).map(([id]) => id), ["pushed"]);
});
