// LOR-630: what a dispatched worker is given of the product's skill trees. A shared skill
// edited once must be what the next run reads, so the staging derives everything from the trees and
// copies nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OMP_QUIET_FLAGS, ompLaunch } from "./harnesses.mjs";
import { createWorkerRunner } from "./worker-runner.mjs";
import { runSupervisor } from "./worker-supervisor.mjs";
import { librarySkillsOf, ompSkillsOverlay, prepareWorkerSkills, removeStaged, workerSkillDirs, workerSkills } from "./worker-skills.mjs";

function skillMd(name, audience, trigger) {
  return `---\nname: ${name}\ndescription: Use when ${trigger}\nmetadata:\n  audience: ${audience}\n---\n\nbody of ${name}\n`;
}

/** A fake assistant checkout with one skill in each tree. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "worker-skills-"));
  for (const [tree, name] of [["shared", "keeping-notes"], ["head", "asking-in-chat"], ["worker", "opening-changes"]]) {
    mkdirSync(join(root, "skills", tree, name), { recursive: true });
    writeFileSync(join(root, "skills", tree, name, "SKILL.md"), skillMd(name, tree, `the ${name} situation comes up.`));
  }
  return { root, cleanup: () => removeStaged(root) };
}

test("a worker reads the shared and worker trees and never the head's", () => {
  const f = fixture();
  try {
    assert.deepEqual(workerSkillDirs(f.root), [join(f.root, "skills/shared"), join(f.root, "skills/worker")]);
    assert.deepEqual(workerSkills(f.root).map((s) => s.name), ["keeping-notes", "opening-changes"]);
  } finally { f.cleanup(); }
});

test("omp gets a settings overlay naming both trees, passed with --config", () => {
  const f = fixture();
  try {
    const stage = join(f.root, "stage");
    const out = prepareWorkerSkills({ stageDir: stage, slug: "lor-1", repoRoot: f.root });
    assert.deepEqual(out.names, ["keeping-notes", "opening-changes"]);
    const text = readFileSync(out.skills.ompConfig, "utf8");
    assert.equal(text, ompSkillsOverlay([join(f.root, "skills/shared"), join(f.root, "skills/worker")]));
    assert.match(text, /customDirectories:\n {4}- ".*skills\/shared"\n {4}- ".*skills\/worker"/);
    assert.deepEqual(out.staged, [out.skills.ompConfig]);
    const gate = ["--approval-mode", "always-ask", "--trusted-extension", "/stage/gate.mjs"];
    assert.deepEqual(ompLaunch({ ompGate: "/stage/gate.mjs", skills: out.skills }).args, ["--mode", "rpc-ui", ...OMP_QUIET_FLAGS, ...gate, "--config", out.skills.ompConfig]);
    assert.deepEqual(ompLaunch({ ompGate: "/stage/gate.mjs" }).args, ["--mode", "rpc-ui", ...OMP_QUIET_FLAGS, ...gate], "no skills, no overlay");
  } finally { f.cleanup(); }
});

test("a checkout with no product skills gives a worker nothing and stages nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "worker-skills-empty-"));
  try {
    const out = prepareWorkerSkills({ stageDir: join(root, "stage"), slug: "x", repoRoot: root });
    assert.deepEqual([out.skills, out.staged, out.readDirs], [{}, [], []]);
    assert.equal(existsSync(join(root, "stage")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("startWorker stages the run's skills and tells the supervisor what to clean up; the tenant can turn it off", async () => {
  const f = fixture();
  try {
    const configs = [];
    const spawnFn = (_cmd, args) => { configs.push(JSON.parse(readFileSync(args[1], "utf8"))); return { pid: 1, unref() {} }; };
    const common = { identifier: "LOR-4", worktreePath: "/w", branch: "b", prompt: "brief", eventsFile: "/e", mcpServers: [{ name: "assistant", url: "http://127.0.0.1:1/mcp" }] };
    const make = (deps) => createWorkerRunner({}, { home: f.root, tmpDir: join(f.root, "tmp"), spawnFn, agentContainer: { image: "i", network: "n", tenantId: "t" }, ...deps });

    await make({ workerSkills: { repoRoot: f.root } }).startWorker(common);
    assert.ok(configs[0].settings.skills.ompConfig.startsWith(join(f.root, "tmp")));
    // The permission gate is staged beside the overlay, and the run's own omp directory holds its MCP servers: all of it is removed with the run.
    assert.deepEqual(configs[0].cleanup, [configs[0].settings.skills.ompConfig, configs[0].settings.ompGate, configs[0].settings.ompContainerDir]);
    assert.match(configs[0].settings.ompGate, /dispatch-lor-4\.omp-gate\.mjs$/);
    assert.equal(configs[0].prompt, "brief");

    await make({ workerSkills: false }).startWorker(common);
    // No skills, but omp still gets the overlay of the gate's settings (LOR-1115), and it is removed with the run.
    const overlay = configs[1].settings.skills.ompConfig;
    assert.match(readFileSync(overlay, "utf8"), /mcp:\n {2}enableProjectConfig: false\n {2}startupTimeoutMs: 0\nextensionHandlers:\n {2}toolCallTimeoutMs: 1920000\nask:\n {2}timeout: 0\n {2}notify: "off"\neval:\n {2}py: false\n {2}js: false\nbrowser:\n {2}enabled: false\ncomputer:\n {2}enabled: false\n/);
    assert.deepEqual(configs[1].cleanup, [overlay, configs[1].settings.ompGate, configs[1].settings.ompContainerDir]);
    assert.match(readFileSync(configs[0].settings.skills.ompConfig, "utf8"), /customDirectories[\s\S]*enableProjectConfig: false/, "added to the skills overlay when there is one");
    assert.equal(configs[1].prompt, "brief");
  } finally { f.cleanup(); }
});

test("the supervisor removes the staged paths when the run ends", async () => {
  const f = fixture();
  try {
    const staged = prepareWorkerSkills({ stageDir: join(f.root, "stage"), slug: "lor-5", repoRoot: f.root });
    class FakeClient {
      on() {}
      async start() { return {}; }
      async setEventFilter() { return {}; }
      async setSubagentSubscription() { return {}; }
      async openSession() { return { cancelled: false, resumed: false, sessionId: "s1" }; }
      async getState() { return { model: null }; }
      async getSessionStats() { return { tokens: {}, cost: 0 }; }
      async prompt() { return { status: "completed" }; }
      async close() {}
    }
    assert.equal(existsSync(staged.skills.ompConfig), true);
    await runSupervisor(
      { identifier: "LOR-5", cwd: f.root, prompt: "p", eventsFile: join(f.root, "events.jsonl"), cleanup: staged.staged, settings: { skills: staged.skills, sessionDir: join(f.root, "session"), ompGate: "/stage/gate.mjs" } },
      { Client: FakeClient, launch: ompLaunch({ ompGate: "/stage/gate.mjs", skills: staged.skills }, f.root), gateBroker: null },
    );
    assert.equal(existsSync(staged.skills.ompConfig), false, "the overlay is removed with the run");
  } finally { f.cleanup(); }
});

test("the skill trees omp reads in place are listed for the permission policy and the sandbox", () => {
  const f = fixture();
  try {
    assert.deepEqual(prepareWorkerSkills({ stageDir: join(f.root, "stage"), slug: "lor-5", repoRoot: f.root }).readDirs, [join(f.root, "skills/shared"), join(f.root, "skills/worker")]);
  } finally { f.cleanup(); }
});

test("the directory of a run's person's skills is private to its owner: created 0700 and left 0500", () => {
  const f = fixture();
  try {
    const library = { skills: [{ name: "making-a-page", files: [{ path: "SKILL.md", content: skillMd("making-a-page", "x", "a page is made.") }, { path: "scripts/a.sh", content: "echo\n" }] }], rules: {} };
    const out = prepareWorkerSkills({ stageDir: join(f.root, "stage"), slug: "lor-5", repoRoot: f.root, library });
    const root = out.skills.personDir;
    assert.equal(lstatSync(root).mode & 0o077, 0, "nobody but the owner reaches it");
    assert.equal(readFileSync(join(root, "making-a-page/scripts/a.sh"), "utf8"), "echo\n");
  } finally { f.cleanup(); }
});

test("a file that differs from SKILL.md or an earlier file only by case is not staged, so a case-insensitive filesystem cannot overwrite SKILL.md", () => {
  const md = skillMd("making-a-page", "x", "a page is made.");
  const library = { skills: [{ name: "making-a-page", files: [{ path: "Skill.md", content: "not the skill\n" }, { path: "SKILL.md", content: md }, { path: "README.md", content: "one\n" }, { path: "readme.md", content: "two\n" }, { path: "scripts/a.sh", content: "echo\n" }] }] };
  const [skill] = librarySkillsOf(library);
  assert.deepEqual(skill.files.map((f) => f.path), ["SKILL.md", "README.md", "scripts/a.sh"]);
  assert.equal(skill.files.find((f) => f.path === "SKILL.md").data.toString("utf8"), md);
  assert.equal(skill.files.find((f) => f.path === "README.md").data.toString("utf8"), "one\n");
});
