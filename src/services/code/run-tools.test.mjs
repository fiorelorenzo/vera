import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const HEAD = "a".repeat(40);

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "code-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-04T10:00:00Z") };
  const now = () => clock.at;
  const tracker = fakeTracker();
  const questions = createGateBroker({ dir: () => join(dir, "gates"), now });
  const pull = { number: 7, url: "https://github.com/acme/app/pull/7", head: HEAD, draft: false, changesRequested: false, unresolvedThreads: 0, checks: [{ name: "ci", state: "success" }], required: [], changesWorkflows: false };
  const project = { id: "app", checks: [], proofs: {}, ci: true, repos: [{ repo: "acme/app", branch: "main" }], delivery: { merge: "never", preview: { trigger: "none" }, production: { trigger: "none" } } };
  const open = () => createCodeService({ userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : null), owner: "ada@example.com", stateDir: dir, installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [project], github: () => ({ facts: async () => ({ head: HEAD, pull }) }), questions, strings: chatStrings("en").code, now });
  const service = open();
  service.board.enqueue({ person: "ada@example.com", installation: "lin", project: "app", delivery: "d1", sessionId: "linear-session", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const claim = await service.board.assign({ runner: "laptop", capacity: 1 });
  const said = () => tracker.data.applied.map((entry) => (entry.kind === "link" ? entry.url : (entry.content?.body ?? entry.body)));
  return { service, open, claim, clock, tracker, questions, said };
}

test("a run that asked is stopped, and an hour later the answer brings the same session back to the same runner", async (t) => {
  const { service, open, claim, clock, questions, said } = await setup(t);
  assert.equal(claim.resume, false);
  const asked = await service.tools.ask(claim, { question: "Which colour?", options: ["red", "blue"] });
  assert.equal(asked.ok, true);
  assert.equal((await service.tools.ask(claim, { question: "Again?" })).ok, false, "one question at a time");
  assert.equal(service.board.awaitOwner(claim), true);
  assert.equal(service.board.heartbeat(claim), false);
  await service.tick();
  assert.deepEqual(said(), ["APP-1: Which colour?"]);

  clock.at += 3600_000;
  const restarted = open();
  assert.equal(await restarted.board.assign({ runner: "laptop", capacity: 1 }), null, "still waiting");
  const [gate] = (await questions.list({ status: "pending" })).gates;
  assert.deepEqual(gate.options, ["red", "blue"]);
  await questions.resolve({ gateId: gate.id, resolution: "blue" });
  await restarted.tick();
  // The runner with the session is there, asking for work as it does.
  restarted.board.report("laptop", { capacity: 1, canRun: true });
  assert.equal(await restarted.board.assign({ runner: "desktop", capacity: 1 }), null, "only the runner that has the session");
  const resumed = await restarted.board.assign({ runner: "laptop", capacity: 1 });
  assert.deepEqual([resumed.session, resumed.resume, resumed.answer], [claim.session, true, { question: "Which colour?", answer: "blue" }]);
  assert.equal(restarted.board.heard(resumed), true);
  restarted.board.release(resumed);
});

test("a run that dies with its question out waits for the answer, and a forgotten runner gives its session up", async (t) => {
  const { service, claim, clock, questions } = await setup(t);
  await service.tools.ask(claim, { question: "Which colour?" });
  clock.at += claim.leaseMs;
  await service.tick();
  assert.equal(await service.board.assign({ runner: "laptop", capacity: 1 }), null);
  const [gate] = (await questions.list({ status: "pending" })).gates;
  await questions.resolve({ gateId: gate.id, resolution: "expired: nobody answered" });
  await service.tick();
  const [again] = (await questions.list({ status: "pending" })).gates;
  assert.equal(again.question, gate.question, "nobody answering is not an answer: it is asked again");
  await questions.resolve({ gateId: again.id, resolution: "blue" });
  await service.tick();
  service.board.forget("laptop");
  const fresh = await service.board.assign({ runner: "desktop", capacity: 1 });
  assert.deepEqual([fresh.resume, fresh.answer.answer], [false, "blue"]);
  assert.notEqual(fresh.session, claim.session);
});

test("a handoff goes back with what is missing, and when it passes the card says what was done", async (t) => {
  const { service, claim, said } = await setup(t);
  const input = { askTitle: "The button", askSummary: "There is a button now.", summary: "Added the button.", validation: ["unit tests: 3 passed"], risks: [] };
  const missing = await service.tools.handoff(claim, { head: HEAD, openItems: ["docs"] }, input);
  assert.deepEqual([missing.ok, /open items: docs/.test(missing.say)], [false, true]);
  assert.equal((await service.tools.handoff(claim, { head: HEAD, openItems: [] }, { summary: " " })).ok, false);
  assert.equal((await service.tools.handoff(claim, { head: HEAD, openItems: [] }, input)).ok, true);
  await service.tick();
  assert.equal(said()[0], "Added the button.\n\nChecked:\n- unit tests: 3 passed");
  assert.equal((await service.tools.card(claim)).ok, false, "the claim is over");
});

test("a run reads its own card and links on it, once per address", async (t) => {
  const { service, claim, said } = await setup(t);
  assert.equal(JSON.parse((await service.tools.card(claim)).say).id, "c1");
  assert.equal((await service.tools.link(claim, { url: "file:///etc/passwd" })).ok, false);
  await service.tools.link(claim, { url: "https://example.com/pr/1", title: "PR" });
  await service.tools.link(claim, { url: "https://example.com/pr/1", title: "PR" });
  await service.tick();
  assert.deepEqual(said(), ["https://example.com/pr/1"]);
});

test("two questions at once make one, and nothing is handed off past an unanswered one", async (t) => {
  const { service, claim, questions } = await setup(t);
  const both = await Promise.all([service.tools.ask(claim, { question: "A?" }), service.tools.ask(claim, { question: "B?" })]);
  assert.deepEqual(both.map((reply) => reply.ok), [true, false]);
  assert.equal((await questions.list({})).gates.length, 1);
  const handed = await service.tools.handoff(claim, { head: HEAD, openItems: [] }, { summary: "s" });
  assert.deepEqual([handed.ok, /not answered yet/.test(handed.say)], [false, true]);
});

test("a usage limit on the turn that ends after a question keeps the wait and the runner", async (t) => {
  const { service, claim, clock, questions } = await setup(t);
  await service.tools.ask(claim, { question: "Which?" });
  assert.equal(service.board.park(claim.token, "main", clock.at + 3600_000), true);
  assert.equal(await service.board.assign({ runner: "desktop", capacity: 1 }), null);
  const [gate] = (await questions.list({ status: "pending" })).gates;
  await questions.resolve({ gateId: gate.id, resolution: "that one" });
  await service.tick();
  assert.equal(await service.board.assign({ runner: "laptop", capacity: 1 }), null, "not before the reset");
  clock.at += 3600_000;
  service.board.report("laptop", { capacity: 1, canRun: true });
  assert.equal(await service.board.assign({ runner: "desktop", capacity: 1 }), null);
  assert.equal((await service.board.assign({ runner: "laptop", capacity: 1 })).answer.answer, "that one");
});

test("a question whose claim went while it was made is taken off the phone", async (t) => {
  const { service, claim, clock, questions } = await setup(t);
  const create = questions.create;
  questions.create = async (args) => {
    const made = await create(args);
    clock.at += claim.leaseMs;
    return made;
  };
  assert.equal((await service.tools.ask(claim, { question: "Late?" })).ok, false);
  assert.deepEqual((await questions.list({ status: "pending" })).gates, []);
});

test("telling the service the answer arrived keeps a question asked since", async (t) => {
  const { service, claim, questions } = await setup(t);
  await service.tools.ask(claim, { question: "First?" });
  service.board.awaitOwner(claim);
  const [gate] = (await questions.list({ status: "pending" })).gates;
  await questions.resolve({ gateId: gate.id, resolution: "yes" });
  await service.tick();
  const resumed = await service.board.assign({ runner: "laptop", capacity: 1 });
  await service.tools.ask(resumed, { question: "Second?" });
  assert.equal(service.board.heard(resumed), false);
  assert.equal(service.board.awaitOwner(resumed), true, "the second question is still waited for");
});
