// Merging on top of what is there (docs/develop/servers/code.md): the real service and GitHub client over a double of one repository, whose base moves
// under the branches that passed their handoff.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { CHECKS_GRACE_MS, IDLE_MS, MAX_UPDATES, RECHECK_MS, STUCK_MS, TURN_MS } from "./delivery.mjs";
import { fakeRepository } from "./github.fixture.mjs";
import { find } from "./status.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const strings = chatStrings("en").code;
const url = (number) => `https://github.com/acme/app/pull/${number}`;
const passing = [{ name: "test", conclusion: "success" }];
const review = { id: "r1", state: "CHANGES_REQUESTED", body: "not like this", authorAssociation: "OWNER", author: { login: "ada", __typename: "User" } };

async function setup(t, { merge = "ask", method = "merge", project: more = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-update-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-04T10:00:00Z") };
  const now = () => clock.at;
  /** What the checks of a commit say, by its files. */
  const world = { checks: () => passing };
  const github = fakeRepository({ ci: (files) => world.checks(files) });
  const tracker = fakeTracker();
  const questions = createGateBroker({ dir: () => join(dir, "gates"), now });
  const project = { id: "app", checks: [], proofs: {}, ci: true, rounds: 3, repos: [{ repo: "acme/app", branch: "main" }], delivery: { merge, method, preview: { trigger: "none" }, production: { trigger: "none" } }, ...more };
  const notices = [];
  const service = createCodeService({ userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : null), stateDir: dir, owner: "ada@example.com", installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [project], github: () => github.github, questions, strings, notify: (text) => notices.push(text), now });

  /** A card delegated and claimed by a run, which writes `files` on its branch, opens the pull request and hands off. */
  const run = async (id, files) => {
    service.board.enqueue({ person: "ada@example.com", installation: "lin", project: "app", delivery: `d-${id}`, card: { id, identifier: id.toUpperCase(), priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
    const claim = await assign();
    github.push(claim.branch, files);
    github.open(claim.branch);
    await handoff(claim);
    return claim;
  };
  const assign = () => service.board.assign({ runner: "box", capacity: 4 });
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
  const solve = (claim, solved) => {
    github.repo.refs[`heads/${claim.branch}`] = github.commit([github.sha(claim.branch), github.sha("main")], { ...github.files("main"), ...solved });
  };
  const comments = () => tracker.data.applied.flatMap((entry) => (entry.kind === "comment" ? [entry.body] : []));
  const merged = () => github.repo.merged.map(({ number }) => number);
  return { service, github, world, run, assign, handoff, ticks, card, pending, yes, solve, comments, notices, clock, questions, merged };
}

/** Its checks still running on whatever holds `file` with the content `moved`. */
const running = (files) => [{ name: "test", conclusion: files["b.txt"] === "moved" ? null : "success" }];

test("two cards that change the same lines both reach the base, the second checked on top of the first, and asked again for what it solved", async (t) => {
  const { github, run, assign, handoff, ticks, card, pending, yes, solve } = await setup(t);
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

  const again = await assign();
  assert.equal(again.key, "lin:a-2");
  assert.equal(again.branch, second.branch);
  solve(again, { "a.txt": "first and second" });
  const solved = await handoff(again);
  assert.ok(github.holds(solved, landed), "what was checked at the handoff sits on top of the first");
  await ticks();
  const [asked, ...others] = await pending();
  assert.equal(others.length, 0, "a solved conflict is asked about again");
  assert.deepEqual(asked.form.about.facts[0], { type: "again", code: "conflict", base: "main", yes: true });
  assert.match(asked.question, /\nYou had already said yes\. Since then: a conflict with main was solved\.\nMerge it for /);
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

  world.checks = () => passing;
  await ticks();
  assert.equal(card("b-2").state, "done");
  assert.equal(github.repo.merged[1].sha, updated);
  assert.deepEqual([github.files("main")["a.txt"], github.files("main")["b.txt"]], ["first", "second"]);
  assert.equal((await pending()).length, 0, "a clean merge of the base is not asked about");
  assert.ok(comments().includes(strings.updated("main")));
});

test("while one delivery brings its branch up to date, the next into the repository waits its turn", async (t) => {
  const { github, world, run, ticks, card, merged } = await setup(t, { merge: "auto" });
  await run("c-1", { "a.txt": "one" });
  await run("c-2", { "b.txt": "two" });
  await run("c-3", { "c.txt": "three" });
  github.push("main", { "other.txt": "somebody else's" });
  world.checks = (files) => [{ name: "test", conclusion: files["other.txt"] ? null : "success" }];
  const updates = () => github.repo.asked.filter((call) => call === "POST /merges").length;
  await ticks(6);
  assert.equal(updates(), 1, "only the one with the turn was brought up to date");
  assert.equal(merged().length, 0);
  world.checks = () => passing;
  await ticks(12);
  assert.deepEqual(["c-1", "c-2", "c-3"].map((id) => card(id).state), ["done", "done", "done"]);
  assert.equal(merged().length, 3);
});

test("checks that fail on top of the base send the card back to its run with their names, and nothing is merged", async (t) => {
  const { world, github, run, assign, ticks, card, merged } = await setup(t, { merge: "auto" });
  world.checks = (files) => [{ name: "test", conclusion: files["a.txt"] === "mine" && files["b.txt"] === "moved" ? "failure" : "success" }];
  await run("d-1", { "a.txt": "mine" });
  github.push("main", { "b.txt": "moved" });
  await ticks();
  assert.equal(card("d-1").state, "queued");
  assert.match(card("d-1").followUp.text, /pull the branch[\s\S]*The check `test` failed with `main` merged in/);
  assert.equal(merged().length, 0);
  assert.equal((await assign()).followUp.round, 1);
});

test("a conflict or a failed check with the rounds used up leaves the pull request open, asks for one more round and tells the person", async (t) => {
  for (const [theirs, said] of [[{ "a.txt": "theirs" }, strings.notMergedConflict], [{ "b.txt": "moved" }, strings.notMergedChecks]]) {
    const { github, world, run, ticks, card, pending, comments, notices, merged } = await setup(t, { merge: "auto", project: { rounds: 0 } });
    world.checks = (files) => [{ name: "test", conclusion: files["b.txt"] === "moved" ? "failure" : "success" }];
    await run("e-1", { "a.txt": "mine" });
    github.push("main", theirs);
    await ticks();
    assert.equal(card("e-1").state, "done");
    assert.equal(merged().length, 0);
    assert.match((await pending())[0].question, /Another round\?/);
    assert.deepEqual(notices.map(({ from }) => from), ["Delivery stopped"]);
    assert.ok(comments().includes(said(url(1), "main")));
  }
});

test("a pull request the card no longer knows of is left open, not looped on", async (t) => {
  const { service, github, run, ticks, card, merged } = await setup(t, { merge: "auto" });
  await run("e-2", { "a.txt": "mine" });
  service.store.update((state) => delete state.cards["lin:e-2"].pr);
  github.push("main", { "a.txt": "theirs" });
  await ticks();
  assert.deepEqual([card("e-2").state, merged()], ["done", []]);
});

test("a base that moves under every update leaves the pull request to the person after so many", async (t) => {
  const { github, run, ticks, card, comments, notices, merged } = await setup(t, { merge: "auto" });
  await run("f-1", { "a.txt": "mine" });
  github.push("main", { "b.txt": "0" });
  for (let i = 1; i <= MAX_UPDATES + 3; i += 1) {
    await ticks(1);
    github.push("main", { "b.txt": String(i) });
  }
  assert.equal(card("f-1").state, "done");
  assert.equal(merged().length, 0);
  assert.equal(github.repo.asked.filter((call) => call === "POST /merges").length, MAX_UPDATES);
  assert.deepEqual(notices.map(({ from }) => from), ["Delivery stopped"]);
  assert.ok(comments().includes(strings.keepsMoving(url(1), "main")));
});

test("a yes given while one more round is asked about merges, and the question for the round goes", async (t) => {
  const { github, run, ticks, card, pending, questions, merged, service, clock } = await setup(t, { project: { rounds: 0 } });
  await run("g-1", { "a.txt": "mine" });
  await ticks(1);
  // A reviewer's thread while the merge question is open: the rounds are used up, so one more is asked about.
  github.repo.pulls[1].threads = ["t1"];
  clock.at += 5 * 60_000;
  await service.tick();
  const open = await pending();
  assert.equal(open.length, 2);
  const merge = open.find((gate) => !/Another round/.test(gate.question));
  await questions.resolve({ gateId: merge.id, resolution: merge.options[0] });
  await ticks();
  assert.deepEqual([card("g-1").state, merged(), (await pending()).length], ["done", [1], 0]);
});

test("Stop while a delivery waits merges nothing and queues nothing again, and the card says so", async (t) => {
  const { github, world, run, ticks, card, service, comments, merged, assign } = await setup(t, { merge: "auto" });
  await run("h-1", { "a.txt": "mine" });
  github.push("main", { "b.txt": "moved" });
  world.checks = running;
  await ticks();
  const canStop = () => find({ board: service.store.state, email: "ada@example.com", owner: "ada@example.com", card: "H-1", now: 0 }).told.canStop;
  assert.equal(canStop(), true);
  assert.equal(service.board.stop("lin:h-1"), "cancelled");
  // The checks would now fail, which without the Stop is a round.
  world.checks = () => [{ name: "test", conclusion: "failure" }];
  await ticks(8);
  assert.deepEqual([card("h-1").state, merged(), await assign()], ["done", [], null]);
  assert.ok(comments().includes(strings.stoppedMerge(url(1))));
});

for (const [what, stands] of [["a review that asks for changes", { reviews: [review] }], ["a new comment thread", { threads: ["t1"] }]]) {
  test(`${what} that comes while a delivery waits ends it: nothing is merged`, async (t) => {
    const { github, world, run, ticks, yes, comments, notices, merged } = await setup(t);
    await run("i-1", { "a.txt": "mine" });
    await ticks(1);
    github.push("main", { "b.txt": "moved" });
    world.checks = running;
    await yes();
    await ticks();
    Object.assign(github.repo.pulls[1], stands);
    world.checks = () => passing;
    await ticks();
    assert.equal(merged().length, 0);
    assert.ok(comments().includes(strings.objected(url(1))));
    assert.deepEqual(notices.map(({ from }) => from), ["Delivery stopped"]);
    assert.ok(comments().includes(strings.objected(url(1))));
  });
}

test("a thread of a bot, or of somebody who may not review, ends no approval", async (t) => {
  const { github, world, run, ticks, yes, merged } = await setup(t);
  await run("i-3", { "a.txt": "mine" });
  await ticks(1);
  github.push("main", { "b.txt": "moved" });
  world.checks = running;
  await yes();
  await ticks();
  github.repo.pulls[1].threads = [
    { id: "bot", by: { authorAssociation: "NONE", author: { login: "reviewer-app", __typename: "Bot" } } },
    { id: "stranger", by: { authorAssociation: "NONE", author: { login: "passerby", __typename: "User" } } },
  ];
  world.checks = () => passing;
  await ticks();
  assert.deepEqual(merged(), [1]);
});

test("a newer review that asks for changes is not covered by the yes, although an older one stood", async (t) => {
  const { github, run, assign, handoff, ticks, card, yes, pending, comments, merged, service } = await setup(t);
  const claim = await run("i-4", { "a.txt": "mine" });
  // A round for the first review: the run answers it, and the handoff passes with it standing.
  github.repo.pulls[1].reviews = [review];
  await ticks(1);
  const again = await assign();
  github.push(claim.branch, { "a.txt": "mine, again" });
  await handoff(again);
  await ticks(1);
  assert.match((await pending())[0].question, /still asks for changes/);
  github.repo.pulls[1].reviews = [{ ...review, id: "r2" }];
  await yes();
  service.store.update((state) => (state.cards["lin:i-4"].pr.seen ??= []).push("review:r2"));
  await ticks();
  assert.deepEqual(merged(), []);
  assert.equal(card("i-4").state, "done");
  assert.ok(comments().includes(strings.objected(url(1))));
});

test("a commit the service did not make is not covered by the yes: its checks first, then asked again, once", async (t) => {
  const { github, world, run, ticks, card, yes, pending, comments, merged } = await setup(t);
  const clean = await run("j-1", { "a.txt": "mine" });
  const slipped = await run("j-2", { "c.txt": "mine" });
  await ticks(1);
  // Somebody presses "Update branch" on one, and somebody pushes a commit onto the other.
  github.push("main", { "b.txt": "moved" });
  await github.github.mergeInto("acme/app", clean.branch, github.sha("main"), "Update branch");
  github.push(slipped.branch, { "d.txt": "extra" });
  world.checks = (files) => [{ name: "test", conclusion: files["d.txt"] ? null : "success" }];
  await yes();
  await ticks();
  assert.equal(merged().length, 0);
  assert.equal(card("j-2").state, "delivering");
  let open = await pending();
  assert.equal(open.length, 1, "asked only once its checks have passed");
  assert.match(open[0].question, /Since then: the branch changed/);
  assert.deepEqual(open[0].form.about.facts[0], { type: "again", code: "changed", yes: true });
  assert.ok(comments().includes(strings.changed(url(1))));

  world.checks = () => passing;
  await ticks();
  open = await pending();
  assert.equal(open.length, 2);
  assert.equal(merged().length, 0);
  await yes();
  await ticks(8);
  assert.deepEqual([card("j-1").state, card("j-2").state, merged().sort()], ["done", "done", [1, 2]]);
  assert.equal(github.files("main")["d.txt"], "extra");
});

test("with automatic merges a commit pushed after the handoff is merged only once it passes what a handoff passes", async (t) => {
  const { github, world, run, ticks, card, pending, merged } = await setup(t, { merge: "auto" });
  const claim = await run("k-1", { "a.txt": "mine" });
  const pushed = github.push(claim.branch, { "d.txt": "extra" });
  world.checks = (files) => [{ name: "test", conclusion: files["d.txt"] ? null : "success" }];
  await ticks();
  assert.equal(merged().length, 0);
  world.checks = () => passing;
  await ticks();
  assert.deepEqual([card("k-1").state, github.repo.merged[0].sha, (await pending()).length], ["done", pushed, 0]);
});

test("GitHub showing the commit from before its own update for a moment does not end the delivery", async (t) => {
  const { github, run, ticks, card, merged } = await setup(t, { merge: "auto" });
  const claim = await run("l-1", { "a.txt": "mine" });
  const approved = github.sha(claim.branch);
  github.push("main", { "b.txt": "moved" });
  github.repo.pulls[1].shows = approved;
  await ticks(3);
  assert.notEqual(github.sha(claim.branch), approved);
  assert.equal(card("l-1").state, "delivering");
  delete github.repo.pulls[1].shows;
  await ticks();
  assert.deepEqual([card("l-1").state, merged()], ["done", [1]]);
});

test("a project that rebases gets no merge commit: the run rebases, and what it hands off is asked about", async (t) => {
  const { github, run, assign, handoff, ticks, card, yes, pending, merged } = await setup(t, { method: "rebase" });
  await run("m-1", { "a.txt": "mine" });
  await ticks(1);
  github.push("main", { "b.txt": "moved" });
  await yes();
  await ticks();
  assert.equal(card("m-1").state, "queued");
  assert.match(card("m-1").followUp.text, /git rebase origin\/main[\s\S]*git push --force-with-lease origin vera\/m-1/);
  assert.equal(github.repo.asked.includes("POST /merges"), false);
  const again = await assign();
  github.repo.refs[`heads/${again.branch}`] = github.commit([github.sha("main")], { ...github.files("main"), "a.txt": "mine" });
  await handoff(again);
  await ticks(1);
  assert.match((await pending())[0].question, /Since then: the branch changed/);
  await yes();
  await ticks();
  assert.deepEqual([card("m-1").state, merged()], ["done", [1]]);
});

test("a base that changed workflows the token may not write is said so, with the permission it needs", async (t) => {
  const { github, run, ticks, card, comments, notices } = await setup(t, { merge: "auto" });
  await run("n-1", { "a.txt": "mine" });
  github.push("main", { ".github/workflows/ci.yml": "on: push" });
  github.repo.refuses = { status: 403, message: "Resource not accessible by personal access token" };
  await ticks();
  assert.equal(card("n-1").state, "done");
  assert.deepEqual(notices.map(({ from }) => from), ["Delivery stopped"]);
  assert.ok(comments().includes(strings.needsWorkflows(url(1), "main")));
});

test("a turn whose checks say nothing new is given to the next card, and the one that had it waits behind", async (t) => {
  const { github, world, run, ticks, card, clock, comments, notices, merged } = await setup(t, { merge: "auto" });
  await run("o-1", { "a.txt": "stuck" });
  await run("o-2", { "b.txt": "fine" });
  github.push("main", { "other.txt": "moved" });
  world.checks = (files) => [{ name: "test", conclusion: files["a.txt"] === "stuck" && files["other.txt"] ? "queued" : "success" }];
  await ticks();
  assert.equal(merged().length, 0);
  clock.at += IDLE_MS;
  await ticks(8);
  assert.deepEqual(merged(), [2]);
  assert.equal(card("o-1").state, "delivering", "behind, not ended");
  assert.deepEqual(notices.map(({ from }) => from), ["Not merged yet"]);
  assert.ok(comments().includes(strings.requeued(url(1), "test")));
});

test("a job still running keeps its turn past the half hour, and is merged when it ends", async (t) => {
  const { github, world, run, ticks, clock, comments, notices, merged } = await setup(t, { merge: "auto" });
  await run("o-5", { "a.txt": "long" });
  github.push("main", { "other.txt": "moved" });
  world.checks = (files) => [{ name: "test", conclusion: files["other.txt"] ? null : "success" }];
  await ticks();
  clock.at += IDLE_MS;
  await ticks();
  assert.deepEqual([merged(), notices], [[], []]);
  world.checks = () => passing;
  await ticks();
  assert.deepEqual(merged(), [1]);
});

test("nothing waits more than a day to be merged: not an error that never clears, nor checks that never end", async (t) => {
  for (const stuck of ["refused", "changed"]) {
    const { github, world, run, ticks, card, clock, comments, notices, merged } = await setup(t, { merge: "auto" });
    const claim = await run("o-6", { "a.txt": "mine" });
    if (stuck === "refused") {
      github.push("main", { "b.txt": "moved" });
      github.github.mergeInto = async () => {
        throw Object.assign(new Error("GitHub answered 401: Bad credentials"), { status: 401 });
      };
    } else {
      github.push(claim.branch, { "d.txt": "extra" });
      world.checks = () => [{ name: "test", conclusion: null }];
    }
    await ticks(12);
    assert.equal(card("o-6").state, "delivering", stuck);
    clock.at += STUCK_MS;
    await ticks();
    assert.deepEqual([card("o-6").state, merged().length], ["done", 0], stuck);
    assert.equal(notices.at(-1).from, "Delivery stopped");
    assert.ok(comments().includes(strings.stuck(url(1))));
  }
});

test("waiting for the person's answer is none of the day", async (t) => {
  const { run, ticks, card, clock, yes, merged } = await setup(t);
  await run("o-7", { "a.txt": "mine" });
  await ticks(1);
  clock.at += 3 * STUCK_MS;
  await ticks();
  assert.equal(card("o-7").state, "delivering");
  await yes();
  await ticks();
  assert.deepEqual(merged(), [1]);
});

test("Stop after the merge was made, and not yet written down, is said to be too late", async (t) => {
  const { github, run, ticks, card, service, comments } = await setup(t, { merge: "auto" });
  await run("o-8", { "a.txt": "mine" });
  // Merged on GitHub by this delivery's earlier life, which was cut short before it could say so.
  await github.github.merge("acme/app", 1, github.repo.refs["heads/vera/o-8"], "merge");
  service.board.stop("lin:o-8");
  await ticks();
  assert.equal(card("o-8").merged, true);
  assert.ok(comments().includes(strings.stoppedMerged(url(1))));
  assert.equal(comments().includes(strings.stoppedMerge(url(1))), false);
});

test("a branch that keeps changing does not get a run for each change for ever", async (t) => {
  const { github, run, assign, handoff, ticks, card, comments, notices, merged } = await setup(t, { merge: "auto", project: { checks: ["make test"] } });
  const claim = await run("o-9", { "a.txt": "mine" });
  for (let i = 0; i < MAX_UPDATES; i += 1) {
    github.push(claim.branch, { "d.txt": `pushed ${i}` });
    await ticks(2);
    assert.equal(card("o-9").state, "queued", `change ${i}`);
    await handoff(await assign());
  }
  github.push(claim.branch, { "d.txt": "once more" });
  await ticks();
  assert.deepEqual([card("o-9").state, merged()], ["done", []]);
  assert.equal(notices.at(-1).from, "Delivery stopped");
  assert.ok(comments().includes(strings.keepsChanging(url(1))));
});

test("a turn is not held for more than so long in all, however much its checks move", async (t) => {
  const { github, world, run, ticks, card, clock, merged } = await setup(t, { merge: "auto" });
  await run("o-3", { "a.txt": "slow" });
  await run("o-4", { "b.txt": "fine" });
  github.push("main", { "other.txt": "moved" });
  // Another step still running every ten minutes: something moves, and nothing ends.
  world.checks = (files) => [...passing, ...(files["a.txt"] === "slow" && files["other.txt"] ? [{ name: `step-${Math.floor(clock.at / 600_000)}`, conclusion: null }] : [])];
  for (let waited = 0; waited < TURN_MS - 600_000; waited += 600_000) {
    clock.at += 600_000;
    await ticks(1);
  }
  assert.equal(merged().length, 0, "still moving, and within its time");
  clock.at += 600_000;
  await ticks(8);
  assert.deepEqual([merged(), card("o-3").state], [[2], "delivering"]);
});

test("a turn is given up after failures in a row, and a check that never shows up is waited for only so long", async (t) => {
  const failing = await setup(t, { merge: "auto" });
  await failing.run("p-1", { "a.txt": "one" });
  await failing.run("p-2", { "b.txt": "two" });
  failing.github.push("main", { "other.txt": "moved" });
  const real = failing.github.github.mergeInto;
  failing.github.github.mergeInto = async (repo, branch, ...rest) => {
    if (branch.includes("p-1")) throw Object.assign(new Error("GitHub answered 401: Bad credentials"), { status: 401 });
    return real(repo, branch, ...rest);
  };
  await failing.ticks(20);
  assert.deepEqual(failing.merged(), [2]);
  assert.equal(failing.card("p-1").state, "delivering");

  const gone = await setup(t, { merge: "auto" });
  gone.world.checks = (files) => [...passing, ...(files["b.txt"] === "moved" ? [] : [{ name: "opened-only", conclusion: "success" }])];
  await gone.run("p-3", { "a.txt": "mine" });
  gone.github.push("main", { "b.txt": "moved" });
  await gone.ticks();
  assert.equal(gone.merged().length, 0, "it is given time to show up");
  gone.clock.at += CHECKS_GRACE_MS;
  await gone.ticks();
  assert.deepEqual(gone.merged(), [1]);
});

test("where the handoff had checks, an updated branch with none reported is never merged", async (t) => {
  const { github, world, run, ticks, clock, card, merged } = await setup(t, { merge: "auto", project: { ci: false } });
  await run("q-1", { "a.txt": "mine" });
  github.push("main", { "b.txt": "moved" });
  world.checks = () => [];
  await ticks();
  clock.at += CHECKS_GRACE_MS + IDLE_MS;
  await ticks();
  assert.deepEqual([merged(), card("q-1").state], [[], "delivering"]);
});

test("a merge refused because the base had just moved is brought up to date and made", async (t) => {
  const { github, run, ticks, card, merged } = await setup(t, { merge: "auto" });
  await run("r-1", { "a.txt": "mine" });
  github.repo.lands = { "b.txt": "landed just then" };
  await ticks(6);
  assert.deepEqual([card("r-1").state, merged(), github.files("main")["b.txt"]], ["done", [1], "landed just then"]);
});

test("with no checks on GitHub the run is asked for the project's on top of the base, in no round of the card's, and the yes holds for that commit", async (t) => {
  const { github, world, run, assign, handoff, ticks, card, pending, yes } = await setup(t, { project: { ci: false, checks: ["make test"], rounds: 0 } });
  world.checks = () => [];
  await run("s-1", { "a.txt": "mine" });
  await ticks(1);
  github.push("main", { "b.txt": "moved" });
  await yes();
  await ticks();
  assert.equal(card("s-1").state, "queued", "although the card has no round left");
  assert.match(card("s-1").followUp.text, /run the project's checks/);
  await handoff(await assign());
  await ticks();
  assert.equal((await pending()).length, 0);
  assert.deepEqual([card("s-1").state, github.files("main")["a.txt"]], ["done", "mine"]);
});

test("the yes is not carried to a handoff a review asks changes of, nor past another round", async (t) => {
  const { github, world, run, assign, handoff, ticks, pending, yes, service, merged } = await setup(t, { project: { ci: false, checks: ["make test"] } });
  world.checks = () => [];
  await run("u-1", { "a.txt": "mine" });
  await ticks(1);
  github.push("main", { "b.txt": "moved" });
  await yes();
  await ticks();
  const again = await assign();
  github.repo.pulls[1].reviews = [review];
  // The round was told of the review, so the handoff passes with it standing.
  service.store.update((state) => {
    state.cards["lin:u-1"].followUp.reviewAsked = true;
    state.cards["lin:u-1"].pr.seen.push("review:r1");
  });
  await handoff(again);
  await ticks(1);
  assert.equal(merged().length, 0);
  assert.match((await pending())[0].question, /the branch changed|still asks for changes/);
});
