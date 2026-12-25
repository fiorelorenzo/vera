// Merging on top of what is there (docs/servers/code.md): the real service and GitHub client over a double of one repository, whose base moves
// under the branches that passed their handoff.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { MAX_UPDATES, RECHECK_MS, RECHECK_WAIT_MS } from "./delivery.mjs";
import { fakeRepository } from "./github.fixture.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const strings = chatStrings("en").code;

async function setup(t, { merge = "ask", project: more = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-update-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-04T10:00:00Z") };
  const now = () => clock.at;
  /** What the checks of a commit say, by its files. */
  const world = { checks: () => [{ name: "test", conclusion: "success" }] };
  const github = fakeRepository({ ci: (files) => world.checks(files) });
  const tracker = fakeTracker();
  const questions = createGateBroker({ dir: () => join(dir, "gates"), now });
  const project = { id: "app", checks: [], proofs: {}, ci: true, rounds: 3, repos: [{ repo: "acme/app", branch: "main" }], delivery: { merge, method: "merge", preview: { trigger: "none" }, production: { trigger: "none" } }, ...more };
  const notices = [];
  const service = createCodeService({ stateDir: dir, owner: "ada@example.com", installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [project], github: () => github.github, questions, strings, notify: (text) => notices.push(text), now });

  /** A card delegated and claimed by a run, which writes `files` on its branch, opens the pull request and hands off. */
  const run = async (id, files) => {
    service.board.enqueue({ installation: "lin", project: "app", delivery: `d-${id}`, card: { id, identifier: id.toUpperCase(), priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
    const claim = await service.board.assign({ runner: "box", capacity: 4 });
    github.push(claim.branch, files);
    github.open(claim.branch);
    await handoff(claim);
    return claim;
  };
  const handoff = async (claim) => {
    const head = github.sha(claim.branch);
    const checks = project.checks.map((command) => ({ command, sha: head, exitCode: 0 }));
    const said = await service.handoff(claim, { head, checks, openItems: [] });
    assert.deepEqual(said, { ok: true, missing: [] });
    return head;
  };
  /** Each tick far enough after the last that whatever waits is looked at. */
  const ticks = async (times = 4) => {
    for (let i = 0; i < times; i += 1) {
      clock.at += RECHECK_MS;
      await service.tick();
    }
  };
  const card = (id) => service.store.state.cards[`lin:${id}`];
  const pending = async () => (await questions.list({ status: "pending" })).gates;
  const yes = async () => {
    for (const gate of await pending()) await questions.resolve({ gateId: gate.id, resolution: gate.options[0] });
  };
  /** The run, back for a round, merges the base into its branch by hand, as `solved` says the files are then. */
  const solve = async (claim, solved) => {
    const branch = github.sha(claim.branch);
    const main = github.sha("main");
    github.repo.refs[`heads/${claim.branch}`] = github.commit([branch, main], { ...github.files(main), ...solved });
  };
  const comments = () => tracker.data.applied.flatMap((entry) => (entry.kind === "comment" ? [entry.body] : []));
  return { service, github, world, run, handoff, ticks, card, pending, yes, solve, comments, notices, clock, questions };
}

test("two cards that change the same lines both reach the base, the second checked on top of the first, and asked again for what it solved", async (t) => {
  const { service, github, run, handoff, ticks, card, pending, yes, solve } = await setup(t);
  await run("a-1", { "a.txt": "first" });
  const second = await run("a-2", { "a.txt": "second" });
  await ticks();
  assert.equal((await pending()).length, 2);
  await yes();
  await ticks();

  assert.equal(card("a-1").state, "done");
  assert.equal(card("a-2").state, "queued", "back to its run, not ended");
  assert.match(card("a-2").followUp.text, /conflicts[\s\S]*- a\.txt[\s\S]*merge `origin\/main`/);
  const landed = github.sha("main");

  const again = await service.board.assign({ runner: "box", capacity: 4 });
  assert.equal(again.key, "lin:a-2");
  assert.equal(again.branch, second.branch);
  await solve(again, { "a.txt": "first and second" });
  const solved = await handoff(again);
  assert.ok(github.holds(solved, landed), "what was checked at the handoff sits on top of the first");
  await ticks();
  assert.equal((await pending()).length, 1, "a solved conflict is asked about again");
  await yes();
  await ticks();
  assert.equal(card("a-2").state, "done");
  assert.equal(github.files("main")["a.txt"], "first and second");
  assert.deepEqual(github.repo.merged.map(({ sha }) => sha), [github.repo.pulls[1].head, solved]);
});

test("a base that moved is merged in and checked again before the merge, under the yes already given, one merge at a time", async (t) => {
  const { github, world, run, ticks, card, pending, yes, comments } = await setup(t);
  await run("b-1", { "a.txt": "first" });
  const second = await run("b-2", { "b.txt": "second" });
  const approved = github.sha(second.branch);
  await ticks();
  await yes();
  // The checks of anything that holds both changes are still running.
  world.checks = (files) => [{ name: "test", conclusion: files["a.txt"] === "first" && files["b.txt"] === "second" ? null : "success" }];
  await ticks(6);
  assert.equal(card("b-1").state, "done");
  assert.equal(card("b-2").state, "delivering");
  const updated = github.sha(second.branch);
  assert.deepEqual(github.repo.commits[updated].parents, [approved, github.sha("main")]);
  assert.equal(github.repo.merged.length, 1, "not merged while its checks run");

  world.checks = () => [{ name: "test", conclusion: "success" }];
  await ticks();
  assert.equal(card("b-2").state, "done");
  assert.equal(github.repo.merged[1].sha, updated);
  assert.deepEqual([github.files("main")["a.txt"], github.files("main")["b.txt"]], ["first", "second"]);
  assert.equal((await pending()).length, 0, "a clean merge of the base is not asked about");
  assert.ok(comments().includes(strings.updated("main")));
});

test("while one delivery brings its branch up to date, the next into the repository waits its turn", async (t) => {
  const { github, world, run, ticks, card } = await setup(t, { merge: "auto" });
  await run("c-1", { "a.txt": "one" });
  await run("c-2", { "b.txt": "two" });
  await run("c-3", { "c.txt": "three" });
  github.push("main", { "other.txt": "somebody else's" });
  world.checks = (files) => [{ name: "test", conclusion: files["other.txt"] ? null : "success" }];
  const merges = () => github.repo.asked.filter((call) => call === "POST /merges").length;
  await ticks(6);
  assert.equal(merges(), 1, "only the one with the turn was brought up to date");
  assert.equal(github.repo.merged.length, 0);
  world.checks = () => [{ name: "test", conclusion: "success" }];
  await ticks(12);
  assert.deepEqual(["c-1", "c-2", "c-3"].map((id) => card(id).state), ["done", "done", "done"]);
  assert.equal(github.repo.merged.length, 3);
});

test("checks that fail on top of the base send the card back to its run with their names, and nothing is merged", async (t) => {
  const { service, github, world, run, ticks, card } = await setup(t, { merge: "auto" });
  world.checks = (files) => [{ name: "test", conclusion: files["a.txt"] === "mine" && files["b.txt"] === "moved" ? "failure" : "success" }];
  await run("d-1", { "a.txt": "mine" });
  github.push("main", { "b.txt": "moved" });
  await ticks();
  assert.equal(card("d-1").state, "queued");
  assert.match(card("d-1").followUp.text, /pull the branch[\s\S]*The check `test` failed with `main` merged in/);
  assert.equal(github.repo.merged.length, 0);
  assert.equal((await service.board.assign({ runner: "box", capacity: 4 })).followUp.round, 1);
});

test("a base that moves under every update leaves the pull request to the person after so many, and so do checks that never report", async (t) => {
  const moving = await setup(t, { merge: "auto" });
  await moving.run("e-1", { "a.txt": "mine" });
  moving.github.push("main", { "b.txt": "0" });
  for (let i = 1; i <= MAX_UPDATES + 3; i += 1) {
    await moving.ticks(1);
    moving.github.push("main", { "b.txt": String(i) });
  }
  assert.equal(moving.card("e-1").state, "done");
  assert.equal(moving.github.repo.merged.length, 0);
  assert.equal(moving.github.repo.asked.filter((call) => call === "POST /merges").length, MAX_UPDATES);
  assert.deepEqual(moving.notices, [strings.keepsMoving("https://github.com/acme/app/pull/1", "main")]);

  const silent = await setup(t, { merge: "auto" });
  await silent.run("e-2", { "a.txt": "mine" });
  silent.github.push("main", { "b.txt": "moved" });
  silent.world.checks = () => [];
  await silent.ticks();
  silent.clock.at += RECHECK_WAIT_MS;
  await silent.ticks();
  assert.equal(silent.card("e-2").state, "done");
  assert.equal(silent.github.repo.merged.length, 0);
  assert.deepEqual(silent.notices, [strings.checksSilent("https://github.com/acme/app/pull/1", "test")]);
});

test("an update a person asked GitHub for is merged, and anything else pushed onto the branch ends the delivery", async (t) => {
  const { github, run, ticks, card, yes, comments } = await setup(t);
  const clean = await run("f-1", { "a.txt": "mine" });
  const slipped = await run("f-2", { "c.txt": "mine" });
  await ticks();
  github.push("main", { "b.txt": "moved" });
  const { tip } = await github.github.drift("acme/app", "main", github.sha(clean.branch));
  await github.github.mergeInto("acme/app", clean.branch, tip, "Update branch");
  const extra = github.commit([github.sha(slipped.branch), tip], { ...github.files("main"), "c.txt": "mine", "d.txt": "extra" });
  github.repo.refs[`heads/${slipped.branch}`] = extra;
  await yes();
  await ticks(6);
  assert.deepEqual([card("f-1").state, card("f-2").state], ["done", "done"]);
  assert.deepEqual(github.repo.merged.map(({ number }) => number), [1]);
  assert.ok(comments().includes(strings.failed.merge(strings.moved)));
});

test("with no checks on GitHub the run is asked for the project's on top of the base, and the yes holds for the commit it was given on", async (t) => {
  const { service, github, world, run, handoff, ticks, card, pending, yes } = await setup(t, { project: { ci: false, checks: ["make test"] } });
  world.checks = () => [];
  await run("g-1", { "a.txt": "mine" });
  await ticks();
  github.push("main", { "b.txt": "moved" });
  await yes();
  await ticks();
  assert.equal(card("g-1").state, "queued");
  assert.match(card("g-1").followUp.text, /run the project's checks/);
  const again = await service.board.assign({ runner: "box", capacity: 4 });
  await handoff(again);
  await ticks();
  assert.equal((await pending()).length, 0);
  assert.equal(card("g-1").state, "done");
  assert.equal(github.files("main")["a.txt"], "mine");
});
