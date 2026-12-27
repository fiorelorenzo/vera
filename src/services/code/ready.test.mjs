// The ready cards Vera takes by herself (docs/develop/servers/code.md, "Ready cards"): the real service on a tracker double, one machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { LOOK_MS, READY_MAX, SEARCH_LAG_MS } from "./ready.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";
import { TrackerError } from "./tracker.mjs";

const OWNER = "owner@example.com";
const RUNNER = "owner/desk";
const strings = chatStrings("en").code;
const PROJECT = { id: "app", installation: "lin", team: "APP", takeReady: true, repos: [], delivery: {} };

function world(t, { projects = [PROJECT] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-ready-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-12-25T09:00:00Z") };
  /** By id, what the tracker says of each card. */
  const cards = new Map();
  const tracker = fakeTracker();
  const asked = { looks: 0 };
  const taken = [];
  const given = [];
  const facts = (id) => ({ title: `Card ${id}`, ...cards.get(id) });
  tracker.readCard = async (id) => facts(id);
  tracker.readCards = async (ids) => new Map(ids.map((id) => [id, facts(id)]));
  tracker.readyCards = async () => {
    asked.looks += 1;
    const found = [...cards.keys()].filter((id) => cards.get(id).ready && !cards.get(id).closed);
    return { cards: found.map((id) => ({ teamKey: "APP", team: "team-app", ...facts(id), id, identifier: id })), complete: true };
  };
  tracker.vet = async (id) => ({ takenBefore: Boolean(cards.get(id).hadIt) });
  tracker.giveBack = async (id) => {
    cards.get(id).delegated = false;
    given.push(id);
  };
  tracker.take = async (id) => {
    if (tracker.refuses) throw tracker.refuses;
    cards.get(id).delegated = true;
    taken.push(id);
    return { sessionId: `session-${id}` };
  };
  let service;
  let config = projects;
  const start = () => {
    service = createCodeService({ userIdOf: (email) => (email === OWNER ? "u-owner" : null), stateDir: dir, owner: OWNER, installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: config, strings, webhookSecret: () => "secret", now: () => clock.at });
  };
  start();

  const card = (id, over = {}) => cards.set(id, { ready: true, delegated: false, closed: false, assignees: [], labels: [], createdAt: new Date(clock.at + cards.size).toISOString(), ...over });
  const change = (id, over) => Object.assign(cards.get(id), over);
  let held = null;
  /** The machine is heard from, keeping what it works on, and the service does what is due, `ms` later. */
  const pass = async (ms = LOOK_MS) => {
    // Heartbeats on the way, so a claim never lapses.
    for (let left = ms; left > 0; left -= 30_000) {
      clock.at += Math.min(left, 30_000);
      if (held) service.board.heartbeat(held);
    }
    service.board.report(RUNNER, { person: OWNER, name: "desk", capacity: 1, canRun: true });
    await service.tick();
  };
  const ask = async () => {
    const claim = await service.board.assign({ runner: RUNNER, capacity: 1 });
    if (claim) held = { key: claim.key, runner: claim.runner, epoch: claim.epoch };
    return claim;
  };
  const queue = () => service.board.queue();
  const names = () => queue().map(({ card }) => card);
  const said = () => tracker.data.applied.map((entry) => entry.content?.body ?? entry.body);
  const release = async (claim) => {
    assert.ok(service.board.release({ key: claim.key, runner: claim.runner, epoch: claim.epoch }));
    held = null;
    await service.tick();
  };
  return {
    card, change, pass, ask, queue, names, said, release, taken, given, asked, tracker, clock,
    get service() {
      return service;
    },
    restart(next) {
      config = next;
      start();
    },
  };
}

test("a card taken back, or whose work ended without a merge, is not taken again until it is moved or delegated", async (t) => {
  const w = world(t);
  w.card("APP-1");
  await w.pass();
  await w.release(await w.ask());
  // The work is over and the person takes the card back: it is still in Todo, delegated to nobody.
  w.change("APP-1", { delegated: false });
  for (let i = 0; i < 4; i += 1) await w.pass();
  assert.equal(await w.ask(), null);
  assert.deepEqual([w.names(), w.taken], [[], ["APP-1"]]);

  // Out of Todo and back, which is the person moving it.
  w.change("APP-1", { ready: false });
  await w.pass(SEARCH_LAG_MS);
  w.change("APP-1", { ready: true });
  await w.pass();
  await w.release(await w.ask());
  assert.equal(w.taken.length, 2);

  // Delegated by a person: theirs to give as often as they like.
  w.change("APP-1", { delegated: false });
  w.service.board.enqueue({ installation: "lin", project: "app", delivery: "again", person: OWNER, card: { id: "APP-1", priority: 0, createdAt: "2026-12-25T09:00:00Z" } });
  w.change("APP-1", { delegated: true });
  assert.equal((await w.ask()).id, "APP-1");
});

test("a ready card taken out of the queue before it starts is not offered again, and nothing is written for it", async (t) => {
  const w = world(t);
  w.card("APP-1");
  await w.pass();
  const [entry] = w.queue();
  assert.equal(entry.taken, "ready");
  const { run } = w.service.head.handle("run", { email: OWNER, card: "APP-1" })[1];
  assert.equal(w.service.head.handle("stop", { email: OWNER, card: "APP-1", run })[0], 200);
  await w.pass();
  await w.pass(SEARCH_LAG_MS);
  assert.deepEqual([w.names(), w.said(), w.taken], [[], [], []]);
});

test("many ready cards are a bounded queue and nothing on the tracker, until one is taken and says so once", async (t) => {
  const w = world(t);
  for (let n = 1; n <= READY_MAX + 10; n += 1) w.card(`APP-${n}`, { priority: n === READY_MAX + 5 ? 1 : 3 });
  await w.pass();
  await w.pass();
  assert.equal(w.queue().length, READY_MAX);
  assert.equal(w.names()[0], `APP-${READY_MAX + 5}`);
  assert.deepEqual([w.said(), w.taken], [[], []]);

  const claim = await w.ask();
  await w.service.tick();
  assert.equal(claim.sessionId, `session-APP-${READY_MAX + 5}`);
  assert.deepEqual(w.taken, [`APP-${READY_MAX + 5}`]);
  assert.deepEqual(w.tracker.data.applied.map((entry) => [entry.sessionId, entry.content.body]), [[claim.sessionId, strings.intake.taken]]);
  // The place it left is filled at the next look, once the machine is free again.
  await w.release(claim);
  await w.pass();
  assert.equal(w.queue().length, READY_MAX);
});

test("only a Todo card that is nobody else's is taken, and a blocked one waits its turn", async (t) => {
  const w = world(t);
  w.card("BACKLOG", { ready: false });
  w.card("THEIRS", { assignees: ["colleague@example.com"] });
  w.card("AGENT", { otherDelegate: true });
  w.card("MINE", { assignees: [OWNER.toUpperCase()] });
  w.card("BLOCKED", { priority: 1, blockedBy: [{ id: "x", identifier: "APP-9" }] });
  await w.pass();
  assert.deepEqual(w.names(), ["BLOCKED", "MINE"]);
  assert.deepEqual(w.queue()[0].reasons, [{ code: "blocked", by: ["APP-9"] }]);
  assert.equal((await w.ask()).id, "MINE");
});

test("a card that leaves Todo, is assigned or loses the label before it starts leaves the queue without a word", async (t) => {
  const w = world(t, { projects: [{ ...PROJECT, label: "vera-ready" }] });
  for (const id of ["MOVED", "ASSIGNED", "UNLABELLED", "STAYS"]) w.card(id, { labels: [{ name: "vera-ready" }] });
  await w.pass();
  assert.equal(w.queue().length, 4);
  w.change("MOVED", { ready: false });
  w.change("ASSIGNED", { assignees: ["colleague@example.com"] });
  w.change("UNLABELLED", { labels: [] });
  await w.pass();
  assert.deepEqual(w.names(), ["STAYS"]);
  // Read again as a machine asks, with no look in between: it is not taken either.
  w.change("STAYS", { ready: false });
  assert.equal(await w.ask(), null);
  assert.deepEqual([w.names(), w.said(), w.taken, w.service.head.handle("run", { email: OWNER, card: "MOVED" })[0]], [[], [], [], 404]);
  // Back in Todo, it is taken: leaving before the start holds nothing against a card.
  w.change("STAYS", { ready: true });
  await w.pass();
  assert.equal((await w.ask()).id, "STAYS");
});

test("turning the switch off removes what was not started and leaves what is in hand", async (t) => {
  const w = world(t);
  w.card("APP-1");
  w.card("APP-2");
  await w.pass();
  const claim = await w.ask();
  w.restart([{ ...PROJECT, takeReady: false }]);
  assert.deepEqual(w.names(), []);
  assert.ok(w.service.board.holds({ key: claim.key, runner: claim.runner, epoch: claim.epoch }));
});

test("the tracker is asked nothing while no project takes ready cards or no machine is free", async (t) => {
  const off = world(t, { projects: [{ ...PROJECT, takeReady: false }] });
  off.card("APP-1");
  await off.pass();
  assert.equal(off.asked.looks, 0);

  const busy = world(t);
  await busy.service.tick();
  assert.equal(busy.asked.looks, 0, "no machine");
  busy.card("APP-1");
  await busy.pass();
  await busy.ask();
  await busy.pass();
  await busy.pass();
  assert.equal(busy.asked.looks, 1, "its one place is taken");
});

test("a card a person delegates while it waits is theirs, not one Vera took", async (t) => {
  const w = world(t);
  w.card("APP-1");
  await w.pass();
  w.change("APP-1", { delegated: true });
  assert.deepEqual(w.service.board.enqueue({ installation: "lin", project: "app", delivery: "d1", sessionId: "s1", person: OWNER, card: { id: "APP-1", priority: 0, createdAt: "2026-12-25T09:00:00Z" } }).queued, true);
  assert.equal(w.queue()[0].taken, undefined);
  assert.equal((await w.ask()).sessionId, "s1");
  assert.deepEqual(w.taken, []);
});

test("an urgent card made ready while every place was taken is the next one, with no pass of the service in between", async (t) => {
  const w = world(t);
  w.card("APP-1", { priority: 3 });
  w.card("APP-2", { priority: 3 });
  await w.pass();
  const first = await w.ask();
  w.card("URGENT", { priority: 1 });
  await w.pass();
  await w.pass();
  assert.ok(w.service.board.release({ key: first.key, runner: first.runner, epoch: first.epoch }));
  assert.equal((await w.ask()).id, "URGENT");
});

test("an event of the tracker takes a card that left Todo out of the queue at once, and writes nothing of it down", async (t) => {
  const w = world(t);
  w.card("APP-1");
  await w.pass();
  const raw = Buffer.from(JSON.stringify({ type: "Issue", action: "update", webhookTimestamp: w.clock.at, data: { id: "APP-1", state: { type: "backlog" } }, updatedFrom: { stateId: "s" } }));
  const headers = { "linear-delivery": "d1", "linear-signature": createHmac("sha256", "secret").update(raw).digest("hex") };
  assert.deepEqual(w.service.intake.receive(headers, raw), [200, {}]);
  assert.deepEqual([w.names(), w.service.store.state.intake.inbox, Object.keys(w.service.store.state.intake.seen)], [[], [], []]);
});

test("a card Vera already had where it stands, finished before the board remembers, is not taken", async (t) => {
  const w = world(t);
  w.card("APP-1", { hadIt: true });
  await w.pass();
  assert.equal(await w.ask(), null);
  await w.pass(SEARCH_LAG_MS);
  assert.deepEqual([w.names(), w.said(), w.taken], [[], [], []]);
  // Moved by somebody since: the tracker no longer says she had it where it is.
  w.change("APP-1", { ready: false });
  await w.pass();
  w.change("APP-1", { ready: true, hadIt: false });
  await w.pass();
  assert.equal((await w.ask()).id, "APP-1");
});

test("a card moved to a team that is not the project's is not taken, before any look sees it", async (t) => {
  const w = world(t);
  w.card("APP-1");
  await w.pass();
  w.change("APP-1", { teamKey: "OTHER" });
  assert.equal(await w.ask(), null);
  assert.deepEqual([w.names(), w.taken], [[], []]);
});

test("a stop while a card is being marked is said on it and the delegation is given back", async (t) => {
  const w = world(t);
  w.card("APP-1");
  await w.pass();
  const take = w.tracker.take;
  w.tracker.take = async (id) => {
    const { run } = w.service.head.handle("run", { email: OWNER, card: id })[1];
    assert.equal(w.service.head.handle("stop", { email: OWNER, card: id, run })[0], 200);
    return take(id);
  };
  assert.equal(await w.ask(), null);
  await w.service.tick();
  await w.service.tick();
  assert.deepEqual(w.given, ["APP-1"]);
  assert.deepEqual(w.tracker.data.applied.map((entry) => [entry.kind, entry.content?.body ?? entry.body]), [["comment", strings.stopped(OWNER)], ["activity", strings.intake.stopped]]);
});

test("what was put first stays first when a person delegates it", async (t) => {
  const w = world(t);
  w.card("APP-1", { priority: 1 });
  w.card("APP-2", { priority: 4 });
  await w.pass();
  assert.equal(w.service.head.handle("first", { email: OWNER, card: "APP-2", on: true })[0], 200);
  // The read that shows the delegation may come before the delegation itself does.
  w.change("APP-2", { delegated: true });
  await w.pass();
  w.service.board.enqueue({ installation: "lin", project: "app", delivery: "d1", sessionId: "s1", person: OWNER, card: { id: "APP-2", identifier: "APP-2", priority: 4, createdAt: "2026-12-25T09:00:00Z" } });
  assert.deepEqual(w.queue().map(({ card, first }) => [card, Boolean(first)]), [["APP-2", true], ["APP-1", false]]);
});

test("what is said on a card Vera took is in the card's language, and nothing is read for it before", async (t) => {
  const w = world(t);
  let read = 0;
  w.tracker.describeCard = async () => ((read += 1), { title: "Le fatture non si esportano", description: "Il pulsante non fa niente quando la lista è vuota e non dice che cosa manca." });
  w.card("APP-1");
  await w.pass();
  await w.pass();
  assert.equal(read, 0);
  await w.ask();
  await w.service.tick();
  assert.deepEqual(w.said(), [chatStrings("it").code.intake.taken]);
});

test("a mark the tracker refused leaves nothing to give back, and one that may have landed is finished", async (t) => {
  const refused = world(t);
  refused.card("APP-1");
  await refused.pass();
  refused.tracker.refuses = new TrackerError("permanent", "not allowed to delegate");
  assert.equal(await refused.ask(), null);
  const { run } = refused.service.head.handle("run", { email: OWNER, card: "APP-1" })[1];
  assert.equal(refused.service.head.handle("stop", { email: OWNER, card: "APP-1", run })[0], 200);
  await refused.service.tick();
  assert.deepEqual([refused.given, refused.said()], [[], []]);

  // No answer: the write may have landed, so the history that shows it is Vera's own and the card is taken all the same.
  const lost = world(t);
  lost.card("APP-1");
  await lost.pass();
  lost.tracker.refuses = new TrackerError("transient", "no answer");
  assert.equal(await lost.ask(), null);
  lost.tracker.refuses = null;
  lost.change("APP-1", { delegated: true, hadIt: true });
  await lost.pass(SEARCH_LAG_MS);
  assert.equal((await lost.ask()).id, "APP-1");
});

test("a card its tracker will not mark stays in the queue and is not tried at every poll", async (t) => {
  const w = world(t);
  w.card("APP-1");
  await w.pass();
  w.tracker.refuses = new TrackerError("permanent", "not allowed to delegate");
  let tried = 0;
  const take = w.tracker.take;
  w.tracker.take = async (id) => ((tried += 1), take(id));
  assert.equal(await w.ask(), null);
  assert.equal(await w.ask(), null);
  assert.equal(tried, 1);
  assert.deepEqual([w.names(), w.said()], [["APP-1"], []]);
  assert.deepEqual(w.service.board.queue()[0].reasons, [{ code: "unread" }], "the queue says why it is passed over");
  w.tracker.refuses = null;
  await w.pass(SEARCH_LAG_MS);
  assert.equal((await w.ask()).id, "APP-1");
});
