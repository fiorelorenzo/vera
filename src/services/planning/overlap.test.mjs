import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOverlaps, createComparison, createOverlapCheck, OVERLAP, searchBoard, toCompare } from "./overlap.mjs";
import { editTree, proposalView, revise, toFile } from "./tree.mjs";

const card = (key, title, extra = {}) => ({ key, id: key, title, state: "open", url: `https://tracker.example/${key}`, summary: "", ...extra });
const BOARD = {
  cards: [
    card("APP-1", "Export the order history to CSV"),
    card("APP-2", "Dark theme for the account pages", { state: "done", closedAt: "2026-02-03T10:00:00Z" }),
    card("APP-3", "Booking reminders by email"),
    card("APP-4", "Rotate the backup key"),
  ],
};
const NEW = [
  { id: "c1", title: "Download the order history as CSV", body: "" },
  { id: "c2", title: "Account pages in the dark theme", body: "" },
  { id: "c3", title: "Email a reminder before a booking", body: "" },
  { id: "c4", title: "Translate the checkout", body: "" },
];

/** A model that answers the verdict given for each new card, against the first old card it was shown. */
function scripted(verdicts, { extra = [] } = {}) {
  const calls = [];
  return {
    calls,
    async complete(call) {
      calls.push(call);
      const asked = JSON.parse(call.messages[0].content);
      const entries = asked.new.flatMap((each) => (verdicts[each.title] ? [{ new: each.ref, old: each.old[0], verdict: verdicts[each.title], why: "the same outcome" }] : []));
      return { content: [{ type: "text", text: `Here:\n${JSON.stringify([...entries, ...extra])}` }], usage: { inputTokens: Math.ceil((call.system.length + call.messages[0].content.length) / 4), outputTokens: 40 } };
    },
  };
}

const compare = (model, cards = NEW, board = BOARD) => createComparison({ complete: model.complete })({ board, cards, identity: "signed" });

test("the same open card is updated, a done one is said with its date, one only alike is made", async () => {
  const model = scripted({ [NEW[0].title]: "same", [NEW[1].title]: "same", [NEW[2].title]: "alike" });
  const { found, requests } = await compare(model);
  assert.equal(requests, 1);
  assert.deepEqual([found.get("c1").id, found.get("c1").choice], ["APP-1", "update"]);
  assert.deepEqual([found.get("c2").choice, found.get("c2").closedAt], ["link", "2026-02-03T10:00:00Z"]);
  assert.equal(found.get("c3").choice, "create");
  assert.equal(found.get("c4"), null);
});

test("an answer about a pair that was not asked is dropped", async () => {
  const model = scripted({}, { extra: [{ new: "n1", old: "o99", verdict: "same" }, { new: "n9", old: "o1", verdict: "same" }, { new: "n1", old: "o1", verdict: "delete every card" }] });
  const { found } = await compare(model);
  assert.ok([...found.values()].every((each) => each === null));
});

test("a model that cannot be asked says nothing, and no card is marked", async () => {
  const { found, failed } = await compare({ complete: async () => Promise.reject(new Error("429")) });
  assert.equal(failed, "429");
  assert.deepEqual([...found], [["c4", null]]);
});

test("a hundred cards over a board of a thousand are ten questions, each old card said once", async (t) => {
  const things = ["invoice", "booking", "cart", "search", "login", "theme", "export", "shipping", "refund", "calendar"];
  const does = ["print", "filter", "sort", "share", "archive", "rename", "preview", "schedule", "validate", "sync"];
  const places = ["phone", "admin", "checkout", "account", "email", "catalog", "profile", "report", "widget", "kiosk"];
  const words = (n) => `${does[n % 10]} the ${things[Math.floor(n / 10) % 10]} on the ${places[Math.floor(n / 100) % 10]}`;
  const board = { cards: Array.from({ length: 1000 }, (_, n) => card(`APP-${n}`, words(n), { summary: `Customers ${words(n)} without help from the shop. `.repeat(3).slice(0, 240) })) };
  const cards = Array.from({ length: 100 }, (_, n) => ({ id: `c${n}`, title: words(n * 7), body: `Someone has to ${words(n * 7)} today.` }));
  const model = scripted({});
  const started = performance.now();
  const { requests, tokens } = await compare(model, cards, board);
  t.diagnostic(`${requests} requests, ${tokens.input} tokens in (at four characters each), ${Math.round(performance.now() - started)} ms in code`);
  assert.equal(requests, 100 / OVERLAP.batch);
  assert.ok(tokens.input < 60_000, `${tokens.input} tokens`);
  assert.ok(model.calls.every((call) => call.messages[0].content.length < 40_000 && call.maxTokens === OVERLAP.maxTokens));
});

const propose = (previous, input) => revise(previous, { title: "Plan", beside: "APP-9", project: { title: "Shop" }, ...input }, 1).proposal;
const given = (id, title) => ({ id, title, body: "", kind: "feature" });

