import { test } from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { GitHubError } from "./github.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";
import { TrackerError } from "./tracker.mjs";

const HEAD = "a".repeat(40);
const MERGED = "c".repeat(40);
const URL_OF_PULL = "https://github.com/acme/app/pull/7";
const URL_OF_REVERT = "https://github.com/acme/app/pull/8";
const REVERT_HEAD = "e".repeat(40);
const HEALTH = "https://app.example.com/health";

/** The project's address on the public internet: each request takes the next of `answers` (a status, or where it redirects), then the last again. */
function fakeAddress(answers) {
  const address = { asked: [], answers };
  const request = (url, _options, receive) => {
    const req = new EventEmitter();
    req.end = () => {
      address.asked.push(url.href);
      const answer = address.answers.length > 1 ? address.answers.shift() : address.answers[0];
      const res = Object.assign(new EventEmitter(), { statusCode: typeof answer === "number" ? answer : 302, headers: typeof answer === "number" ? { "content-type": "text/plain" } : { location: answer }, resume() {}, destroy() {} });
      receive(res);
      if (typeof answer === "number") res.emit("end");
    };
    return req;
  };
  address.fetching = { transport: { "https:": request, "http:": request }, resolver: async () => [{ address: "93.184.215.14", family: 4 }] };
  return address;
}

/** GitHub as the service sees it: one pull request ready to merge, and what was done to the repository. */
function fakeGitHub() {
  const done = [];
  let merged = false;
  const fake = {
    /** What a person did on GitHub: the number of the pull request and `merged` or `closed`. */
    byHand: {},
    changesWorkflows: false,
    pushed: HEAD,
    done,
    fail: [],
    act(...call) {
      const error = fake.fail.shift();
      if (error) throw error;
      done.push(call);
    },
    facts: async () => ({ head: fake.pushed, pull: { number: 7, url: URL_OF_PULL, head: fake.pushed, draft: false, changesRequested: false, unresolvedThreads: 0, checks: [{ name: "ci", state: "success" }], required: [], changesWorkflows: fake.changesWorkflows } }),
    workflowRuns: [],
    pull: async (_repo, number) => ({ merged: (number === 7 && merged) || fake.byHand[number] === "merged", closed: Boolean(fake.byHand[number]), mergeSha: MERGED, head: fake.pushed, base: "main" }),
    watch: async () => ({ open: true, head: HEAD, checks: [], reviews: [], threads: [] }),
    // The base has not moved (`delivery-update.test.mjs` covers one that has).
    drift: async () => ({ behind: 0 }),
    merge: async (_repo, number, sha, method) => (fake.act("merge", number, sha, method), (merged = true), MERGED),
    runs: async () => fake.workflowRuns,
    revert: async (_repo, number) => (fake.act("revert", number), { number: 8, url: URL_OF_REVERT, sha: REVERT_HEAD }),
    setBranch: async (_repo, branch, sha) => fake.act("branch", branch, sha),
    tag: async (_repo, name, sha) => fake.act("tag", name, sha),
    dispatched: async () => done.some(([kind]) => kind === "dispatch"),
    dispatch: async (_repo, workflow, ref) => fake.act("dispatch", workflow, ref),
  };
  return fake;
}

