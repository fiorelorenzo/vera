import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PARK_MS, MAX_RUN_CALLS, TOKEN_MAX_MS, createBoard, leaseMs } from "./board.mjs";
import { createStore } from "./store.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "code-board-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: 1_000_000 };
  const tracker = fakeTracker();
  const open = () => {
    const store = createStore(join(dir, "board.json"));
    return { store, board: createBoard({ store, tracker: () => tracker, now: () => clock.at, heartbeatMs: 30_000 }) };
  };
  return { clock, tracker, open, ...open() };
}

const delegate = (board, id, { priority = 0, createdAt = "2026-01-01T00:00:00Z", delivery = `d-${id}` } = {}) => board.enqueue({ installation: "lin", delivery, sessionId: `s-${id}`, card: { id, priority, createdAt } });

test("cards leave the queue by priority, none last, then by age, and one runner holds no more than its capacity", async (t) => {
  const { board } = setup(t);
  delegate(board, "none", { createdAt: "2026-01-01T00:00:00Z" });
  delegate(board, "urgent-new", { priority: 1, createdAt: "2026-01-03T00:00:00Z" });
  delegate(board, "urgent-old", { priority: 1, createdAt: "2026-01-02T00:00:00Z" });
  delegate(board, "low", { priority: 4 });
  const order = [];
  for (let claim; (claim = await board.assign({ runner: "a", capacity: 3 })); ) order.push(claim.id);
  assert.deepEqual(order, ["urgent-old", "urgent-new", "low"]);
  assert.equal((await board.assign({ runner: "b", capacity: 1 })).id, "none");
});

test("a card closed or taken back while it waited is dropped, and one the tracker does not answer for stays queued", async (t) => {
  const { board, tracker } = setup(t);
  delegate(board, "closed", { priority: 1 });
  delegate(board, "taken-back", { priority: 2 });
  delegate(board, "unread", { priority: 3 });
  tracker.cards.closed = { closed: true };
  tracker.cards["taken-back"] = { delegated: false };
  const readCard = tracker.readCard;
  tracker.readCard = async (id) => {
    if (id === "unread") throw new Error("offline");
    return readCard(id);
  };
  assert.equal(await board.assign({ runner: "a", capacity: 5 }), null);
  tracker.readCard = readCard;
  assert.equal((await board.assign({ runner: "a", capacity: 5 })).id, "unread");
});

test("a delivery seen before starts nothing, even after its card is done, and a new delegation does", async (t) => {
  const { board } = setup(t);
  assert.equal(delegate(board, "c").queued, true);
  assert.equal(delegate(board, "c").queued, false);
  const first = await board.assign({ runner: "a", capacity: 1 });
  assert.equal(delegate(board, "c", { delivery: "while-held" }).queued, false);
  board.release(first);
  assert.equal(delegate(board, "c").queued, false);
  assert.equal(delegate(board, "c", { delivery: "while-held" }).queued, false);
  assert.equal(delegate(board, "c", { delivery: "again" }).queued, true);
  assert.equal((await board.assign({ runner: "a", capacity: 1 })).epoch, 2);
});

test("a claim lives while its runner heartbeats, across a restart of the service, and a quiet runner loses it and is refused", async (t) => {
  const { board, clock, open, store } = setup(t);
  delegate(board, "c");
  const claim = await board.assign({ runner: "a", capacity: 1 });
  assert.equal(claim.leaseMs, leaseMs(30_000));
  clock.at += claim.leaseMs - 1;
  assert.deepEqual(board.heartbeat(claim), {});
  clock.at += claim.leaseMs - 1;
  const restarted = open();
  assert.equal(await restarted.board.assign({ runner: "b", capacity: 1 }), null, "the card is still the first runner's");
  clock.at += 1;
  assert.equal(restarted.board.heartbeat(claim), false, "the lease ran out, noticed or not");
  const next = await restarted.board.assign({ runner: "b", capacity: 1 });
  assert.equal(next.epoch, claim.epoch + 1);
  assert.equal(restarted.board.heartbeat(claim), false);
  assert.equal(restarted.board.say(claim, "late", { kind: "comment", body: "late" }), false);
  assert.equal(restarted.board.release(claim), false);
  assert.deepEqual(restarted.board.heartbeat(next), {});
  assert.equal(restarted.store.state.outbox.length, 0);
  assert.notEqual(store, restarted.store);
});