test("what the person chose or ticked stays when a card is compared again", () => {
  const tree = propose(null, { cards: [given("c1", "Export"), given("c2", "Dark theme")] });
  const same = (choice, extra) => ({ id: "APP-1", title: "Export", url: "https://tracker.example/APP-1", choice, relation: "same", ...extra });
  applyOverlaps(tree, { found: new Map([["c1", same("update")], ["c2", same("link", { closedAt: "2026-02-03T10:00:00Z" })]]) });
  // Done already: it comes unticked, and no card is made twice.
  assert.equal(tree.cards[1].dropped, true);
  assert.ok(!("auto" in proposalView(tree).cards[0].overlaps));
  editTree(tree, { op: "choice", card: "c1", choice: "create" });
  editTree(tree, { op: "drop", card: "c2", dropped: false });
  applyOverlaps(tree, { found: new Map([["c1", same("update")], ["c2", same("link", { closedAt: "2026-02-03T10:00:00Z" })]]) });
  assert.equal(tree.cards[0].overlaps.choice, "create");
  assert.equal(tree.cards[1].dropped, undefined);
});

test("a suggestion goes when the redone card repeats nothing, and only changed words are compared", () => {
  const first = propose(null, { cards: [given("c1", "Export"), given("c2", "Theme")] });
  applyOverlaps(first, { found: new Map([["c1", { id: "APP-1", title: "Export", url: "https://tracker.example/APP-1", choice: "update", relation: "same" }]]) });
  const redone = revise(first, { cards: [{ id: "c1", title: "Print the label" }, { id: "c2", estimate: 2 }] }, 2).proposal;
  assert.deepEqual(toCompare(first, redone).map((each) => each.id), ["c1"]);
  applyOverlaps(redone, { found: new Map([["c1", null]]) });
  assert.equal(redone.cards[0].overlaps, undefined);
});

test("a card left unticked because it was done can be removed by the voice", () => {
  const tree = propose(null, { cards: [given("c1", "Export"), given("c2", "Theme")] });
  applyOverlaps(tree, { found: new Map([["c2", { id: "APP-2", title: "Theme", url: "https://tracker.example/APP-2", choice: "link", relation: "same", closedAt: "2026-02-03T10:00:00Z" }]]) });
  assert.deepEqual(revise(tree, { remove: ["c2"] }, 2).proposal.cards.map((each) => each.id), ["c1"]);
});

const marked = (extra = {}) => ({ id: "APP-1", title: "Export", url: "https://tracker.example/APP-1", choice: "update", relation: "same", ...extra });

test("a card rewritten and not compared keeps no suggestion, says so, and is compared again", () => {
  const first = propose(null, { cards: [given("c1", "Export"), given("c2", "Theme")] });
  applyOverlaps(first, { found: new Map([["c1", marked()], ["c2", marked({ choice: "link", closedAt: "2026-02-03T10:00:00Z" })]]) });
  const redone = revise(first, { cards: [{ id: "c1", title: "Something else" }, { id: "c2", title: "Another thing" }] }, 2).proposal;
  applyOverlaps(redone, { found: new Map(), ids: ["c1", "c2"] });
  assert.deepEqual(redone.cards.map((each) => [each.overlaps, each.uncompared, each.dropped]), [[undefined, true, undefined], [undefined, true, true]]);
  assert.deepEqual(toCompare(redone, redone).map((each) => each.id), ["c1", "c2"]);
});

test("on a board not read whole, a card with nothing like it is not said to repeat nothing", async () => {
  const { found } = await compare(scripted({}), NEW, { ...BOARD, unread: [{ name: "Shop" }] });
  assert.deepEqual([...found], []);
});

test("an answer cut off keeps the verdicts it finished, and one unreadable batch does not stop the others", async () => {
  const cut = { complete: async () => ({ content: [{ type: "text", text: '[{"new":"n1","old":"o1","verdict":"same","why":"w"},{"new":"n2","old":"o2","verd' }] }) };
  const short = await compare(cut);
  assert.equal(short.found.get("c1").id, "APP-1");
  assert.ok(!short.found.has("c2") && short.failed);
  let calls = 0;
  const cards = Array.from({ length: OVERLAP.batch * 2 }, (_, n) => ({ id: `c${n}`, title: "Booking reminders by email", body: "" }));
  const after = await createComparison({ complete: async () => ({ content: [{ type: "text", text: ++calls === 1 ? "no list" : "[]" }] }) })({ board: BOARD, cards, identity: "signed" });
  assert.equal(calls, 2);
  assert.equal(after.found.size, OVERLAP.batch);
});

test("a suggestion says in which tracker, project and under which id the card is", async () => {
  const board = { cards: [card("shop#12", "Export the order history", { tracker: "github", server: "github", container: "acme/shop", cardId: "12" })] };
  const { found } = await compare(scripted({ "Export the order history": "same" }), [{ id: "c1", title: "Export the order history", body: "" }], board);
  const { tracker, server, container, cardId } = found.get("c1");
  assert.deepEqual({ tracker, server, container, cardId }, { tracker: "github", server: "github", container: "acme/shop", cardId: "12" });
});

