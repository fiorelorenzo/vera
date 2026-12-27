// Which card is taken next (docs/develop/servers/code.md, "The order of the queue"): from what the tracker says at the choice, not at the delegation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { REREAD_MS, REREAD_ONE_BY_ONE_MAX, SLOW_REREAD_MS, createBoard } from "./board.mjs";
import { createStore } from "./store.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";
import { TrackerError } from "./tracker.mjs";

/** A board on a tracker double: `card` delegates one with what the tracker says of it, `take` is one choice, finished at once. */
function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: 1_000_000 };
  const tracker = fakeTracker();
  const store = createStore(join(dir, "board.json"));
  const board = createBoard({ store, tracker: () => tracker, strings: chatStrings("en").code.waits, now: () => clock.at, ...options });
  const card = (id, facts = {}, createdAt = "2026-01-01T00:00:00Z") => {
    tracker.cards[id] = facts;
    board.enqueue({ person: "ada@example.com", installation: "lin", delivery: `d-${id}`, sessionId: `s-${id}`, card: { id, identifier: id.toUpperCase(), priority: facts.priority ?? 0, createdAt, due: facts.due, position: facts.position, blockedBy: facts.blockedBy } });
  };
  const change = (id, facts) => Object.assign(tracker.cards[id], facts);
  const take = async () => {
    const claim = await board.assign({ runner: "a", capacity: 1 });
    if (claim) board.release(claim);
    return claim?.id ?? null;
  };
  return { clock, tracker, store, board, card, change, take };
}
const blocker = (id) => ({ id, identifier: id.toUpperCase() });

test("a priority raised, a blocker added or finished and an urgent card added each change which card the next choice takes", async (t) => {
  const { card, change, take, clock } = setup(t);
  card("a", { priority: 3 });
  card("b", { priority: 4 });
  card("c", { priority: 4 });
  card("d", { priority: 4 });
  change("b", { priority: 1 });
  assert.equal(await take(), "b", "raised since it was delegated");
  change("a", { blockedBy: [blocker("x")] });
  assert.equal(await take(), "c", "a blocker outside Vera's hands holds it");
  card("e", { priority: 1 });
  assert.equal(await take(), "e");
  change("a", { blockedBy: [] });
  assert.equal(await take(), "a");
  change("d", { blockedBy: [blocker("x")] });
  assert.equal(await take(), null);
  change("d", { blockedBy: [] });
  clock.at += SLOW_REREAD_MS;
  assert.equal(await take(), "d", "with only blocked cards left they are still read again, now and then");
});

test("put first, priority, due date, the board, age; a blocker takes the priority of what it blocks, through a chain, and a cycle takes none", async (t) => {
  const { card, board, take } = setup(t);
  card("old", { priority: 2 }, "2025-01-01T00:00:00Z");
  card("low", { priority: 2, position: 7 });
  card("high", { priority: 2, position: -3 });
  card("later", { priority: 2, due: "2026-05-01" });
  card("sooner", { priority: 2, due: "2026-03-01" });
  card("root", {});
  card("middle", { priority: 4, blockedBy: [blocker("root")] });
  card("urgent", { priority: 1, blockedBy: [blocker("middle")] });
  card("p", { priority: 1, blockedBy: [blocker("q")] });
  card("q", { priority: 3, blockedBy: [blocker("p")] });
  card("chosen", {});
  board.first("lin:chosen", true);
  const queue = board.queue();
  assert.deepEqual(queue.map(({ card }) => card), ["CHOSEN", "MIDDLE", "P", "Q", "ROOT", "URGENT", "SOONER", "LATER", "HIGH", "LOW", "OLD"]);
  const root = queue.find(({ card }) => card === "ROOT");
  assert.deepEqual([root.priority, root.raisedTo, root.raisedBy, root.reasons], [0, 1, "URGENT", [{ code: "no-machine" }]]);
  assert.deepEqual(queue.find(({ card }) => card === "Q").reasons[0], { code: "blocked", by: ["P"] });
  const taken = [];
  for (let id; (id = await take()); ) taken.push(id);
  assert.deepEqual(taken, ["chosen", "root", "sooner", "later", "high", "low", "old"], "what a blocker holds back is not taken, finished or not on this board");
});

