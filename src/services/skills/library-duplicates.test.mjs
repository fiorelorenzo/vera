// A coding agent or a dispatched run that creates a skill the person's agents already have a skill for is refused with the skills it repeats (LOR-929), against a real git
// working copy: what lands, what the refusal names, and what the commit records when the writer says its skill is a different subject.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillError, agentActor, createStore, learnerActor, personActor, runActor, teamActor } from "./store.mjs";

const A = "65f0c1a2b3c4d5e6f7a8b9c0";
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const refusal = async (promise) => {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof SkillError, String(err));
    return [err.message, ...err.problems].join("\n- ");
  }
  assert.fail("the write was not refused");
};

const SLOW_CI = "Use when CI feels slow or you spend a run waiting for a workflow, when Actions minutes run out, when a suite is fast locally and slow on a runner, when a PR needs several CI rounds, or before splitting a workflow job that is also a required status check.";
const slowCi = { name: "speeding-up-slow-ci", description: SLOW_CI, body: "Shard the suite before buying runner CPU." };
const ciRuns = { name: "speeding-up-ci-runs", description: "Use when CI runs are slow and a build takes long to finish on the runner.", body: "Cache the dependencies between runs." };
const dns = { name: "checking-dns-records", description: "Use when a domain stops resolving or a record has to be added, to look up the nameservers and compare what each one answers.", body: "Ask each nameserver for the record with `dig`." };
const unrelated = [
  { name: "making-a-page", description: "Use when a page has to be made for the owner and the layout is not decided yet.", body: "Start from the brief." },
  { name: "rotating-an-api-key", description: "Use when a credential has leaked or expired and every service that holds it has to be given the new one.", body: "Rotate it at the provider first." },
];
const agent = agentActor(A, { machine: "devbox", agent: "omp" });
const run = runActor(A, "task-aaaa1111");

