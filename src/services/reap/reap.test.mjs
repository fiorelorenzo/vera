// What the reaper does with the worktrees the container harness made (LOR-606): found through the run
// records, removed with git, kept when something exists only there. A fresh $HOME and a real git
// repo; nothing here can reach a live run, Linear or GitHub (no token, no remote).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { supervisorAlive } from "../dispatch/supervisor-alive.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "reap-"));
process.env.HOME = home;
const tenantDir = join(home, "tenant");
mkdirSync(tenantDir, { recursive: true });
writeFileSync(join(tenantDir, "tenant.yaml"), readFileSync(join(HERE, "..", "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
process.env.ASSISTANT_TENANT_DIR = tenantDir;
const { workerRunner, researchScratchRoot } = await import("../dispatch/dispatch.mjs");
const reap = await import("./reap.mjs");

after(() => rmSync(home, { recursive: true, force: true }));

const RUNS = join(home, ".local/state/agent-pickup/runs");
const sh = (cwd, ...a) => execFileSync(a[0], a.slice(1), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const GIT = ["-c", "user.email=t@example.com", "-c", "user.name=t"];

function repo(name) {
  const dir = join(home, "projects", name);
  mkdirSync(dir, { recursive: true });
  sh(dir, "git", "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "git", "add", "a.txt");
  sh(dir, "git", ...GIT, "commit", "-q", "-m", "init");
  // An origin, so "what is unpushed" has an answer (without one the reaper keeps everything).
  const origin = join(home, "origins", `${name}.git`);
  mkdirSync(dirname(origin), { recursive: true });
  sh(home, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(dir, "git", "remote", "add", "origin", origin);
  sh(dir, "git", "push", "-q", "origin", "main");
  sh(dir, "git", "remote", "set-head", "origin", "main");
  return dir;
}
async function run(identifier, repoPath, record = {}) {
  const wt = await workerRunner().createWorktree({ repoPath, name: identifier.toLowerCase() });
  mkdirSync(RUNS, { recursive: true });
  writeFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), JSON.stringify({ identifier, kind: "task", state: "finished", repoPath, worktree: wt.path, branch: wt.branch, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), ...record }));
  return wt;
}
const state = (id) => JSON.parse(readFileSync(join(RUNS, `${id.toLowerCase()}.json`), "utf8")).state;

test("a finished ad-hoc run with nothing that exists only in its worktree is removed, with git's record", async () => {
  const r = repo("clean");
  const wt = await run("task-clean", r);
  assert.equal(await reap.reapTasks(), 1);
  assert.ok(!existsSync(wt.path));
  assert.ok(!sh(r, "git", "worktree", "list").includes("task-clean"));
  assert.equal(state("task-clean"), "done");
});

test("a worktree with an uncommitted change or a commit that exists nowhere else is kept and marked", async () => {
  const r = repo("dirty");
  const dirty = await run("task-dirty", r);
  writeFileSync(join(dirty.path, "new.txt"), "work\n");
  const ahead = await run("task-ahead", r);
  writeFileSync(join(ahead.path, "b.txt"), "b\n");
  sh(ahead.path, "git", "add", "b.txt");
  sh(ahead.path, "git", ...GIT, "commit", "-q", "-m", "b");
  assert.equal(await reap.reapTasks(), 0);
  for (const wt of [dirty, ahead]) {
    assert.ok(existsSync(wt.path), "kept");
    assert.ok(existsSync(join(wt.path, reap.PRESERVE_MARKER)), "and marked so the janitor leaves it alone");
  }
  assert.equal(state("task-dirty"), "finished");
});

test("a run whose directory was already removed by hand has git's record pruned", async () => {
  const r = repo("gone");
  const wt = await run("task-gone", r);
  rmSync(wt.path, { recursive: true });
  assert.equal(await reap.reapTasks(), 1);
  assert.ok(!sh(r, "git", "worktree", "list").includes("task-gone"));
  assert.equal(state("task-gone"), "done");
});

test("a run whose supervisor is still alive is never touched, and a pid that was reused is not a supervisor", async () => {
  const r = repo("busy");
  const wt = await run("task-busy", r);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)", "worker-supervisor"], { stdio: "ignore" });
  try {
    writeFileSync(join(RUNS, "task-busy.json"), JSON.stringify({ identifier: "task-busy", kind: "task", state: "finished", repoPath: r, worktree: wt.path, supervisorPid: child.pid, startedAt: new Date().toISOString() }));
    // The pid exists as soon as `spawn` returns, but its command line is the new program's only once the process has exec'd: wait for that, bounded, rather than assume it.
    for (const until = Date.now() + 10_000; !supervisorAlive({ supervisorPid: child.pid }) && Date.now() < until;) await new Promise((r) => setTimeout(r, 25));
    assert.equal(supervisorAlive({ supervisorPid: child.pid }), true);
    assert.equal(await reap.reapTasks(), 0);
    assert.ok(existsSync(wt.path));
  } finally {
    child.kill();
  }
  assert.equal(supervisorAlive({ supervisorPid: process.pid }), false, "this process is not a supervisor");
  assert.equal(supervisorAlive({ supervisorPid: 999999999 }), false);
  assert.equal(supervisorAlive({}), false);
  assert.equal(supervisorAlive(null), false);
});

test("an issue run whose card is not known to be Done keeps its worktree, preserved, and is not removed", async () => {
  const r = repo("issue");
  const wt = await run("LOR-7001", r, { kind: "issue", state: "running" });
  // No Linear key in this sandbox: the issue cannot be read, which reads as "keep".
  assert.equal(await reap.reapFinished(), 0);
  assert.ok(existsSync(wt.path));
  assert.ok(existsSync(join(wt.path, reap.PRESERVE_MARKER)));
  assert.equal(state("LOR-7001"), "running");
});

test("dry runs and runs that never got a worktree are skipped", async () => {
  mkdirSync(RUNS, { recursive: true });
  writeFileSync(join(RUNS, "lor-7002.json"), JSON.stringify({ identifier: "LOR-7002", kind: "issue", state: "running", worktree: join(home, "nowhere", "lor-7002"), dryRun: true }));
  assert.equal(await reap.reapFinished(), 0);
});

test("reaping a run revokes its memory tokens (LOR-638)", async () => {
  const { loadTenant } = await import("../../tenant/tenant.mjs");
  const { issueRunMemory } = await import("../dispatch/run-memory.mjs");
  const { lookupRunToken } = await import("../memory-gate/run-tokens.mjs");
  const { defaultRunsDir } = await import("../memory-gate/run-tokens.mjs");
  const tenant = loadTenant(tenantDir);
  const scratch = join(researchScratchRoot(), "research-7003");
  mkdirSync(scratch, { recursive: true });
  mkdirSync(RUNS, { recursive: true });
  writeFileSync(join(RUNS, "research-7003.json"), JSON.stringify({ identifier: "research-7003", kind: "research", state: "finished", worktree: scratch, startedAt: new Date().toISOString() }));
  const memory = issueRunMemory({ tenant, record: { kind: "research" }, identifier: "research-7003" });
  const runsDir = defaultRunsDir(tenant.id);
  assert.notEqual(lookupRunToken({ runsDir, token: memory.token }), null, "issued under the tenant's own runs directory");
  assert.equal(await reap.reapResearch(), 1);
  assert.equal(lookupRunToken({ runsDir, token: memory.token }), null, "revoked with the run");
});