test("a card raised by one it blocks takes its turn by age among those of that priority: its place on the board is of another", async (t) => {
  for (const [born, order] of [["2026-01-03T00:00:00Z", ["DRAGGED", "URGENT", "ROOT"]], ["2025-12-01T00:00:00Z", ["ROOT", "DRAGGED", "URGENT"]]]) {
    const { card, board } = setup(t);
    card("dragged", { priority: 1, position: 5 }, "2026-01-02T00:00:00Z");
    // Far up or far down among the low ones, which says nothing among the urgent.
    card("root", { priority: 4, position: born < "2026" ? 100 : -100 }, born);
    card("urgent", { priority: 1, position: 9, blockedBy: [blocker("root")] }, "2026-01-01T00:00:00Z");
    assert.deepEqual(board.queue().map(({ card }) => card), order);
  }
});

test("a tracker that does not answer leaves the last known order, and never gives a card known to be blocked", async (t) => {
  const { card, change, take, tracker, board, clock } = setup(t);
  card("a", { priority: 1, blockedBy: [blocker("x")] });
  card("b", { priority: 3 });
  card("c", { priority: 4 });
  const { readCard } = tracker;
  tracker.readCards = async () => {
    throw new TrackerError("transient", "no answer");
  };
  assert.equal(await take(), "b", "the read of many failed, the card taken is still read");
  tracker.readCard = async () => {
    throw new TrackerError("transient", "no answer");
  };
  clock.at += REREAD_MS;
  assert.equal(await take(), null, "no run starts on a card that cannot be read");
  assert.deepEqual(board.queue().map(({ card }) => card), ["A", "C"]);
  assert.deepEqual(board.queue()[1].reasons[0], { code: "unread" });
  tracker.readCard = readCard;
  delete tracker.readCards;
  clock.at += REREAD_MS;
  assert.equal(await take(), "c");
});

test("a card that cannot be read, or a tracker that does not answer at all, is not asked again at every poll", async (t) => {
  const { card, take, tracker, clock } = setup(t);
  for (const id of ["gone", "b", "c"]) card(id);
  const { readCard } = tracker;
  let asked = 0;
  let down = false;
  const failing = () => Promise.reject(new TrackerError("transient", "no answer"));
  tracker.readCard = (id) => ((asked += 1), down || id === "gone" ? failing() : readCard(id));
  // The read of many leaves out what the tracker does not show.
  tracker.readCards = async (ids) => {
    asked += 1;
    return down ? failing() : new Map(await Promise.all(ids.filter((id) => id !== "gone").map(async (id) => [id, await readCard(id)])));
  };
  assert.equal(await take(), "b");
  assert.equal(await take(), "c");
  assert.equal(await take(), null);
  asked = 0;
  for (let poll = 0; poll < 20; poll += 1) assert.equal(await take(), null);
  assert.equal(asked, 0, "the card that cannot be read is left alone");

  for (const id of ["d", "e", "f"]) card(id);
  down = true;
  for (let poll = 0; poll < 20; poll += 1) assert.equal(await take(), null);
  assert.equal(asked, 2, "the read of all and one card say the tracker is down");
  clock.at += REREAD_MS;
  down = false;
  assert.equal(await take(), "d");
});

test("a tracker read one card at a time is looked at less often, and every card past the most read at once has its turn", async (t) => {
  const { card, take, tracker, change, clock } = setup(t);
  let asked = 0;
  const { readCard } = tracker;
  tracker.readCard = (id) => ((asked += 1), readCard(id));
  const ids = Array.from({ length: REREAD_ONE_BY_ONE_MAX + 5 }, (_, at) => `c${String(at).padStart(2, "0")}`);
  for (const id of ids) card(id, { blockedBy: [blocker("x")] });
  assert.equal(await take(), null);
  assert.equal(asked, REREAD_ONE_BY_ONE_MAX);
  clock.at += SLOW_REREAD_MS - 1;
  assert.equal(await take(), null);
  assert.equal(asked, REREAD_ONE_BY_ONE_MAX);
  change(ids.at(-1), { blockedBy: [] });
  clock.at += 1;
  assert.equal(await take(), ids.at(-1), "the last of the order is read although thirty stand before it");
});

