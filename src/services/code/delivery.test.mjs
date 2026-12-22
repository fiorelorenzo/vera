import { test } from "node:test";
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

/** GitHub as the service sees it: one pull request ready to merge, and what was done to the repository. */
function fakeGitHub() {
  const done = [];
  let merged = false;
  const fake = {
    changesWorkflows: false,
    pushed: HEAD,
    done,
    fail: [],
    act(...call) {
      const error = fake.fail.shift();
      if (error) throw error;
      done.push(call);
    },
    facts: async () => ({ head: HEAD, pull: { number: 7, url: URL_OF_PULL, head: HEAD, draft: false, changesRequested: false, unresolvedThreads: 0, checks: [{ name: "ci", state: "success" }], required: [], changesWorkflows: fake.changesWorkflows } }),
    pull: async () => ({ merged, mergeSha: MERGED, head: fake.pushed, base: "main" }),
    merge: async (_repo, number, sha, method) => (fake.act("merge", number, sha, method), (merged = true), MERGED),
    setBranch: async (_repo, branch, sha) => fake.act("branch", branch, sha),
    tag: async (_repo, name, sha) => fake.act("tag", name, sha),
    dispatched: async () => done.some(([kind]) => kind === "dispatch"),
    dispatch: async (_repo, workflow, ref) => fake.act("dispatch", workflow, ref),
  };
  return fake;
}

async function setup(t, delivery = {}) {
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
  const open = () => createCodeService({ stateDir: dir, installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [project], github: () => github, questions, strings: chatStrings("en").code, now });
  const service = open();
  service.board.enqueue({ installation: "lin", project: "app", delivery: "d1", card: { id: "c1", identifier: "APP-1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } });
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
  return { service, open, claim, github, tracker, questions, comments, card, answer, ticks, clock };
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
  assert.equal((await answer("Yes")).question, `Release ${URL_OF_PULL} to production for APP-1? deploy.yml deploys the head of main, with everything else that is in it.`);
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
  await answer("expired: nobody answered");
  await ticks();
  assert.deepEqual([github.done, card().state, comments()], [[], "done", ["Not merged, as you chose."]]);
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

test("commits pushed after the proof are never released, merged by someone or not", async (t) => {
  const { service, claim, github, comments, card, answer, ticks } = await setup(t, { merge: "ask" });
  await service.handoff(claim, done);
  await ticks();
  github.pushed = "d".repeat(40);
  await answer("Yes");
  await ticks();
  assert.deepEqual([github.done, card().state], [[], "done"]);
  assert.match(comments()[0], /no longer what passed the handoff/);
});

test("a change to workflows is asked about even when merges are automatic", async (t) => {
  const { service, claim, github, answer, ticks } = await setup(t);
  github.changesWorkflows = true;
  await service.handoff(claim, done);
  await ticks();
  assert.deepEqual(github.done, []);
  assert.match((await answer("Yes")).question, /changes workflows or actions.*not merged on its own/);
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
  assert.equal(service.board.enqueue({ installation: "lin", delivery: "d2", sessionId: "s2", card: { id: "c1", priority: 1, createdAt: "2026-01-01T00:00:00Z" } }).queued, false);
  await ticks();
  await answer("No");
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
