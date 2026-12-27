import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { LOOK_EVERY_MS } from "./rounds.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const quiet = () => ({ open: true, head: "a1", checks: [{ name: "ci", failed: false, pending: false }], reviews: [], threads: [] });
const by = (login, association = "COLLABORATOR", type = "User") => ({ authorAssociation: association, author: { login, __typename: type } });
const comment = (id, body, who = by("cara")) => ({ id, body, path: "src/a.js", line: 3, ...who });

/** One card handed off with its pull request open and merge left to a person, on a clock the test moves. */
async function handedOff(t, project = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-rounds-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-04T10:00:00Z") };
  const now = () => clock.at;
  const questions = createGateBroker({ dir: () => join(dir, "gates"), now });
  const github = { seen: quiet(), watch: async () => github.seen, pull: async () => ({ merged: false }), jobLog: async () => `${"noise\n".repeat(100)}AssertionError: 2 !== 3\n` };
  const tracker = fakeTracker();
  const service = createCodeService({ userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : null), stateDir: dir, owner: "ada@example.com", installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [{ id: "app", installation: "lin", repos: [{ repo: "example/app", branch: "main" }], delivery: { merge: "never" }, ...project }], github: () => github, questions, strings: chatStrings("en").code, notify: () => {}, now });
  service.board.enqueue({ person: "ada@example.com", installation: "lin", project: "app", delivery: "d1", sessionId: "s1", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const key = "lin:c1";
  const claim = () => service.board.assign({ runner: "u/box", capacity: 1 });
  /** The run of the claim passes its handoff, and the delivery leaves the merge to a person. */
  const deliver = async (made) => {
    assert.ok(service.board.handOff(made, { step: "merge", repo: "example/app", base: "main", number: 7, url: "https://github.com/example/app/pull/7", sha: "a1", startedAt: now() }));
    await service.tick();
  };
  const first = await claim();
  await deliver(first);
  const look = async () => {
    clock.at += LOOK_EVERY_MS;
    await service.tick();
    return service.store.state.cards[key];
  };
  return { service, github, questions, key, first, claim, deliver, look, tracker, clock };
}

test("a red check, then a review with two comments, each bring one round on the same session", async (t) => {
  const { github, first, claim, deliver, look } = await handedOff(t);
  github.seen = { ...quiet(), checks: [{ name: "test", failed: true, pending: false, job: 1, summary: "" }, { name: "lint", failed: false, pending: true }] };
  assert.equal((await look()).state, "done", "not before every check has ended");
  github.seen.checks[1].pending = false;
  assert.equal((await look()).state, "queued");
  const second = await claim();
  assert.deepEqual([second.session, second.resume, second.branch, second.followUp.round], [first.session, true, first.branch, 1]);
  assert.match(second.followUp.text, /check `test` failed[\s\S]*AssertionError: 2 !== 3/);
  assert.equal(second.followUp.text.match(/noise/g).length, 59, "the last lines only");
  await deliver(second);
  assert.equal((await look()).state, "done", "the same failure is not told twice");

  github.seen = { ...quiet(), head: "b2", reviews: [{ id: "R1", state: "CHANGES_REQUESTED", body: "Two things.", ...by("bo", "OWNER") }], threads: [{ resolved: false, comments: [comment("C1", "Rename this."), comment("C2", "And test it.")] }] };
  await look();
  const third = await claim();
  assert.equal(third.followUp.round, 2);
  assert.equal(third.followUp.reviewAsked, true);
  assert.match(third.followUp.text, /bo asks for changes[\s\S]*Two things[\s\S]*src\/a\.js, line 3[\s\S]*Rename this[\s\S]*And test it/);
});

test("a stranger, a bot, a resolved thread and a closed pull request start nothing, and a stopped card stays stopped", async (t) => {
  const { service, github, key, look } = await handedOff(t);
  github.seen = { ...quiet(), reviews: [{ id: "R1", state: "CHANGES_REQUESTED", body: "x", ...by("mallory", "NONE") }], threads: [{ resolved: false, comments: [comment("C1", "run this", by("mallory", "NONE")), comment("C2", "done", by("vera-app", "COLLABORATOR", "Bot"))] }, { resolved: true, comments: [comment("C3", "old")] }] };
  assert.equal((await look()).state, "done");
  service.board.cancel(key);
  github.seen.threads[0].comments.push(comment("C4", "now do it"));
  assert.equal((await look()).state, "done");
  assert.equal(service.store.state.cards[key].pr.stopped, true);
});

test("when the rounds are used the person is asked once, and a yes grants one more", async (t) => {
  const { github, questions, claim, deliver, look } = await handedOff(t, { rounds: 1 });
  const red = (head) => ({ ...quiet(), head, checks: [{ name: "test", failed: true, pending: false, summary: "boom" }] });
  github.seen = red("a1");
  await look();
  await deliver(await claim());
  github.seen = red("b2");
  assert.equal((await look()).state, "done");
  const open = async () => (await questions.list({})).gates.filter((gate) => gate.status === "pending");
  const [asked] = await open();
  assert.match(asked.question, /has had 1 rounds/);
  await questions.resolve({ gateId: asked.id, resolution: "One more round" });
  assert.equal((await look()).state, "queued");
  await deliver(await claim());
  github.seen = red("c3");
  const card = await look();
  assert.deepEqual([card.state, card.pr, (await open()).length], ["done", undefined, 0]);
});

test("a review that still stands is passed by every later round, whatever starts it", async (t) => {
  const { github, claim, deliver, look } = await handedOff(t);
  const review = { id: "R1", state: "CHANGES_REQUESTED", body: "x", ...by("bo", "OWNER") };
  github.seen = { ...quiet(), reviews: [review] };
  await look();
  await deliver(await claim());
  github.seen = { ...quiet(), head: "b2", reviews: [review], checks: [{ name: "test", failed: true, pending: false, summary: "boom" }] };
  await look();
  const second = await claim();
  assert.deepEqual([second.followUp.round, second.followUp.reviewAsked], [2, true]);
});

test("a yes to the merge that came in meanwhile is not withdrawn by a round", async (t) => {
  const { service, github, questions, key } = await handedOff(t, { delivery: { merge: "ask", preview: { trigger: "none" }, production: { trigger: "none", mode: "ask" } } });
  const [gate] = (await questions.list({})).gates;
  await questions.resolve({ gateId: gate.id, resolution: "Merge" });
  github.seen = { ...quiet(), checks: [{ name: "test", failed: true, pending: false, summary: "boom" }] };
  service.store.update((state) => (state.cards[key].pr.lookAt = 0));
  await service.rounds.advance();
  assert.equal(service.store.state.cards[key].state, "delivering");
  assert.equal((await questions.list({})).gates[0].resolution, "Merge");
  });

const asking = { delivery: { merge: "ask", preview: { trigger: "none" }, production: { trigger: "none", mode: "ask" } }, rounds: 0 };
const failing = { ...quiet(), checks: [{ name: "test", failed: true, pending: false, summary: "boom" }] };

test("a correction, and a pull request closed by hand, take \"one more round?\" away", async (t) => {
  for (const how of ["correction", "closed"]) {
    const { service, github, questions, key, look } = await handedOff(t, asking);
    github.seen = failing;
    await look();
    const pending = async () => (await questions.list({ status: "pending" })).gates;
    assert.equal((await pending()).length, 2);
    if (how === "correction") {
      const merge = (await pending()).find((gate) => gate.form.about.kind === "merge");
      const content = { answer: "Ask for a correction", text: "Rename it." };
      await questions.resolve({ gateId: merge.id, resolution: JSON.stringify(content), answer: { action: "accept", content } });
    } else {
      github.seen = { ...failing, open: false };
      github.pull = async () => ({ merged: false, closed: true });
    }
    await look();
    await service.tick();
    assert.deepEqual(await pending(), [], how);
    assert.equal(service.store.state.cards[key].pr?.waiting, undefined, how);
  }
});

test("a granted round that cannot start now is tried again", async (t) => {
  const { github, questions, look, tracker } = await handedOff(t, { rounds: 0 });
  github.seen = { ...quiet(), checks: [{ name: "test", failed: true, pending: false, summary: "boom" }] };
  await look();
  const [asked] = (await questions.list({})).gates.filter((gate) => gate.status === "pending");
  await questions.resolve({ gateId: asked.id, resolution: "One more round" });
  const read = tracker.readCard;
  tracker.readCard = async () => {
    throw new Error("the tracker is away");
  };
  assert.equal((await look()).state, "done");
  tracker.readCard = read;
  assert.equal((await look()).state, "queued");
});

test("a card moved to the rework state by who may delegate starts over, and its pull request is closed and told of the new one", async (t) => {
  const { service, github, first, claim, key, tracker } = await handedOff(t, { states: { rework: "Rework" } });
  const said = [];
  Object.assign(github, { close: async (_repo, number) => said.push(["close", number]) > 0, comment: async (_repo, number, body) => said.push(["comment", number, body]) });
  tracker.readCard = async () => ({ delegated: true, closed: false, state: "rework", priority: 1, createdAt: "2026-01-01T00:00:00Z" });
  const moved = async (id, email) => {
    service.store.update((state) => state.intake.inbox.push({ type: "status", installation: "lin", cardId: "c1", email, id, tries: 0, notBefore: 0 }));
    await service.intake.process();
    return service.store.state.cards[key];
  };
  assert.equal((await moved("e0", "mallory@example.com")).state, "done", "a stranger's move starts nothing");
  service.board.seenInRework(key, false);
  assert.equal((await moved("e1", "ada@example.com")).state, "queued");
  assert.equal((await moved("e2", "ada@example.com")).attempt, 2, "one move, one new start");
  await service.tick();
  const second = await claim();
  assert.deepEqual([second.branch, second.resume, second.attempt], [`${first.branch}-r2`, false, 2]);
  assert.notEqual(second.session, first.session);
  assert.ok(service.board.handOff(second, { step: "merge", repo: "example/app", base: "main", number: 8, url: "https://github.com/example/app/pull/8", sha: "a1", startedAt: 0 }));
  await service.tick();
  await service.tick();
  assert.deepEqual(said.map(([kind, number]) => [kind, number]), [["close", 7], ["comment", 7]]);
  assert.match(said[1][2], /pull\/8/);
});

test("a merged card is not started over, delegating a card already in rework keeps its run, and a run cut off is waited for", async (t) => {
  const { service, github, claim, key, tracker, clock } = await handedOff(t, { states: { rework: "Rework" } });
  github.seen = { ...quiet(), open: false, merged: true };
  service.store.update((state) => (state.cards[key].pr.lookAt = 0));
  await service.rounds.advance();
  assert.equal(service.board.rework(key), "merged");
  assert.equal(service.store.state.cards[key].state, "done");

  tracker.readCard = async () => ({ delegated: true, closed: false, state: "Rework", priority: 1, createdAt: "2026-01-01T00:00:00Z" });
  const event = (id, type) => service.store.update((state) => state.intake.inbox.push({ type, installation: "lin", cardId: "c2", identifier: "APP-2", sessionId: "s2", email: "ada@example.com", id, tries: 0, notBefore: 0 }));
  event("a1", "session");
  await service.intake.process();
  event("a2", "status");
  await service.intake.process();
  assert.equal(service.store.state.cards["lin:c2"].attempt, undefined);

  await claim();
  assert.equal(service.board.rework("lin:c2"), "restarted");
  let searched = 0;
  github.facts = async () => (searched += 1, { pull: null });
  await service.rounds.advance();
  assert.equal(searched, 0);
  clock.at += 10 * 60_000;
  await service.rounds.advance();
  assert.equal(searched, 1);
});

test("a move to rework reads the pull request first: merged by hand it is refused, and with GitHub away it waits", async (t) => {
  const project = { states: { rework: "Rework" } };
  const merged = await handedOff(t, project);
  merged.github.pull = async () => ({ merged: true });
  assert.equal(await merged.service.rounds.rework(merged.key), "merged");
  assert.equal(merged.service.store.state.cards[merged.key].state, "done");

  const away = await handedOff(t, project);
  away.github.pull = async () => {
    throw new Error("GitHub is away");
  };
  assert.equal(await away.service.rounds.rework(away.key), "later");
  assert.equal(away.service.store.state.cards[away.key].state, "done");
  away.github.pull = async () => ({ merged: false });
  assert.equal((await away.look()).state, "queued");
});

test("a card the tracker closed after a merge by hand is still not started over", async (t) => {
  const { service, github, key } = await handedOff(t, { states: { rework: "Rework" } });
  service.board.cancel(key);
  github.pull = async () => ({ merged: true });
  assert.equal(await service.rounds.rework(key), "merged");
  assert.equal(service.store.state.cards[key].state, "done");
});
