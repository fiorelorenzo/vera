import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { MAX_PARK_MS, MAX_RUN_CALLS, RUNNER_OFFLINE_MS, SLOW_REREAD_MS, TOKEN_MAX_MS, WAITS_AFTER_MS, createBoard, leaseMs } from "./board.mjs";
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
  return { dir, clock, tracker, open, ...open() };
}

const delegate = (board, id, { priority = 0, createdAt = "2026-01-01T00:00:00Z", delivery = `d-${id}` } = {}) => board.enqueue({ person: "ada@example.com", installation: "lin", delivery, sessionId: `s-${id}`, card: { id, priority, createdAt } });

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
  const { board, tracker, clock } = setup(t);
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
  assert.equal(await board.assign({ runner: "a", capacity: 5 }), null, "a card that could not be read is left for a while");
  clock.at += SLOW_REREAD_MS;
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

/** A board with projects, and runners that have said what they are. `take` asks for work as `runner` with every other one in `asking`. */
function fleet(t, { projects = [], architectures } = {}) {
  const base = setup(t);
  const store = createStore(join(base.dir, "board.json"));
  const board = createBoard({ store, tracker: () => base.tracker, projects, architectures, owner: "ada@example.com", strings: chatStrings("en").code.waits, now: () => base.clock.at });
  const online = (runner, about = {}) => board.report(runner, { capacity: 1, canRun: true, person: "ada@example.com", name: runner, ...about });
  const card = (id, project, { sessionId, priority = 1 } = {}) => board.enqueue({ person: "ada@example.com", installation: "lin", project, delivery: `d-${id}`, sessionId, card: { id, priority, createdAt: "2026-01-01T00:00:00Z" } });
  const take = async (runner, asking = []) => (await board.assign({ runner, capacity: store.state.reports[runner]?.capacity ?? 1, asking: (other) => asking.includes(other) }))?.id ?? null;
  const waits = () => store.state.outbox.map((entry) => entry.content?.body ?? entry.body);
  return { clock: base.clock, store, board, online, card, take, waits };
}

test("a card goes only to a machine that can run it: browser, nested containers, memory, architecture", async (t) => {
  const projects = [{ id: "web", chrome: true }, { id: "nested", nestedContainers: true }, { id: "big", memoryMb: 16_000 }, { id: "plain" }];
  const { online, card, take } = fleet(t, { projects, architectures: ["amd64"] });
  online("small", { capacity: 4, browser: false, nested: false, memoryMb: 8_000, arch: "amd64" });
  online("arm", { capacity: 4, memoryMb: 64_000, arch: "arm64" });
  online("full", { capacity: 4, memoryMb: 32_000, arch: "amd64" });
  for (const project of ["web", "nested", "big", "plain"]) card(project, project, { priority: project === "plain" ? 4 : 1 });
  assert.equal(await take("arm"), null, "the image is not built for it");
  assert.equal(await take("small"), "plain");
  assert.equal(await take("small"), null);
  assert.deepEqual([await take("full"), await take("full"), await take("full")].sort(), ["big", "nested", "web"]);
});

test("a machine holds no more cards than its memory takes, whatever its capacity", async (t) => {
  const { online, card, take } = fleet(t, { projects: [{ id: "big", memoryMb: 6_000 }, { id: "plain" }] });
  online("box", { capacity: 4, memoryMb: 10_000 });
  card("one", "big");
  card("two", "big");
  card("three", "plain", { priority: 2 });
  assert.equal(await take("box"), "one");
  assert.equal(await take("box"), "three");
  assert.equal(await take("box"), null);
});

test("a card is left to a machine that is asking and should have it: the project's order, then the least loaded", async (t) => {
  const { online, card, take } = fleet(t, { projects: [{ id: "named", runners: ["Laptop"] }, { id: "any" }] });
  online("desk", { capacity: 2 });
  online("laptop", { capacity: 2 });
  card("first", "any");
  assert.equal(await take("desk", ["laptop"]), "first", "equal: whoever asks");
  card("second", "any");
  assert.equal(await take("desk", ["laptop"]), null, "laptop is idle");
  assert.equal(await take("desk"), "second", "a machine that is not asking is not waited for");
  card("third", "named");
  card("fourth", "any", { priority: 2 });
  online("laptop", { capacity: 2 });
  assert.equal(await take("desk", ["laptop"]), null, "desk is full");
  online("desk", { capacity: 4 });
  assert.equal(await take("desk", ["laptop"]), null, "the project names laptop, and laptop is less loaded for the other");
  assert.equal(await take("laptop", ["desk"]), "third");
});

test("another person's machine is no reason to leave a card", async (t) => {
  const { online, card, take } = fleet(t);
  online("desk");
  online("theirs", { person: "bob@example.com" });
  card("c");
  assert.equal(await take("desk", ["theirs"]), "c");
});