test("the waiting cards are read in one request and only the taken one again; with nothing but blocked cards, not at every ask", async (t) => {
  const { card, change, take, tracker, clock } = setup(t);
  const reads = [];
  const { readCard } = tracker;
  tracker.readCard = (id) => (reads.push(id), readCard(id));
  tracker.readCards = async (ids) => (reads.push(ids.length), new Map(await Promise.all(ids.map(async (id) => [id, await readCard(id)]))));
  for (const id of ["a", "b", "c"]) card(id, { priority: 4 });
  // The read of many is behind the card's own: the one about to be taken turns out to be blocked, and the next is taken.
  tracker.readCards = async (ids) => (reads.push(ids.length), new Map(ids.map((id) => [id, { delegated: true, closed: false }])));
  change("a", { blockedBy: [blocker("x")] });
  assert.equal(await take(), "b");
  assert.deepEqual(reads, [3, "a", "b"]);
  change("c", { blockedBy: [blocker("x")] });
  assert.equal(await take(), null);
  reads.length = 0;
  assert.equal(await take(), null);
  assert.deepEqual(reads, []);
  clock.at += REREAD_MS;
  assert.equal(await take(), null);
  assert.equal(reads[0], 2);
});

test("a spent request budget is waited out before the tracker is asked again", async (t) => {
  const { card, take, tracker, clock } = setup(t);
  card("a");
  const { readCard } = tracker;
  let asked = 0;
  tracker.readCard = async () => {
    asked += 1;
    throw new TrackerError("rate-limited", "slow down", { resetAt: clock.at + 3600_000 });
  };
  assert.equal(await take(), null);
  assert.equal(await take(), null);
  assert.equal(asked, 1);
  tracker.readCard = readCard;
  clock.at += 3600_000;
  assert.equal(await take(), "a");
});

test("the lowest of the total, the project's, the machine's by name and the machine's own applies, and lowering one stops no card in hand", async (t) => {
  const limits = { atOnce: 3, machines: [{ name: "Desk", atOnce: 2 }] };
  const { board, tracker } = setup(t, { limits, projects: [{ id: "app" }, { id: "web", atOnce: 1 }] });
  for (const [id, project] of [["w1", "web"], ["w2", "web"], ["a1", "app"], ["a2", "app"], ["a3", "app"], ["a4", "app"]]) {
    tracker.cards[id] = {};
    board.enqueue({ person: "ada@example.com", installation: "lin", project, delivery: `d-${id}`, card: { id, priority: 0, createdAt: "2026-01-01T00:00:00Z", identifier: id } });
  }
  // One card a project of one takes comes first in the order.
  board.first("lin:w2", true);
  board.first("lin:w1", true);
  const about = (name, capacity) => ({ name, capacity, canRun: true, person: "ada@example.com" });
  board.report("desk", about("desk", 16));
  board.report("laptop", about("laptop", 1));
  const take = async (runner, capacity) => (await board.assign({ runner, capacity }))?.id ?? null;
  assert.equal(await take("desk", 16), "w1");
  assert.equal(await take("desk", 16), "a1", "the project of one has its card");
  assert.equal(await take("desk", 16), null, "Settings gives this machine two");
  assert.deepEqual(board.queue().find(({ card }) => card === "w2").reasons, [{ code: "project-limit", limit: 1 }]);
  assert.equal(await take("laptop", 1), "a2");
  assert.equal(await take("laptop", 1), null);
  limits.machines = [];
  assert.equal(await take("desk", 16), null, "three in all");
  assert.deepEqual(board.queue().find(({ card }) => card === "a3").reasons.map(({ code }) => code), ["total-limit"]);
  limits.atOnce = 4;
  assert.equal(await take("desk", 16), "a3");
  limits.atOnce = 1;
  assert.equal(await take("desk", 16), null);
  assert.equal(board.queue().length, 2, "the four in hand stay");
});

test("a card another stands before says which one, at once and in the session", async (t) => {
  const { card, board, store } = setup(t);
  card("a", { blockedBy: [blocker("app-9")] });
  board.explain();
  board.explain();
  assert.equal(store.state.outbox.length, 1);
  assert.equal(store.state.outbox[0].content.body, chatStrings("en").code.waits.blocked(["APP-9"]));
});