test("the lease is three heartbeats and never under a minute", () => {
  assert.equal(leaseMs(10_000), 60_000);
  assert.equal(leaseMs(30_000), 90_000);
});

test("a run's token names its run while the claim lasts, and a usage limit on its model parks the card until the reset", async (t) => {
  const { board, clock, store } = setup(t);
  board.enqueue({ installation: "lin", project: "app", person: "ada@example.com", delivery: "d", card: { id: "c", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const claim = await board.assign({ runner: "laptop", capacity: 1 });
  assert.deepEqual(board.runOf(claim.token), { key: claim.key, machine: "laptop", person: "ada@example.com", project: "app" });
  assert.ok(!JSON.stringify(store.state).includes(claim.token), "only its hash is stored");
  assert.equal(board.runOf("vr_other"), null);
  for (const model of ["main", "main", "title"]) assert.equal(board.countCall(claim.token, model), true);
  assert.equal(board.park(claim.token, "title", clock.at + 3600_000), false, "a side model's limit parks nothing");
  assert.equal(board.park(claim.token, "main", clock.at + 365 * 24 * 3600_000), true);
  assert.equal(board.runOf(claim.token), null);
  assert.equal(board.park(claim.token, "main", clock.at), null);
  assert.equal(await board.assign({ runner: "laptop", capacity: 1 }), null);
  clock.at += MAX_PARK_MS;
  const resumed = await board.assign({ runner: "laptop", capacity: 1 });
  assert.equal(resumed.epoch, claim.epoch + 1, "no park outlasts the longest window");
  clock.at += resumed.leaseMs;
  assert.equal(board.runOf(resumed.token), null, "a lapsed lease ends the token");
  clock.at -= resumed.leaseMs;
  board.release(resumed);
  assert.equal(board.runOf(resumed.token), null);
});

test("an ageing token is replaced while the claim lives, the old one dies at its age, and a claim makes only so many calls", async (t) => {
  const { board, clock } = setup(t);
  delegate(board, "c");
  const claim = await board.assign({ runner: "a", capacity: 1 });
  for (let i = 0; i < MAX_RUN_CALLS; i += 1) board.countCall(claim.token, "main");
  assert.equal(board.countCall(claim.token, "main"), false);
  let renewed;
  for (let held = 0; held < TOKEN_MAX_MS; held += claim.leaseMs - 1) {
    const beat = board.heartbeat(claim);
    if (beat.token) {
      assert.equal(renewed, undefined, "renewed once");
      renewed = beat.token;
      assert.ok(board.runOf(claim.token), "the old token still works while the run takes the new one");
    }
    clock.at += claim.leaseMs - 1;
  }
  assert.ok(board.heartbeat(claim));
  assert.equal(board.runOf(claim.token), null);
  assert.ok(board.runOf(renewed));
  assert.equal(board.countCall(renewed, "main"), false, "the count is the claim's");
});

test("the limit that parks is the one of the model the run was configured with", async (t) => {
  const { board, clock } = setup(t);
  delegate(board, "c");
  const claim = await board.assign({ runner: "a", capacity: 1 });
  // The runner says the selector it compiled; the head counts and limits by the id the call asks for.
  assert.equal(board.configured(claim, "anthropic/main:high"), true);
  for (const model of ["main", "advisor", "advisor"]) board.countCall(claim.token, model);
  assert.equal(board.park(claim.token, "advisor", clock.at + 1000), false);
  assert.equal(board.park(claim.token, "main", clock.at + 1000), true);
});