test("equally loaded, the card goes back to the machine that has its clone", async (t) => {
  const { online, card, take, board, store } = fleet(t);
  online("desk");
  online("laptop");
  card("c");
  const claim = await board.assign({ runner: "laptop", capacity: 1 });
  board.giveBack(claim);
  assert.equal(await take("desk", ["laptop"]), null);
  assert.equal(await take("desk"), "c", "but not waited for when it is away");
  assert.equal(store.state.cards["lin:c"].claim.takeover, true);
});

test("a queued card no machine can run says why on the card, once, after a while, and again when the why changes", async (t) => {
  const { online, card, board, clock, waits, store, take } = fleet(t, { projects: [{ id: "web", chrome: true }] });
  card("c", "web", { sessionId: "s" });
  board.explain();
  assert.deepEqual(waits(), [], "a runner being started again is not news");
  clock.at += WAITS_AFTER_MS;
  board.explain();
  board.explain();
  assert.equal(waits().length, 1);
  assert.match(waits()[0], /No machine of yours is online/);
  online("small", { browser: false });
  online("down", { canRun: false, reason: "docker does not answer" });
  board.explain();
  assert.equal(waits().length, 2);
  assert.match(waits()[1], /- small: takes no card that needs a browser.*\n- down: docker does not answer/);
  assert.equal(store.state.outbox[1].content.type, "thought");
  online("full", { capacity: 1 });
  board.explain();
  assert.equal(store.state.cards["lin:c"].waits, undefined);
  assert.equal(await take("full"), "c");
  card("d", "web");
  clock.at += WAITS_AFTER_MS;
  online("small", { browser: false });
  online("full", { capacity: 1 });
  board.explain();
  board.explain();
  assert.equal(waits().length, 2, "a card that only waits its turn says nothing");
});

test("a card whose runner's lease ran out goes to another machine, which is told an earlier run was there", async (t) => {
  const { online, card, board, clock, store } = fleet(t);
  online("laptop");
  card("c");
  const first = await board.assign({ runner: "laptop", capacity: 1 });
  assert.equal(store.state.cards["lin:c"].claim.takeover, false);
  clock.at += first.leaseMs;
  online("desk");
  const next = await board.assign({ runner: "desk", capacity: 1 });
  assert.deepEqual([next.epoch, next.resume, next.session === first.session], [first.epoch + 1, false, false]);
  assert.equal(store.state.cards["lin:c"].claim.takeover, true);
  assert.equal(board.heartbeat(first), false);
});

test("an answered question waits for the machine with its session until that one is lost, stopped or not", async (t) => {
  for (const away of ["gone quiet", "stopped"]) {
    const { online, card, board, clock, take } = fleet(t);
    online("laptop");
    card("c");
    const claim = await board.assign({ runner: "laptop", capacity: 1 });
    board.asked(claim, "gate", "which?");
    board.awaitOwner(claim);
    board.answered(claim.key, "that one");
    if (away === "stopped") board.stopRunner("laptop");
    clock.at += RUNNER_OFFLINE_MS - 1;
    online("desk");
    assert.equal(await take("desk"), null, away);
    clock.at += 1;
    const taken = await board.assign({ runner: "desk", capacity: 1 });
    assert.deepEqual([taken.resume, taken.answer], [false, { question: "which?", answer: "that one" }], away);
  }
});

/** A card of `project` whose question was asked on `runner` and answered: queued for that machine. */
async function answered(board, runner) {
  const claim = await board.assign({ runner, capacity: 2 });
  board.asked(claim, "gate", "which?");
  board.awaitOwner(claim);
  board.answered(claim.key, "that one");
}

test("a card that waits for one machine is not left to another, whatever ranks above it", async (t) => {
  const { online, card, board, take } = fleet(t, { projects: [{ id: "named", runners: ["other"] }] });
  online("mine", { capacity: 2 });
  card("c", "named");
  await answered(board, "mine");
  online("other", { capacity: 2 });
  assert.equal(await take("other", ["mine"]), null);
  assert.equal(await take("mine", ["other"]), "c");
});

test("a machine that cannot run the card it has the session of is said to, and after a while another takes the card", async (t) => {
  const { online, card, board, take, clock, waits, store } = fleet(t);
  const there = () => {
    online("broken", { canRun: false, reason: "docker does not answer" });
    online("spare");
  };
  online("broken");
  card("c", undefined, { sessionId: "s" });
  await answered(board, "broken");
  there();
  board.explain();
  assert.deepEqual(waits(), []);
  assert.equal(await take("spare"), null);
  clock.at += WAITS_AFTER_MS;
  there();
  board.explain();
  assert.match(waits()[0], /waits for the machine that has its session.*\n- broken: docker does not answer/);
  assert.equal(await take("spare"), null);
  clock.at += RUNNER_OFFLINE_MS - WAITS_AFTER_MS;
  there();
  board.explain();
  assert.equal(await take("spare"), "c");
  assert.equal(store.state.cards["lin:c"].claim.takeover, true);
});