async function setup(t, delivery = {}, address = fakeAddress([200]), who = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-04T10:00:00Z") };
  const now = () => clock.at;
  const github = fakeGitHub();
  const tracker = fakeTracker();
  const questions = createGateBroker({ dir: () => join(dir, "gates"), now });
  const project = {
    id: "app", checks: [], proofs: {}, ci: true, repos: [{ repo: "acme/app", branch: "main" }],
    delivery: { merge: "auto", method: "squash", preview: { trigger: "branch:preview", mode: "auto" }, production: { trigger: "workflow:deploy.yml", mode: "ask" }, ...delivery },
  };
  const notices = [];
  const open = (locale = "en") => createCodeService({ notify: ({ from, text }, _person, userId) => notices.push(userId && userId !== "u-owner" ? `${userId}: ${from}: ${text}` : `${from}: ${text}`), fetching: address.fetching, userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : who.userId ?? null), owner: "ada@example.com", stateDir: dir, installations: [{ id: "lin", delegators: who.person ? [{ email: who.person }] : [] }], trackers: new Map([["lin", tracker]]), projects: [project], github: () => github, questions, strings: chatStrings(locale).code, now });
  const service = open();
  service.board.enqueue({ installation: "lin", project: "app", delivery: "d1", person: who.person ?? "ada@example.com", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
  const claim = await service.board.assign({ runner: "r", capacity: 1 });
  const comments = () => tracker.data.applied.map((entry) => entry.body);
  const card = (s = service) => Object.values(s.store.state.cards)[0];
  const answer = async (resolution) => {
    const [gate] = (await questions.list({ status: "pending" })).gates;
    await questions.resolve({ gateId: gate.id, resolution });
    return gate;
  };
  const ticks = async (s = service, times = 4) => {
    for (let i = 0; i < times; i += 1) await s.tick();
  };
  return { service, open, claim, github, tracker, questions, comments, card, answer, ticks, clock, address, notices };
}

const done = { head: HEAD, openItems: [] };

test("a passing handoff is merged and its preview runs with no human step, and production waits for a yes", async (t) => {
  const { service, open, claim, github, questions, comments, card, answer, ticks } = await setup(t);
  assert.equal(claim.branch, "vera/app-1");
  assert.equal((await service.handoff(claim, done)).ok, true);
  assert.equal(service.board.heartbeat(claim), false, "the run's claim is over");
  await ticks();
  assert.deepEqual(github.done, [["merge", 7, HEAD, "squash"], ["branch", "preview", MERGED]]);
  // A restart while it waits asks nothing twice.
  const restarted = open();
  await ticks(restarted);
  assert.equal((await questions.list({})).gates.length, 1);
  assert.equal((await answer("Release")).question, "APP-1\nRelease APP-1 to production, with everything else in main, which deploy.yml deploys?");
  await ticks(restarted);
  assert.deepEqual(github.done.at(-1), ["dispatch", "deploy.yml", "main"]);
  assert.equal(card(restarted).state, "done");
  assert.deepEqual(comments(), [`Merged ${URL_OF_PULL}.`, "Moved the branch preview to the merged commit.", "Started the workflow deploy.yml."]);
});

test("a handoff that misses something goes back with it and the claim stays", async (t) => {
  const { service, claim, github } = await setup(t);
  const result = await service.handoff(claim, { head: HEAD, openItems: ["docs"] });
  assert.deepEqual([result.ok, result.missing.length], [false, 1]);
  await service.tick();
  assert.deepEqual(github.done, []);
  assert.deepEqual(service.board.heartbeat(claim), {});
});

test("anything but yes is no: the merge is left alone, and so is everything after it", async (t) => {
  const { service, claim, github, comments, card, answer, ticks } = await setup(t, { merge: "ask" });
  await service.handoff(claim, done);
  await ticks();
  assert.deepEqual(github.done, []);
  await answer("Do not merge");
  await ticks();
  assert.deepEqual([github.done, card().state, comments()], [[], "done", ["Not merged, as you chose."]]);
});

test("a merge question nobody answered for three days is still open, and still merges", async (t) => {
  const { service, claim, github, questions, answer, ticks, clock } = await setup(t, { merge: "ask" });
  await service.handoff(claim, done);
  await ticks();
  clock.at += 72 * 3600_000;
  await questions.prune();
  await ticks();
  assert.equal((await questions.list({ status: "pending" })).gates.length, 1);
  await answer("Merge");
  await ticks();
  assert.equal(github.done[0][0], "merge");
});

test("a merge question that had already expired is asked again once, and is not a no", async (t) => {
  const { service, claim, github, questions, card, answer, ticks } = await setup(t, { merge: "ask" });
  await service.handoff(claim, done);
  await ticks();
  await answer("expired: nobody answered");
  await ticks();
  await ticks();
  const { gates } = await questions.list({});
  assert.deepEqual([gates.length, gates.filter((gate) => gate.status === "pending").length, github.done, card().state], [2, 1, [], "delivering"]);
  await answer("Merge");
  await ticks();
  assert.equal(github.done[0][0], "merge");
});

test("a merge made by hand takes the question away and the delivery goes on, and a closed pull request ends it", async (t) => {
  for (const [what, pushed, state, done_, said] of [
    ["merged", HEAD, "delivering", [["branch", "preview", MERGED]], /^Merged /],
    ["merged", "d".repeat(40), "done", [], /no longer what passed the handoff/],
    ["closed", HEAD, "done", [], /closed without being merged/],
  ]) {
    const { service, claim, github, questions, comments, card, ticks, clock } = await setup(t, { merge: "ask" });
    await service.handoff(claim, done);
    await ticks();
    const [merge] = (await questions.list({})).gates;
    github.byHand[7] = what;
    github.pushed = pushed;
    clock.at += 60_000;
    await ticks();
    const { gates } = await questions.list({});
    assert.equal(gates.find((gate) => gate.id === merge.id).status, "resolved", what);
    assert.deepEqual([github.done, card().state], [done_, state], what);
    assert.match(comments()[0], said);
  }
});

test("a correction is read from the words its question was made with, whatever language is spoken since", async (t) => {
  const { service, open, claim, github, questions, card, ticks } = await setup(t, { merge: "ask" });
  await service.handoff(claim, done);
  await ticks();
  const [gate] = (await questions.list({})).gates;
  const content = { answer: "Ask for a correction", text: "Rename it." };
  await questions.resolve({ gateId: gate.id, resolution: JSON.stringify(content), answer: { action: "accept", content } });
  const italian = open("it");
  await ticks(italian);
  assert.deepEqual([github.done, card(italian).state], [[], "queued"]);
  assert.match(card(italian).followUp.text, /Rename it\./);
});

test("a yes given to another change that reads the same merges nothing", async (t) => {
  const { service, claim, github, questions, ticks, clock } = await setup(t, { merge: "ask" });
  const about = { v: 1, kind: "merge", title: "APP-1", facts: [], links: [{ type: "change", url: "https://github.com/other/app/pull/7" }], answers: [] };
  const { gateId } = await questions.create({ question: "APP-1\nMerge it for APP-1?", options: ["Merge", "Do not merge"], form: { code: true, about }, userId: "u-owner" });
  await questions.resolve({ gateId, resolution: "Merge" });
  await service.handoff(claim, done);
  await ticks();
  assert.deepEqual([github.done, (await questions.list({ status: "pending" })).gates.length], [[], 1]);
});

test("a project that never merges leaves the pull request, and a tag names the merged commit", async (t) => {
  const never = await setup(t, { merge: "never" });
  await never.service.handoff(never.claim, done);
  await never.ticks();
  assert.deepEqual([never.github.done, never.card().state], [[], "done"]);
  const tagged = await setup(t, { preview: { trigger: "pr", mode: "auto" }, production: { trigger: "tag:v{date}-{sha}", mode: "auto" } });
  await tagged.service.handoff(tagged.claim, done);
  await tagged.ticks();
  assert.deepEqual(tagged.github.done.at(-1), ["tag", "v2026-03-04-ccccccc", MERGED]);
});

test("an outage is retried later, a refusal ends the delivery with its reason", async (t) => {
  const { service, claim, github, comments, card, ticks, clock } = await setup(t);
  await service.handoff(claim, done);
  github.fail.push(new GitHubError(502, "bad gateway"));
  await ticks();
  assert.deepEqual(github.done, []);
  clock.at += 60_000;
  github.fail.push(new GitHubError(405, "Pull Request is not mergeable"));
  await ticks();
  assert.deepEqual([github.done, card().state, comments()], [[], "done", ["The merge failed: Pull Request is not mergeable"]]);
});

test("commits pushed after the proof are not merged on the yes given before them, and merged by someone are never released", async (t) => {
  const pushed = "d".repeat(40);
  const { service, claim, github, comments, card, answer, questions, ticks, clock } = await setup(t, { merge: "ask" });
  await service.handoff(claim, done);
  await ticks();
  github.pushed = pushed;
  await answer("Merge");
  await ticks();
  clock.at += 60_000;
  await ticks();
  assert.deepEqual([github.done, card().state], [[], "delivering"]);
  assert.match((await questions.list({ status: "pending" })).gates[0].question, /Since then: the branch changed/);

  const merged = await setup(t, { merge: "ask" });
  await merged.service.handoff(merged.claim, done);
  await merged.ticks();
  merged.github.pushed = pushed;
  merged.github.byHand[7] = "merged";
  merged.clock.at += 60_000;
  await merged.ticks();
  assert.deepEqual([merged.github.done, merged.card().state], [[], "done"]);
  assert.match(merged.comments()[0], /no longer what passed the handoff/);
  assert.ok(comments().some((body) => body.includes("did not pass the handoff")));
});

test("a change to workflows is asked about even when merges are automatic", async (t) => {
  const { service, claim, github, answer, ticks } = await setup(t);
  github.changesWorkflows = true;
  await service.handoff(claim, done);
  await ticks();
  assert.deepEqual(github.done, []);
  assert.match((await answer("Merge")).question, /changes workflows or actions.*merge it for APP-1/);
  await ticks();
  assert.equal(github.done[0][0], "merge");
});

test("a card cancelled while its merge waits is not merged, and its question goes", async (t) => {
  const { service, claim, github, tracker, questions, card, ticks, clock } = await setup(t, { merge: "ask" });
  await service.handoff(claim, done);
  await ticks();
  tracker.cards.c1 = { canceled: true };
  clock.at += 60_000;
  await ticks();
  assert.deepEqual([github.done, card().state, (await questions.list({ status: "pending" })).gates], [[], "done", []]);
});

test("a delegation that arrives during a delivery queues the card when it ends", async (t) => {
  const { service, claim, card, answer, ticks } = await setup(t, { merge: "ask", production: { trigger: "none", mode: "ask" } });
  await service.handoff(claim, done);
  assert.equal(service.board.enqueue({ person: "ada@example.com", installation: "lin", delivery: "d2", sessionId: "s2", card: { id: "c1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } }).queued, false);
  await ticks();
  await answer("Do not merge");
  await ticks();
  assert.deepEqual([card().state, card().run, card().sessionId, card().delivery], ["queued", "d2", "s2", undefined]);
});

test("an expired token and a base branch that moved are tried again", async (t) => {
  const { service, claim, github, ticks, clock } = await setup(t);
  await service.handoff(claim, done);
  github.fail.push(new GitHubError(401, "Bad credentials"), new GitHubError(405, "Base branch was modified. Review and try the merge again."));
  for (let i = 0; i < 3; i += 1) {
    await ticks();
    clock.at += 60_000;
  }
  assert.equal(github.done[0][0], "merge");
});

test("a card that can never be read ends its delivery and takes its question away", async (t) => {
  const { service, claim, github, tracker, questions, card, ticks, clock } = await setup(t, { merge: "ask" });
  await service.handoff(claim, done);
  await ticks();
  tracker.readCard = async () => {
    throw new TrackerError("permanent", "Entity not found");
  };
  clock.at += 60_000;
  await ticks();
  assert.deepEqual([github.done, card().state, (await questions.list({ status: "pending" })).gates], [[], "done", []]);
});

const released = (verify) => ({ preview: { trigger: "none", mode: "auto" }, production: { trigger: "tag:v{sha}", mode: "auto", verify: { check: HEALTH, status: 200, version: false, withinMin: 10, onFail: "revert-pr", ...verify } } });
const ran = (conclusion) => [{ path: ".github/workflows/release.yml", status: conclusion ? "completed" : "in_progress", conclusion, sha: MERGED }];
const past = async ({ clock, ticks }, ms) => {
  clock.at += ms;
  await ticks();
};

test("a release whose address keeps answering 500 ends with its revert open and one question, and only a yes merges it", async (t) => {
  const run = await setup(t, released(), fakeAddress([500]));
  run.github.workflowRuns = ran("success");
  await run.service.handoff(run.claim, done);
  await run.ticks();
  assert.equal((await run.questions.list({})).gates.length, 0, "it is still tried inside its time");
  await past(run, 10 * 60_000);
  await past(run, 0);
  const { gates } = await run.questions.list({});
  assert.deepEqual(gates.map((gate) => gate.question), ["APP-1\nThe release of APP-1 failed its check and the revert is open: merge the revert?"]);
  assert.deepEqual(run.github.done.filter(([kind]) => kind !== "tag"), [["merge", 7, HEAD, "squash"], ["revert", 7]], "nothing of the revert is merged unasked");
  await run.answer("Merge");
  await run.ticks();
  assert.deepEqual(run.github.done.at(-1), ["merge", 8, REVERT_HEAD, "squash"]);
  assert.equal(run.card().state, "done");
  assert.equal(run.card().checked, `${HEALTH} answered 500`);
});

test("a revert merged by hand takes its question away and ends the delivery", async (t) => {
  const run = await setup(t, released(), fakeAddress([500]));
  run.github.workflowRuns = ran("failure");
  await run.service.handoff(run.claim, done);
  await run.ticks();
  run.github.byHand[8] = "merged";
  run.clock.at += 60_000;
  await run.ticks();
  assert.deepEqual([run.card().state, (await run.questions.list({ status: "pending" })).gates], ["done", []]);
  assert.match(run.comments().at(-1), /revert .* was merged/);
});

test("a release that recovers inside its time is delivered, with no revert", async (t) => {
  const run = await setup(t, released(), fakeAddress([503, 200]));
  run.github.workflowRuns = ran("success");
  await run.service.handoff(run.claim, done);
  await run.ticks();
  await past(run, 30_000);
  assert.equal(run.card().state, "done");
  assert.equal(run.comments().at(-1), `Checked production: ${HEALTH} answered 200.`);
  assert.equal((await run.questions.list({})).gates.length, 0);
});

test("a workflow that fails is told as such, and with `notify` nothing else is done", async (t) => {
  const run = await setup(t, released({ onFail: "notify" }));
  run.github.workflowRuns = ran("failure");
  await run.service.handoff(run.claim, done);
  await run.ticks();
  const told = "The check of production failed: the workflow .github/workflows/release.yml ended with failure.";
  assert.deepEqual([run.comments().at(-1), run.notices.length], [told, 1]);
  assert.match(run.notices[0], /^Release check failed: /);
  assert.deepEqual([run.card().state, run.address.asked, run.github.done.filter(([kind]) => kind === "revert")], ["done", [], []]);
});

test("a workflow cancelled by a newer push is followed to the newer run, not taken for a failed release", async (t) => {
  const run = await setup(t, released({ version: false }));
  const newer = { path: ".github/workflows/release.yml", status: "in_progress", conclusion: null, sha: "f".repeat(40) };
  run.github.runs = async (_repo, { sha }) => (sha ? ran("cancelled") : [newer, ...ran("cancelled")]);
  await run.service.handoff(run.claim, done);
  await run.ticks();
  assert.deepEqual([run.card().state, run.address.asked], ["delivering", []]);
  Object.assign(newer, { status: "completed", conclusion: "success" });
  await past(run, 30_000);
  assert.deepEqual([run.card().state, run.address.asked, run.github.done.filter(([kind]) => kind === "revert")], ["done", [HEALTH], []]);
});

test("a delegator who may not publish is told of a failed release, and the yes on its revert is the owner's", async (t) => {
  const who = { person: "dev@example.com", userId: "u1" };
  const told = await setup(t, released({ onFail: "notify" }), fakeAddress([200]), who);
  told.github.workflowRuns = ran("failure");
  await told.service.handoff(told.claim, done);
  await told.ticks();
  assert.match(told.notices[0], /^u1: Release check failed: /);
  const asked = await setup(t, released(), fakeAddress([200]), who);
  asked.github.workflowRuns = ran("failure");
  await asked.service.handoff(asked.claim, done);
  await asked.ticks();
  await asked.ticks();
  const [gate] = (await asked.questions.list({})).gates;
  assert.equal(gate.userId, "u-owner");
  assert.match(gate.question, /revert/);
});

test("a service restarted while the release is running goes on checking it", async (t) => {
  const run = await setup(t, released());
  run.github.workflowRuns = ran(null);
  await run.service.handoff(run.claim, done);
  await run.ticks();
  assert.deepEqual([run.card().state, run.address.asked], ["delivering", []]);
  const restarted = run.open();
  run.github.workflowRuns = ran("success");
  await past({ clock: run.clock, ticks: () => run.ticks(restarted) }, 30_000);
  assert.deepEqual([run.card(restarted).state, run.address.asked], ["done", [HEALTH]]);
  assert.equal(run.github.done.filter(([kind]) => kind === "tag").length, 1);
});

test("an address that redirects off the public internet is not followed", async (t) => {
  const run = await setup(t, released({ onFail: "notify", withinMin: 1 }), fakeAddress(["http://169.254.169.254/latest"]));
  run.github.workflowRuns = ran("success");
  await run.service.handoff(run.claim, done);
  await run.ticks();
  await past(run, 60_000);
  assert.deepEqual(run.address.asked, [HEALTH, HEALTH]);
  assert.equal(run.comments().at(-1), `The check of production failed: ${HEALTH} gave no answer: it is not a public address.`);
  assert.match(run.notices[0], /^Release check failed: /);
});