async function withLibrary(fn, { product = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "skills-duplicates-"));
  const store = createStore({ dir, knownVoices: ["chat"], productSkills: () => product });
  await store.init();
  const lib = store.library(A);
  try {
    await fn({ lib, store, dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
async function seed(lib) {
  for (const skill of [slowCi, ...unrelated]) await lib.write(skill, personActor(A), { why: "seed" });
}

test("an agent creating a skill that repeats one the library has is refused with that skill, its description and the two ways forward", async () => {
  await withLibrary(async ({ lib, dir }) => {
    await seed(lib);
    const message = await refusal(lib.write(ciRuns, agent, { why: "CI was slow" }));
    assert.match(message, /^a skill like this already exists\n- speeding-up-slow-ci \(library\): Use when CI feels slow/);
    assert.match(message, /\n- improve speeding-up-slow-ci with edit_skill instead of writing a new skill\n/);
    assert.doesNotMatch(message, /cannot be edited here/);
    assert.match(message, /distinct_from naming speeding-up-slow-ci and say in why how it differs/);
    assert.equal(existsSync(join(dir, "people", A, "skills", "speeding-up-ci-runs")), false);
    assert.equal(await lib.get("speeding-up-ci-runs"), null);
  });
});

test("a skill about another subject is created, and records no distinct-from", async () => {
  await withLibrary(async ({ lib, dir }) => {
    await seed(lib);
    const written = await lib.write(dns, agent, { why: "found it the hard way", distinctFrom: ["speeding-up-slow-ci"] });
    assert.equal(written.action, "create");
    assert.doesNotMatch(git(dir, "log", "-1", "--format=%b"), /Distinct-From/);
  });
});

test("the same write with distinct_from naming every flagged skill passes and the commit records it", async () => {
  await withLibrary(async ({ lib, dir }) => {
    await seed(lib);
    const written = await lib.write(ciRuns, agent, { why: "this one is about caching dependencies, which speeding-up-slow-ci does not cover", distinctFrom: ["speeding-up-slow-ci"] });
    assert.equal(written.action, "create");
    const log = git(dir, "log", "-1", "--format=%b");
    assert.match(log, /Distinct-From: speeding-up-slow-ci/);
    assert.match(log, /Why: this one is about caching dependencies/);
    assert.equal((await lib.get("speeding-up-ci-runs")).origin, "agent");
  });
});

test("distinct_from must name every flagged skill, only a list of names counts, and a name nothing flagged is not recorded", async () => {
  await withLibrary(async ({ lib, dir }) => {
    await seed(lib);
    await lib.write({ name: "speeding-up-ci-pipelines", description: "Use when a CI pipeline is slow and a workflow job waits on the runner for minutes.", body: "Run the jobs in parallel." }, personActor(A), { why: "seed" });
    const message = await refusal(lib.write(ciRuns, agent, { why: "w", distinctFrom: ["speeding-up-slow-ci"] }));
    assert.match(message, /- speeding-up-ci-pipelines \(library\)/);
    assert.match(message, /distinct_from naming (speeding-up-slow-ci, speeding-up-ci-pipelines|speeding-up-ci-pipelines, speeding-up-slow-ci) and say in why/);
    assert.match(await refusal(lib.write(ciRuns, agent, { why: "w", distinctFrom: "speeding-up-slow-ci" })), /distinct_from must be a list of skill names/);
    await lib.write(ciRuns, agent, { why: "different", distinctFrom: ["speeding-up-slow-ci", "speeding-up-ci-pipelines", "making-a-page"] });
    assert.match(git(dir, "log", "-1", "--format=%b"), /Distinct-From: (speeding-up-slow-ci,speeding-up-ci-pipelines|speeding-up-ci-pipelines,speeding-up-slow-ci)\n/);
  });
});

test("a dispatched run is held to the same check, with the same way out", async () => {
  await withLibrary(async ({ lib, dir }) => {
    await seed(lib);
    assert.match(await refusal(lib.write(ciRuns, run, { why: "w" })), /speeding-up-slow-ci \(library\): Use when CI feels slow/);
    assert.equal((await lib.write(dns, run, { why: "w" })).action, "create");
    assert.equal((await lib.write(ciRuns, run, { why: "different", distinctFrom: ["speeding-up-slow-ci"] })).action, "create");
    assert.match(git(dir, "log", "-1", "--format=%b"), new RegExp(`Actor: run:${A}/task-aaaa1111[\\s\\S]*Distinct-From: speeding-up-slow-ci`));
  });
});

test("the person's own write is not checked, and neither is the learner's", async () => {
  await withLibrary(async ({ lib }) => {
    await seed(lib);
    assert.equal((await lib.write(ciRuns, personActor(A), { why: "mine" })).action, "create");
    assert.equal((await lib.write({ ...ciRuns, name: "speeding-up-ci-builds" }, learnerActor(A, "chat"), { why: "learned" })).action, "create");
  });
});

test("replacing a skill of the library is not a creation and is not checked", async () => {
  await withLibrary(async ({ lib }) => {
    await seed(lib);
    await lib.write(ciRuns, personActor(A), { why: "mine, about the same subject on purpose" });
    const replaced = await lib.write({ ...ciRuns, body: "Cache the dependencies and the build output between runs." }, agent, { why: "sharper" });
    assert.equal(replaced.action, "update");
    assert.equal((await lib.write({ ...slowCi, body: `${slowCi.body} Then measure the next run.` }, agent, { why: "sharper" })).action, "update");
  });
});

test("a product skill and a team skill are compared too, and the refusal says whose they are", async () => {
  await withLibrary(
    async ({ lib, store }) => {
      await lib.write(unrelated[0], personActor(A), { why: "seed" });
      const product = await refusal(lib.write(ciRuns, agent, { why: "w" }));
      assert.match(product, /- speeding-up-slow-ci \(product\): Use when CI feels slow/);
      assert.match(product, /\n- speeding-up-slow-ci cannot be edited here \(a product, team or vendored skill\), so "speeding-up-ci-runs" is not needed unless it is a different subject\n/);
      assert.doesNotMatch(product, /with edit_skill/);
      await store.teamWrite({ name: "reading-build-logs", description: "Use when a build fails and its log has to be read to find the first real error.", body: "Read from the first error." }, teamActor("admin"), { why: "seed" });
      const message = await refusal(lib.write({ name: "reading-failed-build-logs", description: "Use when a build fails and the log has to be read to find the first error.", body: "Start at the top." }, agent, { why: "w" }));
      assert.match(message, /- reading-build-logs \(team\): Use when a build fails/);
      assert.match(message, /reading-build-logs cannot be edited here/);
    },
    { product: [{ name: "speeding-up-slow-ci", description: SLOW_CI }] },
  );
});

test("the advice is per match: edit_skill for a library skill the agent may edit, and not for a vendored one, which edit refuses", async () => {
  await withLibrary(async ({ lib, dir }) => {
    await lib.write(unrelated[0], personActor(A), { why: "seed" });
    // A source's skill is written by the source alone: lay one down as it lands, with its origin.
    const folder = join(dir, "people", A, "skills", "speeding-up-slow-ci");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), `---\nname: speeding-up-slow-ci\ndescription: ${SLOW_CI}\nmetadata:\n  voices: []\n  agents: true\n  origin: vendored:acme\n---\n\nShard the suite.\n`);
    await lib.write({ name: "speeding-up-ci-pipelines", description: "Use when a CI pipeline is slow and a workflow job waits on the runner for minutes.", body: "Run the jobs in parallel." }, personActor(A), { why: "seed" });
    const message = await refusal(lib.write(ciRuns, agent, { why: "w" }));
    assert.match(message, /- speeding-up-slow-ci \(vendored\): Use when CI feels slow/);
    assert.match(message, /\n- speeding-up-slow-ci cannot be edited here /);
    assert.match(message, /\n- improve speeding-up-ci-pipelines with edit_skill instead of writing a new skill\n/);
    assert.doesNotMatch(message, /improve speeding-up-slow-ci with edit_skill/);
  });
});

test("a refusal names at most three skills, the closest first", async () => {
  await withLibrary(async ({ lib }) => {
    const write = (name, description) => lib.write({ name, description, body: "Do it." }, personActor(A), { why: "seed" });
    await write("fixing-flaky-tests", "Use when a flaky test fails on CI and has to be retried, quarantined, isolated or fixed before the merge.");
    await write("quarantining-flaky-tests", "Use when a flaky test fails on CI and has to be quarantined, isolated or fixed before the merge.");
    await write("retrying-flaky-tests", "Use when a flaky test fails on CI and has to be retried or fixed before the merge.");
    await write("isolating-flaky-tests", "Use when a flaky test fails on CI and has to be isolated before the merge.");
    const message = await refusal(lib.write({ name: "fixing-flaky-test-runs", description: "Use when a flaky test fails on CI and has to be retried, quarantined, isolated or fixed before the merge.", body: "Do it." }, agent, { why: "w" }));
    const named = message.split("\n").filter((l) => /^- [a-z-]+ \(library\):/.test(l));
    assert.equal(named.length, 3);
    assert.match(named[0], /^- fixing-flaky-tests /);
  });
});
