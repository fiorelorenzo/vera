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
    readSource: async () => ({ identifier: "APP-1", teamId: "team", projectId: "proj", labels: [{ id: "l-repo", name: "app", group: "repo" }] }),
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

test("a plan writes nothing until the person says yes, and then each card once", async (t) => {
  const { service, questions, created } = await setup(t);
  const plan = { beside: "APP-1", title: "Export", cards: [{ title: "Exporter", description: "d" }, { title: "Button", description: "d" }] };
  assert.equal((await service.propose({ email: "bo@example.com" }, plan)).ok, false);
  assert.equal((await service.propose({ email: ADA }, plan)).ok, true);
  await service.tick();
  assert.equal(created.length, 0);
  const [gate] = (await questions.list({ status: "pending" })).gates;
  assert.match(gate.question, /Exporter/);
  await questions.resolve({ gateId: gate.id, resolution: "Create them" });
  await service.tick();
  await service.tick();
  assert.deepEqual(created.map((card) => [card.title, card.teamId, card.projectId]), [["Exporter", "team", "proj"], ["Button", "team", "proj"]]);

  await service.propose({ email: ADA }, plan);
  const [second] = (await questions.list({ status: "pending" })).gates;
  await questions.resolve({ gateId: second.id, resolution: "Drop" });
  await service.tick();
  assert.equal(created.length, 2);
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
