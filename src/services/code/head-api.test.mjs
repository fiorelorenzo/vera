import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { createHeadApi } from "./head-api.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const ADA = "ada@example.com";

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "code-head-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-04T10:00:00Z") };
  const now = () => clock.at;
  const tracker = fakeTracker();
  const created = [];
  Object.assign(tracker, {
    readSource: async () => ({
      identifier: "APP-1",
      teamId: "team",
      projectId: "proj",
      labels: [{ id: "l-repo", name: "app", group: "repo" }, { id: "l-own", name: "bug", group: "type" }],
      teamLabels: [{ id: "l-bug", name: "bug", group: "type" }, { id: "l-feature", name: "feature", group: "type" }, { id: "l-web", name: "area:web", group: null }, { id: "l-api", name: "area:api", group: null }],
    }),
    createIssue: async (input) => (created.push(input), { id: input.id, identifier: `APP-${created.length + 1}`, url: "https://linear.app/x" }),
  });
  const questions = createGateBroker({ dir: () => join(dir, "gates"), now });
  const pushed = [];
  const service = createCodeService({ zone: "UTC", stateDir: dir, owner: ADA, installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [{ id: "app", repos: [], delivery: {} }], questions, strings: chatStrings("en").code, notify: (notice) => pushed.push(notice), now });
  service.board.enqueue({ installation: "lin", project: "app", delivery: "d1", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const head = (op, body) => service.head.handle(op, { email: ADA, ...body });
  return { service, head, questions, created, pushed, clock };
}

test("a run is read and stopped as the person saw it; one that changed since, or another person's, is left alone", async (t) => {
  const { service, head } = await setup(t);
  const [, seen] = head("run", { card: "app-1" });
  assert.deepEqual([seen.card, seen.state, seen.run, seen.canStop], ["APP-1", "queued", "d1", true]);
  assert.equal(service.head.handle("stop", { email: "bo@example.com", card: "APP-1", run: "d1" })[0], 404);
  assert.equal(head("stop", { card: "APP-1", run: "an earlier one" })[0], 409);
  assert.equal(service.store.state.cards["lin:c1"].state, "queued");
  const [status, after] = head("stop", { card: "APP-1", run: "d1" });
  assert.deepEqual([status, after.state, after.canStop], [200, "done", false]);
  assert.equal(head("stop", { card: "APP-1", run: "d1" })[0], 409);
});

test("a card is put first, and back, by its own person or by who administers, and by nobody else", async (t) => {
  const { service } = await setup(t);
  service.board.enqueue({ installation: "lin", project: "app", person: "bo@example.com", delivery: "d2", card: { id: "c2", identifier: "APP-2", priority: 4, createdAt: "2026-01-02T00:00:00Z" } });
  const first = (email, card, on = true) => service.head.handle("first", { email, card, on })[0];
  const seenBy = (email) => service.head.handle("queue", { email })[1].queue.map(({ card }) => card);
  const order = () => seenBy(ADA);
  assert.deepEqual([order(), seenBy("bo@example.com"), seenBy("cy@example.com")], [["APP-1"], ["APP-2"], []], "each person's own");
  assert.equal("queue" in service.status(), false, "nothing without the head's key");
  const everyone = createHeadApi({ store: service.store, board: service.board, owner: ADA, administers: () => true });
  const all = () => everyone.handle("queue", { email: ADA })[1].queue.map(({ card }) => card);
  assert.deepEqual(all(), ["APP-1", "APP-2"]);
  assert.equal(first("cy@example.com", "APP-2"), 404);
  assert.equal(first("bo@example.com", "APP-2"), 200);
  assert.deepEqual(all(), ["APP-2", "APP-1"]);
  assert.equal(first("bo@example.com", "app-1"), 404, "another person's card");
  assert.equal(first("bo@example.com", "lin:c2", false), 200);
  assert.deepEqual(all(), ["APP-1", "APP-2"]);
  const admin = createHeadApi({ store: service.store, board: service.board, owner: ADA, administers: (email) => email === "cy@example.com" });
  assert.equal(admin.handle("first", { email: "cy@example.com", card: "APP-2", on: true })[0], 200);
  assert.deepEqual(all(), ["APP-2", "APP-1"]);
});

test("an approved plan's cards are filed beside the person's own delegated card, under an id of their own", async (t) => {
  const { service, created } = await setup(t);
  const card = { beside: "app-1", key: "plan-0123456789abcdef/c1", title: "Exporter", description: "d", area: "api" };
  assert.equal((await service.head.handle("plan-beside", { email: "bo@example.com", beside: "APP-1" }))[0], 404, "another person's card");
  assert.equal((await service.head.handle("plan-card", { ...card, email: "bo@example.com" }))[0], 404);
  assert.equal(created.length, 0);
  assert.equal((await service.head.handle("plan-card", { ...card, email: ADA }))[0], 200);
  await service.head.handle("plan-card", { ...card, email: ADA });
  await service.head.handle("plan-card", { ...card, email: ADA, key: "plan-0123456789abcdef/c2", title: "Button", kind: "bug", area: "area:web" });
  assert.deepEqual(
    [created[0], created[2]].map((each) => [each.title, each.teamId, each.projectId, each.labelIds]),
    [
      ["Exporter", "team", "proj", ["l-repo", "l-feature", "l-api"]],
      ["Button", "team", "proj", ["l-repo", "l-bug", "l-web"]],
    ],
  );
  assert.equal(created[0].id, created[1].id, "asked again, the tracker is given the same id and makes no second card");
  assert.notEqual(created[2].id, created[0].id);
  assert.equal((await service.head.handle("plan-card", { ...card, email: ADA, key: "plan-0123456789abcdef/1" }))[0], 200, "a flat plan of 1.0.0-rc.90 files by place");
});

test("a plan with a card that would get no area is refused with the team's areas before anyone is asked", async (t) => {
  const { service } = await setup(t);
  const [status, body] = await service.head.handle("plan-beside", { email: ADA, beside: "APP-1", cards: [{ area: "web" }, { area: "nowhere" }] });
  assert.equal(status, 422);
  assert.match(body.error, /area:web, area:api/);
  assert.equal((await service.head.handle("plan-beside", { email: ADA, beside: "APP-1", cards: [{ area: "web" }, { area: "api" }] }))[0], 200);
});

test("a filed card is a ticket until put away, and pushed only once a day to a person who asked", async (t) => {
  const { service, head, pushed, clock } = await setup(t);
  const add = (id) => service.filed.add({ identifier: id, title: `T ${id}`, url: "https://linear.app/x", source: "APP-1" });
  add("APP-2");
  assert.equal(pushed.length, 0, "no push of its own");
  assert.equal(head("digest", { on: true })[1].digest, true);
  add("APP-3");
  add("APP-4");
  await service.tick();
  assert.equal(pushed.length, 0, "nothing before the hour");
  clock.at = Date.parse("2026-03-04T18:05:00Z");
  await service.tick();
  assert.deepEqual(pushed, [{ from: "2 cards filed", text: "T APP-3, T APP-4" }]);
  await service.tick();
  assert.equal(pushed.length, 1);
  assert.deepEqual(head("filed", {})[1].filed.map((card) => card.id), ["APP-4", "APP-3", "APP-2"]);
  assert.deepEqual(head("dismiss", { id: "APP-3" })[1].filed.map((card) => card.id), ["APP-4", "APP-2"]);
  clock.at += 8 * 24 * 3600_000;
  assert.deepEqual(head("filed", {})[1].filed, []);
});

test("the page is told the cards in hand, the open question each waits on and the places taken: a person's own, everyone's to who administers", async (t) => {
  const { service, head } = await setup(t);
  const { board, store } = service;
  const card = (id, identifier, person, day) => board.enqueue({ installation: "lin", project: "app", person, delivery: identifier, card: { id, identifier, priority: 2, createdAt: `2026-01-0${day}T00:00:00Z` } });
  card("c2", "APP-2", ADA, 2);
  card("c3", "APP-3", "bo@example.com", 3);
  store.update((state) => {
    Object.assign(state.cards["lin:c1"], { state: "claimed", claim: { runner: "u1/laptop", until: 1e13 }, machine: "Laptop" });
    Object.assign(state.cards["lin:c2"], { state: "delivering", delivery: { step: "merge", url: "https://github.com/a/b/pull/2", question: "g-merge" }, pr: { url: "https://github.com/a/b/pull/2" } });
  });
  const [, mine] = head("queue", {});
  assert.deepEqual(mine.queue, []);
  assert.deepEqual(
    mine.working.map(({ card, stage, machine, gate, pr }) => [card, stage, machine, gate, pr]),
    [["APP-1", "running", "Laptop", undefined, undefined], ["APP-2", "merge", undefined, "g-merge", "https://github.com/a/b/pull/2"]],
  );
  assert.deepEqual([mine.atOnce, mine.all], [{ held: 1 }, false]);
  const [, theirs] = service.head.handle("queue", { email: "bo@example.com" });
  assert.deepEqual([theirs.queue.map(({ card }) => card), theirs.working], [["APP-3"], []]);
  assert.equal(theirs.atOnce.held, 1, "the limit is everyone's, so the places taken are too");
  const admin = createHeadApi({ store, board, owner: ADA, administers: () => true });
  const [, all] = admin.handle("queue", { email: "cy@example.com" });
  assert.deepEqual([all.queue.length, all.working.length, all.all], [1, 2, true]);

  store.update((state) => (state.cards["lin:c1"].ask = { gate: "g-run", question: "Which?" }));
  assert.equal(head("queue", {})[1].working[0].gate, "g-run", "a run that asked, before its turn ends");
  board.awaitOwner({ key: "lin:c1", runner: "u1/laptop", epoch: store.state.cards["lin:c1"].epoch });
  const [waiting] = head("queue", {})[1].queue;
  assert.deepEqual([waiting.card, waiting.gate, waiting.reasons[0]], ["APP-1", "g-run", { code: "question" }]);
});

test("a card that started is not put first, nor taken off the top: there is no turn left to move", async (t) => {
  const { service, head } = await setup(t);
  for (const state of ["claimed", "delivering"]) {
    service.store.update((board) => (board.cards["lin:c1"].state = state));
    for (const on of [true, false]) assert.equal(head("first", { card: "APP-1", on })[0], 409, state);
    assert.equal(service.store.state.cards["lin:c1"].first, undefined);
  }
  service.store.update((board) => (board.cards["lin:c1"].state = "awaiting-owner"));
  assert.equal(head("first", { card: "APP-1", on: true })[0], 200, "one that waits for an answer still has its turn");
});

test("a card's address is asked of its tracker for who may see the card, and none is told where it does not answer", async (t) => {
  const { service } = await setup(t);
  let url = "https://linear.app/x/APP-1";
  const head = createHeadApi({ store: service.store, board: service.board, owner: ADA, tracker: () => ({ describeCard: async () => (url ? { url } : Promise.reject(new Error("down"))) }) });
  assert.deepEqual(await head.handle("link", { email: ADA, card: "lin:c1" }), [200, { url }]);
  assert.equal((await head.handle("link", { email: "bo@example.com", card: "lin:c1" }))[0], 404);
  url = null;
  assert.deepEqual(await head.handle("link", { email: ADA, card: "APP-1" }), [200, {}]);
});

test("a code plan from before the update keeps its yes: asked, being created or answered meanwhile, each card is filed once", async (t) => {
  const { service, questions, created } = await setup(t);
  const asked = async () => (await questions.create({ question: "Create these cards?", options: ["Create them", "Drop"], form: { code: true } })).gateId;
  const [waiting, answered, turnedDown, halfway] = [await asked(), await asked(), await asked(), await asked()];
  await questions.resolve({ gateId: answered, resolution: "Create them" });
  await questions.resolve({ gateId: turnedDown, resolution: "Drop" });
  const old = (gate, title, more = {}) => ({ gate, installation: "lin", project: "app", beside: "c1", title, cards: [{ title: `${title} 1`, description: "d" }, { title: `${title} 2`, description: "d" }], person: ADA, at: 0, status: "asking", ...more });
  service.store.update((state) => (state.plans = { [waiting]: old(waiting, "Waiting"), [answered]: old(answered, "Answered"), [turnedDown]: old(turnedDown, "Dropped"), [halfway]: old(halfway, "Halfway", { status: "creating", created: { 0: "APP-9" } }) }));
  await service.tick();
  await service.tick();
  assert.deepEqual(created.map((card) => card.title).sort(), ["Answered 1", "Answered 2", "Halfway 2"]);
  assert.deepEqual(Object.keys(service.store.state.plans), [waiting]);
  await questions.resolve({ gateId: waiting, resolution: "Create them" });
  await service.tick();
  assert.equal(created.length, 5);
  assert.equal(service.store.state.plans, undefined);
});
