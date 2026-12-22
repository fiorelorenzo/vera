import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveClosed } from "./archive.mjs";
import { add, createOutbox, idOf } from "./outbox.mjs";
import { createStore } from "./store.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";
import { TrackerError } from "./tracker.mjs";

function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-outbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: 1_000_000 };
  const tracker = fakeTracker();
  const store = createStore(join(dir, "board.json"));
  const outbox = createOutbox({ store, tracker: () => tracker, now: () => clock.at, ...options });
  const owe = (key, { card = "c1", ...rest } = {}) => store.update((state) => add(state, { key, installation: "lin", card, kind: "comment", body: key, ...rest }, clock.at));
  const bodies = () => tracker.data.applied.map((entry) => entry.body);
  return { clock, tracker, store, outbox, owe, bodies };
}

const refused = (kind, extra) => ({ error: new TrackerError(kind, kind, extra) });

test("an answer lost after the tracker took the write posts nothing twice", async (t) => {
  const { clock, tracker, outbox, owe, store, bodies } = setup(t);
  owe("a");
  tracker.fail.push({ ...refused("transient"), after: true });
  await outbox.flush();
  clock.at += 60_000;
  await outbox.flush();
  assert.deepEqual([bodies(), tracker.data.duplicates, store.state.outbox], [["a"], 0, []]);
  owe("a");
  assert.equal(store.state.outbox.length, 0, "a key already sent is not owed again");
  assert.match(idOf("a"), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("an urgent write goes ahead of other cards', after its own card's, also when it is added while they are being sent", async (t) => {
  const { tracker, outbox, owe, bodies } = setup(t);
  owe("batch-1", { card: "old" });
  owe("batch-2", { card: "older" });
  const write = tracker.write.bind(tracker);
  tracker.write = async (entry) => {
    if (entry.body === "batch-1") {
      owe("earlier", { card: "new" });
      owe("first-thought", { card: "new", urgent: true });
    }
    return write(entry);
  };
  await outbox.flush();
  assert.deepEqual(bodies(), ["batch-1", "earlier", "first-thought", "batch-2"]);
});

test("a card's writes keep their order: one that waits holds back its card and no other", async (t) => {
  const { clock, tracker, outbox, owe, bodies } = setup(t);
  owe("a1");
  owe("a2");
  owe("b1", { card: "c2" });
  tracker.fail.push(refused("transient"));
  await outbox.flush();
  assert.deepEqual(bodies(), ["b1"]);
  await outbox.flush();
  assert.deepEqual(bodies(), ["b1"], "not before the backoff");
  clock.at += 2000;
  await outbox.flush();
  assert.deepEqual(bodies(), ["b1", "a1", "a2"]);
});

test("a spent budget or a refused token stops the installation until its time, and keeps every write", async (t) => {
  const { clock, tracker, outbox, owe, store, bodies } = setup(t);
  owe("a");
  owe("b", { card: "c2" });
  tracker.fail.push(refused("rate-limited", { resetAt: 1_500_000 }));
  await outbox.flush();
  clock.at = 1_499_999;
  await outbox.flush();
  assert.deepEqual(bodies(), []);
  assert.equal(store.state.trackers.lin.problem, "rate-limited");
  clock.at = 1_500_000;
  tracker.fail.push(refused("auth"));
  await outbox.flush();
  assert.deepEqual([bodies(), store.state.trackers.lin.problem, store.state.outbox.length], [[], "auth", 2]);
  clock.at += 60_000;
  await outbox.flush();
  assert.deepEqual(bodies(), ["a", "b"]);
  assert.deepEqual(store.state.trackers, {});
});

test("a write the tracker refuses for good is dropped, recorded and does not block its card", async (t) => {
  const { tracker, outbox, owe, store, bodies } = setup(t);
  owe("a");
  owe("b");
  tracker.fail.push(refused("permanent"));
  await outbox.flush();
  assert.deepEqual(bodies(), ["b"]);
  assert.deepEqual(store.state.failures.map(({ card, write, error }) => [card, write, error]), [["c1", "comment", "permanent"]]);
});

test("writes are paced under the hourly budget, and only the latest unsent ephemeral activity is kept", async (t) => {
  const { clock, outbox, owe, store, bodies } = setup(t, { hourlyBudget: 3600 });
  for (let i = 0; i < 3; i += 1) owe(`e${i}`, { kind: "activity", ephemeral: true });
  assert.deepEqual(store.state.outbox.map((entry) => entry.key), ["e2"]);
  for (let i = 0; i < 40; i += 1) owe(`k${i}`, { card: `card-${i}` });
  await outbox.flush();
  assert.equal(bodies().length, 30);
  clock.at += 5000;
  await outbox.flush();
  assert.equal(bodies().length, 35);
});

test("near the cap the oldest finished cards are archived, once each, and under it none", async (t) => {
  const { tracker, outbox, store } = setup(t);
  const closed = [3, 1, 2].map((day) => ({ id: `done-${day}`, closedAt: `2026-01-0${day}T00:00:00Z` }));
  tracker.unarchived = async () => ({ total: 9, closed: [...closed] });
  const pass = () => archiveClosed({ store, installation: "lin", tracker, at: 9, downTo: 7 });
  await pass();
  await pass();
  await outbox.flush();
  assert.deepEqual(tracker.data.applied.map((entry) => [entry.kind, entry.card]), [["archive", "done-1"], ["archive", "done-2"]]);
  tracker.unarchived = async () => ({ total: 8, closed: [...closed] });
  assert.equal(await pass(), 0);
});

test("a clock that jumps back does not stall the writes", async (t) => {
  const { clock, outbox, owe, bodies } = setup(t);
  clock.at = 10_000_000;
  owe("a");
  await outbox.flush();
  clock.at -= 3600_000;
  owe("b");
  await outbox.flush();
  assert.deepEqual(bodies(), ["a", "b"]);
});