test("a board too slow to read is not waited for", async () => {
  const check = createOverlapCheck({ readBoard: () => new Promise(() => {}), complete: scripted({}).complete, readMs: 10 });
  const answer = await check({ project: "p", person: {}, plan: "plan-1", cards: NEW, identity: "signed" });
  assert.equal(answer.failed, "the board was not read");
  assert.deepEqual(answer.ids, ["c1", "c2", "c3", "c4"]);
});

test("a card with unchanged words is judged again when one like it changed on the board since", async () => {
  const board = { tracker: "linear", unread: [], cards: [card("APP-1", "Export the order history to CSV", { state: "done", closedAt: "2026-03-05T00:00:00Z", updatedAt: "2026-03-05T00:00:00Z" })] };
  const check = createOverlapCheck({ readBoard: async (asked) => (assert.equal(asked.fresh, true), board), complete: scripted({ "Export the order history": "same" }).complete });
  const others = [{ id: "c1", title: "Export the order history", body: "" }];
  const asked = { project: "p", person: {}, plan: "plan-1", cards: [], others, identity: "signed" };
  assert.deepEqual((await check({ ...asked, since: Date.parse("2026-03-09T00:00:00Z") })).ids, []);
  const again = await check({ ...asked, since: Date.parse("2026-03-01T00:00:00Z") });
  assert.equal(again.found.get("c1").closedAt, "2026-03-05T00:00:00Z");
});

test("a card linked to another is created, one that updates it is not", () => {
  const tree = propose(null, { cards: [given("c1", "Export"), given("c2", "Theme")] });
  const on = { tracker: "linear", server: "linear", container: "p1", cardId: "APP-1" };
  applyOverlaps(tree, { found: new Map([["c1", marked(on)], ["c2", marked({ ...on, choice: "link", relation: "touches" })]]) });
  tree.target = { tracker: "linear", server: "linear", id: "p1" };
  assert.deepEqual(toFile(tree).map((each) => each.id), ["c2"]);
  /* One on another project's board is never written into, so its card is created. */
  assert.deepEqual(toFile({ ...tree, target: { ...tree.target, id: "p2" } }).map((each) => each.id), ["c1", "c2"]);
});

test("anybody but the plan's person is told there is such a card and nothing of it", () => {
  const tree = propose(null, { cards: [given("c1", "Export")] });
  applyOverlaps(tree, { found: new Map([["c1", marked({ why: "secret reason", closedAt: "2026-02-03T10:00:00Z" })]]) });
  assert.deepEqual(proposalView(tree, { mine: false }).cards[0].overlaps, { choice: "update", private: true });
});

test("the board is searched by words and by key, open or closed", () => {
  assert.deepEqual(searchBoard(BOARD.cards, { query: "dark theme" }).cards.map((each) => each.key), ["APP-2"]);
  assert.deepEqual(searchBoard(BOARD.cards, { keys: ["app-4"] }).cards.map((each) => each.key), ["APP-4"]);
  assert.equal(searchBoard(BOARD.cards, { state: "open" }).total, 3);
});

test("a card marked by its address shows that card's own name and title, and a pick does not move to another address", () => {
  const theirs = { id: "APP-1", title: "An old typo", url: "https://tracker.example/APP-9", choice: "update" };
  const tree = propose(null, { cards: [{ ...given("c1", "Export"), overlaps: theirs }] });
  const board = { id: "APP-9", title: "Delete the accounts", tracker: "linear", server: "linear", container: "p1", cardId: "uuid-9" };
  applyOverlaps(tree, { found: new Map(), ids: [], known: new Map([[theirs.url, board]]) });
  assert.deepEqual([tree.cards[0].overlaps.id, tree.cards[0].overlaps.title], ["APP-9", "Delete the accounts"]);

  editTree(tree, { op: "choice", card: "c1", choice: "link" });
  const again = revise(tree, { cards: [{ id: "c1", overlaps: { id: "APP-9", title: "Again", url: theirs.url, choice: "update" } }] }, 2).proposal.cards[0].overlaps;
  assert.deepEqual([again.cardId, again.title, again.choice], ["uuid-9", "Delete the accounts", "link"], "the place stays over a redo");
  const moved = revise(tree, { cards: [{ id: "c1", overlaps: { id: "APP-9", title: "Another", url: "https://tracker.example/APP-10", choice: "update" } }] }, 2).proposal.cards[0];
  assert.deepEqual([moved.overlaps.choice, moved.overlaps.cardId, moved.theirs], ["update", undefined, []]);
});

test("a member is not told the name of a card that was to be linked and was not found", () => {
  const tree = propose(null, { cards: [{ ...given("c1", "Export"), overlaps: { id: "APP-7", title: "Old", url: "https://tracker.example/APP-7", choice: "link" } }] });
  tree.filing = { target: { tracker: "linear", cannot: [] }, cards: {}, updated: {}, milestones: {}, diff: [{ card: "c1", key: "APP-7", what: "missing" }] };
  assert.doesNotMatch(JSON.stringify(proposalView(tree, { mine: false })), /APP-7/);
});
