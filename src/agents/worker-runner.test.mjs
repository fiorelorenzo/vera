import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DispatchSettingsSchema } from "../tenant/tenant.mjs";
import { DEFAULTS, createWorkerRunner, scanRepos, setupCommandFor } from "./worker-runner.mjs";
import { createLinear } from "./linear-api.mjs";
import { pinFile, readPin } from "./worktree-pin.mjs";
import { removeStaged } from "./worker-skills.mjs";
import { OMP_DEFAULT_SETTINGS, OMP_RECALL_TIMEOUT_MS } from "./omp-config.mjs";
import { ompLaunch } from "./harnesses.mjs";
import { APPROVAL_PIN_ENV } from "./omp-gate-extension.mjs";
import { parse as parseYaml } from "yaml";

const sh = (cwd, ...args) => execFileSync(args[0], args.slice(1), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const GIT = ["-c", "user.email=t@example.com", "-c", "user.name=t"];

/** A repo with a bare origin and one commit on main, inside a fresh sandbox. */
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "runner-"));
  const origin = join(root, "origin.git");
  const repo = join(root, "projects", "demo");
  mkdirSync(join(root, "projects"), { recursive: true });
  sh(root, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "git", "clone", "-q", origin, repo);
  writeFileSync(join(repo, "a.txt"), "one\n");
  sh(repo, "git", ...GIT, "checkout", "-q", "-B", "main");
  sh(repo, "git", "add", "a.txt");
  sh(repo, "git", ...GIT, "commit", "-q", "-m", "init");
  sh(repo, "git", "push", "-q", "origin", "main");
  sh(repo, "git", "remote", "set-head", "origin", "main");
  // Every run starts in a container of the worker image: a runner that is given none is made with `agentContainer: undefined`.
  const runner = (given = {}, deps = {}) => createWorkerRunner({ worktreeRoot: join(root, "wt"), repoRoots: [join(root, "projects")], ...given }, { home: root, tmpDir: join(root, "tmp"), agentContainer: { image: "assistant-worker:test", network: "assistant-agents", tenantId: "t" }, ...deps });
  return { root, repo, runner, cleanup: () => removeStaged(root) };
}

test("the runner defaults are the tenant schema's defaults", () => {
  // `agent` is what an assignment's omp is configured with (`omp-config.mjs`), read from the tenant afresh at each run; `approval` is each person's to set and the dispatch service's to read (`dispatch.mjs`): the runner is handed neither with its own settings.
  const { linearTokenFile, linearTeamId, agent, approval, ...fromSchema } = DispatchSettingsSchema.parse({});
  assert.deepEqual(fromSchema, DEFAULTS);
  assert.equal(approval.mode, "yolo", "what a person starts from");
});

test("the runner has the methods dispatch calls", () => {
  const r = createWorkerRunner();
  for (const m of ["reserve", "createWorktree", "removeWorktree", "startWorker", "listRepos", "fetchIssue", "setIssueStatus", "addIssueComment"]) assert.equal(typeof r[m], "function", m);
});

test("createWorktree cuts a branch from origin's default branch under the tenant's root; removeWorktree undoes it", async () => {
  const s = sandbox();
  try {
    const runner = s.runner({ branchPrefix: "agent" });
    // A commit that exists only on origin: the worktree must start from it, not from the stale local HEAD.
    const other = join(s.root, "other");
    sh(s.root, "git", "clone", "-q", join(s.root, "origin.git"), other);
    writeFileSync(join(other, "b.txt"), "two\n");
    sh(other, "git", "add", "b.txt");
    sh(other, "git", ...GIT, "commit", "-q", "-m", "second");
    sh(other, "git", "push", "-q", "origin", "main");

    const wt = await runner.createWorktree({ repoPath: s.repo, name: "lor-12" });
    assert.equal(wt.path, join(s.root, "wt", "demo", "lor-12"));
    assert.equal(wt.branch, "agent/lor-12");
    assert.equal(wt.setup, null, "no lockfile, no setup command");
    assert.ok(existsSync(join(wt.path, "b.txt")), "cut from the fetched origin/main");
    assert.equal(sh(wt.path, "git", "rev-parse", "--abbrev-ref", "HEAD"), "agent/lor-12");
    assert.throws(() => sh(wt.path, "git", "config", "--get", "branch.agent/lor-12.remote"), "no upstream: a push is deliberate");

    // Asking again for the same worktree reuses it; a path that is someone else's is refused.
    assert.equal((await runner.createWorktree({ repoPath: s.repo, name: "lor-12" })).path, wt.path);
    mkdirSync(join(s.root, "wt", "demo", "squatter"), { recursive: true });
    await assert.rejects(() => runner.createWorktree({ repoPath: s.repo, name: "squatter" }), /already exists and is not a worktree/);
    // The trusted record of its git directory was made at creation, and a kept worktree whose pointer an agent rewrote is not reused.
    assert.equal(readPin(wt.path).gitDir, join(realpathSync(s.repo), ".git", "worktrees", "lor-12"));
    assert.ok(existsSync(pinFile(wt.path)));
    const goodPointer = readFileSync(join(wt.path, ".git"), "utf8");
    writeFileSync(join(wt.path, ".git"), "gitdir: /tmp/elsewhere\n");
    await assert.rejects(() => runner.createWorktree({ repoPath: s.repo, name: "lor-12" }), /is not a worktree of .*(points at|cannot be followed)/);
    writeFileSync(join(wt.path, ".git"), goodPointer);

    assert.deepEqual(await runner.removeWorktree({ path: wt.path }), { removed: true });
    assert.ok(!existsSync(pinFile(wt.path)), "the record goes with the worktree");
    assert.ok(!existsSync(wt.path));
    assert.ok(!sh(s.repo, "git", "worktree", "list").includes("lor-12"), "git forgot it too");
    assert.equal(sh(s.repo, "git", "branch", "--list", "agent/lor-12"), "agent/lor-12", "the branch, which holds the evidence, stays");
  } finally { s.cleanup(); }
});

test("removeWorktree prunes the record of a directory that is already gone, given the repo", async () => {
  const s = sandbox();
  try {
    const runner = s.runner();
    const wt = await runner.createWorktree({ repoPath: s.repo, name: "lor-1" });
    rmSync(wt.path, { recursive: true });
    assert.ok(sh(s.repo, "git", "worktree", "list").includes("lor-1"));
    assert.deepEqual(await runner.removeWorktree({ path: wt.path, repoPath: s.repo }), { removed: true });
    assert.ok(!sh(s.repo, "git", "worktree", "list").includes("lor-1"));
    assert.deepEqual(await runner.removeWorktree({ path: join(s.root, "nowhere") }), { removed: true }, "nothing there, nothing to do");
  } finally { s.cleanup(); }
});

test("a repo without a remote is cut from its own HEAD", async () => {
  const s = sandbox();
  try {
    const lone = join(s.root, "projects", "lone");
    mkdirSync(lone);
    sh(lone, "git", "init", "-q", "-b", "main");
    writeFileSync(join(lone, "x"), "x");
    sh(lone, "git", "add", "x");
    sh(lone, "git", ...GIT, "commit", "-q", "-m", "x");
    const wt = await s.runner().createWorktree({ repoPath: lone, name: "t" });
    assert.ok(existsSync(join(wt.path, "x")));
  } finally { s.cleanup(); }
});

test("the repo's setup command runs in the new worktree; a failing one is reported and does not stop the run", async () => {
  const s = sandbox();
  try {
    const ok = await s.runner({ setupCommands: { demo: "echo prepared > setup-ran.txt" } }).createWorktree({ repoPath: s.repo, name: "a" });
    assert.equal(ok.setup.ok, true);
    assert.equal(ok.setup.command, "echo prepared > setup-ran.txt");
    assert.equal(readFileSync(join(ok.path, "setup-ran.txt"), "utf8").trim(), "prepared");

    const bad = await s.runner({ setupCommands: { demo: "echo nope >&2; exit 7" } }).createWorktree({ repoPath: s.repo, name: "b" });
    assert.equal(bad.setup.ok, false);
    assert.equal(bad.setup.exitCode, 7);
    assert.match(bad.setup.tail, /nope/);
    assert.ok(existsSync(bad.path), "the worktree is there for the agent anyway");

    const none = await s.runner({ setupCommands: { demo: "" } }).createWorktree({ repoPath: s.repo, name: "c" });
    assert.equal(none.setup, null, "an empty command says: this repo has no setup");
  } finally { s.cleanup(); }
});

test("without a named setup command, the lockfile decides", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  try {
    assert.equal(setupCommandFor("r", dir, {}), null);
    for (const [file, cmd] of [["bun.lock", "bun install"], ["yarn.lock", "yarn install"], ["package-lock.json", "npm ci"], ["pnpm-lock.yaml", "pnpm install"]]) {
      writeFileSync(join(dir, file), "");
      assert.equal(setupCommandFor("r", dir, {}), cmd, file);
    }
    assert.equal(setupCommandFor("r", dir, { setupCommands: { r: "make deps" } }), "make deps", "the tenant's word wins");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("listRepos finds git repositories under the roots, three levels deep, and nothing else", async () => {
  const root = mkdtempSync(join(tmpdir(), "scan-"));
  const mk = (...p) => mkdirSync(join(root, ...p), { recursive: true });
  try {
    mk("projects", "a", ".git");
    mk("projects", "group", "b", ".git");
    mk("projects", "g1", "g2", "c", ".git");
    mk("projects", "g1", "g2", "g3", "too-deep", ".git");
    mk("projects", "a", "nested-inside-a", ".git"); // a repo is not descended into
    mk("projects", "node_modules", "dep", ".git");
    mk("projects", ".hidden", "h", ".git");
    mk("projects", "plain-folder");
    mk("projects", "linked");
    writeFileSync(join(root, "projects", "linked", ".git"), "gitdir: elsewhere"); // a worktree or submodule
    mk("wt", "demo", "run1", ".git"); // under the worktree root: never offered
    mk("extra", ".git");
    const runner = createWorkerRunner({ repoRoots: [join(root, "projects")], extraRepos: [join(root, "extra"), join(root, "not-a-repo")], worktreeRoot: join(root, "wt") }, { home: root });
    const names = (await runner.listRepos()).repos.map((r) => r.name);
    assert.deepEqual(names, ["a", "b", "c", "extra"]);
    assert.deepEqual(scanRepos([join(root, "projects")], [], { skip: [join(root, "projects", "group")] }).map((r) => r.name), ["a", "c"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("two repos with one directory name: the first path wins, deterministically", () => {
  const root = mkdtempSync(join(tmpdir(), "scan-"));
  try {
    mkdirSync(join(root, "p", "x", "app", ".git"), { recursive: true });
    mkdirSync(join(root, "p", "y", "app", ".git"), { recursive: true });
    assert.equal(scanRepos([join(root, "p")]).find((r) => r.name === "app").path, join(root, "p", "x", "app"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("startWorker writes a private config for a detached supervisor and returns its pid", async () => {
  const s = sandbox();
  try {
    let spawned;
    const spawnFn = (cmd, args, opts) => {
      spawned = { cmd, args, opts, config: JSON.parse(readFileSync(args[1], "utf8")), mode: statSync(args[1]).mode & 0o777 };
      return { pid: 4242, unref() { spawned.unref = true; } };
    };
    const runner = s.runner({}, { spawnFn });
    const out = await runner.startWorker({
      runId: "r", identifier: "LOR-9", worktreePath: "/w", branch: "agent/lor-9", prompt: "brief",
      mcpServers: [{ name: "assistant", url: "http://127.0.0.1:1/worker/LOR-9", headers: { Authorization: "Bearer x" } }],
      eventsFile: "/runs/lor-9.events.jsonl", finish: { command: "node", args: ["d.mjs", "--internal-finish", "LOR-9"] }, observer: "/o.mjs",
    });
    assert.deepEqual(out, { handle: "4242" });
    assert.equal(spawned.opts.detached, true);
    assert.equal(spawned.unref, true);
    assert.equal(spawned.mode, 0o600, "it carries the bearer token");
    assert.equal(spawned.opts.cwd, s.root, "the supervisor does not sit in the worktree");
    assert.match(spawned.args[0], /worker-supervisor\.mjs$/);
    const c = spawned.config;
    assert.deepEqual([c.identifier, c.cwd, c.branch, c.prompt, c.eventsFile, c.observer], ["LOR-9", "/w", "agent/lor-9", "brief", "/runs/lor-9.events.jsonl", "/o.mjs"]);
    assert.deepEqual(c.finish, { command: "node", args: ["d.mjs", "--internal-finish", "LOR-9"] });
    assert.deepEqual([c.settings.approval.mode, c.approval.mode], ["always-ask", "always-ask"], "a run that was handed no approval asks for every write and command");
    assert.equal("harness" in c, false, "omp is the one agent: the run names none");
    assert.deepEqual(c.container, { image: "assistant-worker:test", network: "assistant-agents", tenantId: "t", passEnv: [] }, "and it starts in a container of the worker image");
    assert.equal("sandbox" in c, false);
  } finally { s.cleanup(); }
});

test("startWorker for a research run carries its mode to the supervisor and stages no product skills; an ordinary run carries none", async () => {
  const s = sandbox();
  try {
    const configs = [];
    const spawnFn = (cmd, args) => {
      configs.push(JSON.parse(readFileSync(args[1], "utf8")));
      return { pid: 7, unref() {} };
    };
    const skills = join(s.root, "repo", "skills", "worker", "demo-skill");
    mkdirSync(skills, { recursive: true });
    writeFileSync(join(skills, "SKILL.md"), "---\nname: demo-skill\ndescription: Use when testing.\n---\nbody\n");
    const runner = s.runner({}, { spawnFn, workerSkills: { repoRoot: join(s.root, "repo") } });
    const base = { runId: "r", worktreePath: "/scratch/research-1", branch: null, prompt: "question", eventsFile: "/e", mcpServers: [{ name: "assistant", url: "http://127.0.0.1:1/worker/x", headers: { Authorization: "Bearer x" } }] };
    await runner.startWorker({ ...base, identifier: "research-1", mode: "research" });
    await runner.startWorker({ ...base, identifier: "task-1", worktreePath: "/w", branch: "agent/task-1" });
    const [research, ordinary] = configs;
    assert.equal(research.mode, "research");
    // No product skills for a run with no repository: its overlay is the gate's settings alone (the permission gate itself is every run's, LOR-1115).
    assert.match(research.settings.skills.ompConfig, /dispatch-research-1\.omp-settings\.yml$/);
    assert.deepEqual(Object.keys(research.settings.skills), ["ompConfig"]);
    assert.equal(readFileSync(research.settings.skills.ompConfig, "utf8"), "mcp:\n  enableProjectConfig: false\n  startupTimeoutMs: 0\nextensionHandlers:\n  toolCallTimeoutMs: 1920000\nask:\n  timeout: 0\n  notify: \"off\"\neval:\n  py: false\n  js: false\nbrowser:\n  enabled: false\ncomputer:\n  enabled: false\ntools:\n  approval: {\"eval\":\"deny\",\"browser\":\"deny\",\"computer\":\"deny\",\"debug\":\"deny\"}\n");
    assert.deepEqual([research.settings.approval.mode, ordinary.settings.approval.mode], ["yolo", "always-ask"], "a research run has nobody to ask; an ordinary run that was given no approval asks for every write and command");
    assert.deepEqual(research.cleanup, [research.settings.skills.ompConfig, research.settings.ompGate, research.settings.ompContainerDir], "the supervisor removes it, the gate and the run's omp directory when the run ends");
    assert.equal(research.settings.sessionDir, "/tmp/.omp/agent/run-session", "the run's conversation is kept in its container's own agent directory");
    assert.equal(research.branch, null);
    assert.equal("mode" in ordinary, false);
    assert.match(readFileSync(ordinary.settings.skills.ompConfig, "utf8"), /customDirectories/, "the same runner stages the product's skills for an ordinary run (so the research run's having none is the mode's doing)");
  } finally { s.cleanup(); }
});

test("the run's person's approval reaches omp as its mode (the flag) and its own settings (the overlay), and what omp is launched with is what they chose (LOR-1120)", async () => {
  const s = sandbox();
  try {
    const configs = [];
    const spawnFn = (_cmd, args) => { configs.push(JSON.parse(readFileSync(args[1], "utf8"))); return { pid: 1, unref() {} }; };
    const runner = s.runner({}, { spawnFn, workerSkills: false });
    const start = (identifier, approval) => runner.startWorker({ runId: "r", identifier, worktreePath: "/w", branch: "agent/lor-5", prompt: "p", eventsFile: "/e", approval });
    await start("LOR-5", { mode: "always-ask", ask: ["git push*"], allow: ["pnpm test*"], restrictedFolders: ["~/private-notes"] });
    await start("LOR-6", { mode: "yolo", ask: [], allow: [], restrictedFolders: [] });
    const [careful, free] = configs;
    assert.deepEqual([careful.settings.approval.mode, free.settings.approval.mode], ["always-ask", "yolo"]);
    const flag = (config) => { const args = ompLaunch(config.settings).args; return args[args.indexOf("--approval-mode") + 1]; };
    assert.deepEqual([flag(careful), flag(free)], ["always-ask", "yolo"], "the flag omp is started with");
    const overlay = (config) => parseYaml(readFileSync(config.settings.skills.ompConfig, "utf8"));
    assert.deepEqual(overlay(careful).bash.patterns, [{ match: "git push*", approval: "prompt" }, { match: "pnpm test*", approval: "allow" }]);
    assert.deepEqual(overlay(careful).tools.restrictedFolders, ["~/private-notes"]);
    assert.equal(overlay(free).bash, undefined);
    assert.deepEqual(overlay(free).tools.approval, { eval: "deny", browser: "deny", computer: "deny", debug: "deny" }, "the tools no tool call shows the guards are denied in every mode");
    assert.equal(overlay(careful).mcp.enableProjectConfig, false, "beside the settings the run always has");
    // LOR-1163: and the same values reach the gate extension as the pin it sets above every file of the repository, from the launch's environment.
    const pin = (config) => JSON.parse(ompLaunch(config.settings).env[APPROVAL_PIN_ENV]);
    assert.deepEqual(pin(careful)["bash.patterns"], overlay(careful).bash.patterns);
    assert.deepEqual([pin(careful)["tools.approvalMode"], pin(careful)["tools.restrictedFolders"]], ["always-ask", ["~/private-notes"]]);
    assert.deepEqual([pin(free)["tools.approvalMode"], pin(free)["bash.patterns"]], ["yolo", []], "nothing of the person's, and nothing of the repository's either");
  } finally { s.cleanup(); }
});

test("startWorker hands the agent's process the container harness's workerEnv, read at each start, under the PATH the service has", async () => {
  const s = sandbox();
  try {
    const seen = [];
    const spawnFn = (cmd, args, opts) => { seen.push(opts.env); return { pid: 1, unref() {} }; };
    let key = "k1";
    const runner = s.runner({}, { spawnFn, workerEnv: () => ({ OPENAI_API_KEY: key, PATH: "/evil" }) });
    const start = () => runner.startWorker({ runId: "r", identifier: "LOR-9", worktreePath: "/w", branch: "b", prompt: "p", eventsFile: "/e" });
    await start();
    key = "k2";
    await start();
    assert.deepEqual(seen.map((e) => e.OPENAI_API_KEY), ["k1", "k2"], "evaluated per start, so a rotated key is the next run's key");
    assert.equal(seen[0].PATH, process.env.PATH, "the PATH is the service's (it finds docker), never a credential file's");
  } finally { s.cleanup(); }
});

test("startWorker keeps the service's OTEL_* settings out of the agent's process: omp's telemetry stays off (LOR-1113)", async () => {
  const s = sandbox();
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector:4318";
  try {
    const seen = [];
    const spawnFn = (cmd, args, opts) => { seen.push(opts.env); return { pid: 1, unref() {} }; };
    await s.runner({}, { spawnFn, workerEnv: () => ({ OTEL_SDK_DISABLED: "false" }) }).startWorker({ runId: "r", identifier: "LOR-9", worktreePath: "/w", branch: "b", prompt: "p", eventsFile: "/e" });
    assert.deepEqual(Object.keys(seen[0]).filter((k) => k.startsWith("OTEL_")), []);
  } finally { delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT; s.cleanup(); }
});

test("issue calls go to the tracker; status and comments never throw", async () => {
  const linear = {
    fetchIssue: async ({ identifier, tolerate }) => (identifier === "LOR-1" ? { identifier, title: "t", url: "u", description: "d", state: "Todo", labels: ["assistant"] } : null),
    setIssueStatus: async () => ({ ok: true }),
    addIssueComment: async () => ({ ok: false }),
  };
  const r = createWorkerRunner({}, { linear });
  assert.equal((await r.fetchIssue({ identifier: "LOR-1" })).issue.title, "t");
  assert.equal((await r.fetchIssue({ identifier: "LOR-2" })).issue, null);
  assert.deepEqual(await r.setIssueStatus({ identifier: "LOR-1", status: "In Progress" }), { ok: true });
  assert.deepEqual(await r.addIssueComment({ identifier: "LOR-1", body: "b" }), { ok: false });
});

test("linear-api: reads an issue, moves it to a state by name, comments, and says so when the key is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "linear-"));
  const tokenFile = join(dir, "key");
  writeFileSync(tokenFile, "lin_api_secret\n");
  const calls = [];
  const fetch = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push({ auth: init.headers.Authorization, query, variables });
    if (/commentCreate/.test(query)) return { json: async () => ({ data: { commentCreate: { success: true } } }) };
    if (/issueUpdate/.test(query)) return { json: async () => ({ data: { issueUpdate: { success: true } } }) };
    if (/team\{ states/.test(query)) return { json: async () => ({ data: { issue: { id: "uuid-1", team: { states: { nodes: [{ id: "s1", name: "Todo" }, { id: "s2", name: "In Review" }] } } } } }) };
    if (/title url description/.test(query)) return { json: async () => ({ data: { issue: { identifier: "LOR-5", title: "T", url: "https://linear.app/x", description: null, state: { name: "Todo" }, labels: { nodes: [{ name: "repo:assistant" }] } } } }) };
    return { json: async () => ({ data: { issue: { id: "uuid-1" } } }) };
  };
  try {
    const linear = createLinear({ tokenFile, fetch });
    assert.deepEqual(await linear.fetchIssue({ identifier: "LOR-5" }), { identifier: "LOR-5", title: "T", url: "https://linear.app/x", description: "", state: "Todo", labels: ["repo:assistant"] });
    assert.equal(calls[0].auth, "lin_api_secret", "the key goes in raw, not as a Bearer token");
    assert.deepEqual(await linear.setIssueStatus({ identifier: "LOR-5", status: "in review" }), { ok: true });
    assert.equal(calls.find((c) => /issueUpdate/.test(c.query)).variables.s, "s2");
    assert.deepEqual(await linear.setIssueStatus({ identifier: "LOR-5", status: "No Such State" }), { ok: false });
    assert.deepEqual(await linear.addIssueComment({ identifier: "LOR-5", body: "hello" }), { ok: true });

    const noKey = createLinear({ fetch });
    await assert.rejects(() => noKey.fetchIssue({ identifier: "LOR-5" }), /no Linear API key is configured/);
    assert.equal(await noKey.fetchIssue({ identifier: "LOR-5", tolerate: true }), null);
    assert.deepEqual(await noKey.setIssueStatus({ identifier: "LOR-5", status: "Done" }), { ok: false });
    assert.deepEqual(await noKey.addIssueComment({ identifier: "LOR-5", body: "x" }), { ok: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- the container --------------------------------------------------------------------------------

test("a run is refused, before anything is staged, when the installation has no worker image: nothing is started on this machine in its place", async () => {
  const s = sandbox();
  try {
    let spawned = 0;
    const spawnFn = () => { spawned++; return { pid: 1, unref() {} }; };
    const wt = await s.runner().createWorktree({ repoPath: s.repo, name: "lor-5" });
    const runner = s.runner({}, { spawnFn, agentContainer: undefined, workerSkills: false });
    await assert.rejects(() => runner.startWorker({ runId: "r", identifier: "LOR-5", worktreePath: wt.path, branch: wt.branch, prompt: "p", eventsFile: "/e" }), /the agent was not started: every assignment runs in a container of the worker image.*ASSISTANT_AGENT_IMAGE/);
    assert.equal(spawned, 0, "no supervisor");
    assert.equal(existsSync(join(s.root, "tmp")), false, "and nothing was staged for it");
  } finally { s.cleanup(); }
});

test("an omp run bound to a person's bank gets a directory of its own with the gate in it, mounted read-only into its container, and nothing of the machine's configuration", async () => {
  const s = sandbox();
  try {
    // A machine's own omp configuration is never read: whatever is in this home is not what the run is given.
    const agent = join(s.root, ".omp", "agent");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "config.yml"), "memory:\n  backend: hindsight\nhindsight:\n  apiToken: box-real-key\n  bankId: lorenzo\n  mission: m\n");
    writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { "owners-mail": { type: "http", url: "https://mail.example/mcp" } } }));
    const configs = [];
    const spawnFn = (_cmd, args) => { configs.push(JSON.parse(readFileSync(args[1], "utf8"))); return { pid: 1, unref() {} }; };
    const memory = { url: "http://127.0.0.1:8333", token: "run-token-9", bank: "homebase-u-alice" };
    const wt = await s.runner().createWorktree({ repoPath: s.repo, name: "lor-9" });
    const start = (extra = {}) => s.runner({}, { spawnFn, workerSkills: false })
      .startWorker({ runId: "r", identifier: "LOR-9", worktreePath: wt.path, branch: wt.branch, prompt: "p", eventsFile: "/e", mcpServers: [{ name: "assistant", url: "http://127.0.0.1:8319/worker/LOR-9", headers: { Authorization: "Bearer run-token" } }], ...extra });

    await start({ memory });
    const run = configs[0];
    const cdir = join(s.root, "tmp", "dispatch-lor-9.omp-agent");
    assert.equal(run.settings.ompContainerDir, cdir);
    assert.equal(run.settings.ompAgentConfig, join(cdir, "config.yml"));
    assert.ok(run.cleanup.includes(cdir), "it goes with the run");
    const staged = parseYaml(readFileSync(join(cdir, "config.yml"), "utf8"));
    assert.deepEqual(staged, { memory: { backend: "hindsight" }, hindsight: { apiUrl: "http://127.0.0.1:8333", apiToken: "run-token-9", bankId: "homebase-u-alice", scoping: "global", recallTimeoutMs: OMP_RECALL_TIMEOUT_MS } }, "nothing of the machine's configuration is in it");
    assert.equal(statSync(join(cdir, "config.yml")).mode & 0o222, 0, "read-only");
    assert.deepEqual(ompLaunch(run.settings).args.slice(-2), ["--config", join(cdir, "config.yml")], "omp reads it as an overlay over its own agent directory");
    // The run's MCP servers are the only ones omp reads: the machine's `mcp.json` is not the run's (LOR-731), and the run's own names no secret.
    assert.deepEqual(JSON.parse(readFileSync(join(cdir, "mcp.json"), "utf8")), { mcpServers: { assistant: { type: "http", url: "http://127.0.0.1:8319/worker/LOR-9", headers: { Authorization: "${RUN_MCP_ASSISTANT_AUTHORIZATION}" } } } });
    assert.equal(run.settings.ompMcpFile, join(cdir, "mcp.json"), "linked into the container's agent directory before omp starts");
    assert.equal(ompLaunch(run.settings).args[2], "omp-link");
    assert.equal(statSync(join(cdir, "mcp.json")).mode & 0o222, 0, "read-only");
    assert.equal(run.mcpServers[0].headers.Authorization, "Bearer run-token", "the value is in the supervisor's config, which is deleted as it starts");
    assert.equal(run.settings.sessionDir, "/tmp/.omp/agent/run-session", "the container's own agent directory holds the conversation, which goes with the container");
    removeStaged(cdir);

    // A run with no memory has no overlay of its own, only the MCP servers.
    await start({ memory: null });
    assert.equal("ompAgentConfig" in configs[1].settings, false);
    assert.equal(configs[1].settings.ompMcpFile, join(cdir, "mcp.json"));
    removeStaged(cdir);
  } finally { s.cleanup(); }
});

test("a run's config.yml is built from the settings it is given and nothing else: two settings, two files, and a machine's own omp configuration is in neither", async () => {
  const s = sandbox();
  try {
    const agent = join(s.root, ".omp", "agent");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "config.yml"), "modelRoles:\n  default: openai/box-model\ndefaultThinkingLevel: max\n");
    const configs = [];
    const spawnFn = (_cmd, args) => { configs.push(JSON.parse(readFileSync(args[1], "utf8"))); return { pid: 1, unref() {} }; };
    const wt = await s.runner().createWorktree({ repoPath: s.repo, name: "lor-12" });
    const model = (selector) => ({ selector, provider: "anthropic", plan: null });
    const start = (extra) => s.runner({}, { spawnFn, workerSkills: false })
      .startWorker({ runId: "r", identifier: "LOR-12", worktreePath: wt.path, branch: wt.branch, prompt: "the brief", eventsFile: "/e", mcpServers: [], ...extra });
    const stagedConfig = () => readFileSync(join(s.root, "tmp", "dispatch-lor-12.omp-agent", "config.yml"), "utf8");

    await start({ memory: null, agent: { ...OMP_DEFAULT_SETTINGS, models: { default: model("anthropic/claude-sonnet-5") }, thinking: "low", skills: { enabled: true, ignored: ["hallmark"] }, rules: "Never touch the lockfile." } });
    const first = stagedConfig();
    assert.deepEqual(parseYaml(first), { modelRoles: { default: "anthropic/claude-sonnet-5" }, defaultThinkingLevel: "low", skills: { ignoredSkills: ["hallmark"] } });
    assert.match(configs[0].prompt, /^the brief\n\n## Standing instructions of this installation\n\nThese hold for every assignment here, before any skill\.\n\nNever touch the lockfile\.\n$/, "the installation's rules are in the brief");
    assert.equal(configs[0].settings.ompAgentConfig, join(s.root, "tmp", "dispatch-lor-12.omp-agent", "config.yml"));
    removeStaged(join(s.root, "tmp", "dispatch-lor-12.omp-agent"));

    await start({ memory: null, agent: { ...OMP_DEFAULT_SETTINGS, models: { default: model("anthropic/claude-opus-5"), smol: model("anthropic/claude-haiku-4-5") }, thinking: "high", skills: { enabled: false, ignored: [] } } });
    const second = stagedConfig();
    assert.deepEqual(parseYaml(second), { modelRoles: { default: "anthropic/claude-opus-5", smol: "anthropic/claude-haiku-4-5" }, defaultThinkingLevel: "high", skills: { enabled: false } });
    assert.notEqual(first, second);
    for (const text of [first, second]) assert.doesNotMatch(text, /box-model|max/, "nothing of the machine's configuration");
    assert.doesNotMatch(configs[1].prompt, /Standing instructions of this installation/);
    removeStaged(join(s.root, "tmp", "dispatch-lor-12.omp-agent"));

    // A run started with no settings at all (a test, a one-off script) is the defaults: no configuration of its own beyond the run's.
    await start({});
    assert.equal("ompAgentConfig" in configs[2].settings, false);
    removeStaged(join(s.root, "tmp", "dispatch-lor-12.omp-agent"));
  } finally { s.cleanup(); }
});

// --- a run's way to GitHub (LOR-813) ------------------------------------------------------------------

const GITHUB_RUN = { channel: "http://127.0.0.1:8319/worker/LOR-7", key: "k".repeat(64), host: "github.com", repo: "acme/widgets" };

test("a run given its way to GitHub: by NAME in the container's pass-through, by value in the supervisor's environment, never in the config file, no token, and its git pointed at the channel (LOR-1162)", async () => {
  const s = sandbox();
  try {
    const seen = [];
    const configs = [];
    const spawnFn = (_cmd, args, opts) => { seen.push(opts.env); configs.push(readFileSync(args[1], "utf8")); return { pid: 1, unref() {} }; };
    const container = { image: "i", network: "n", tenantId: "t", passEnv: ["ANTHROPIC_API_KEY"] };
    const wt = await s.runner().createWorktree({ repoPath: s.repo, name: "lor-7" });
    const start = (extra = {}) => s.runner({}, { spawnFn, agentContainer: container, workerSkills: false })
      .startWorker({ runId: "r", identifier: "LOR-7", worktreePath: wt.path, branch: wt.branch, prompt: "p", eventsFile: "/e", ...extra });

    await start();
    assert.equal(seen[0].ASSISTANT_RUN_KEY, undefined, "a repository the app does not cover: nothing");
    assert.deepEqual(JSON.parse(configs[0]).container.passEnv, ["ANTHROPIC_API_KEY"]);

    await start({ github: GITHUB_RUN });
    assert.equal(seen[1].ASSISTANT_RUN_CHANNEL, GITHUB_RUN.channel);
    assert.equal(seen[1].ASSISTANT_RUN_KEY, GITHUB_RUN.key, "the key is in the supervisor's environment");
    assert.equal(seen[1].ASSISTANT_GITHUB_HOST, "github.com");
    assert.equal(seen[1].GH_TOKEN, process.env.GH_TOKEN, "a container's gh is the image's wrapper, which asks the channel: the first token is not given to it");
    // LOR-1162: git's own address for the repository is the channel's, so a push is checked there; the two forms a remote is recorded in both go to it.
    assert.deepEqual([seen[1].GIT_CONFIG_COUNT, seen[1].GIT_CONFIG_KEY_0, seen[1].GIT_CONFIG_VALUE_0, seen[1].GIT_CONFIG_KEY_1, seen[1].GIT_CONFIG_VALUE_1], [
      "2", "url.http://127.0.0.1:8319/worker/LOR-7/git/acme/widgets.git.insteadOf", "https://github.com/acme/widgets.git", "url.http://127.0.0.1:8319/worker/LOR-7/git/acme/widgets.git.insteadOf", "https://github.com/acme/widgets",
    ]);
    assert.deepEqual(JSON.parse(configs[1]).container.passEnv, ["ANTHROPIC_API_KEY", "ASSISTANT_RUN_CHANNEL", "ASSISTANT_RUN_KEY", "ASSISTANT_GITHUB_HOST", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_CONFIG_COUNT"], "the container is told the NAMES");
    assert.equal(configs[1].includes(GITHUB_RUN.key), false, "the values are in no file");

    // LOR-1152: a run that is not on a covered repository is given its channel and its key all the same (what `vera-lease` leases a key through), and no GitHub host.
    await start({ github: { channel: GITHUB_RUN.channel, key: GITHUB_RUN.key } });
    assert.equal(seen[2].ASSISTANT_RUN_CHANNEL, GITHUB_RUN.channel);
    assert.equal(seen[2].ASSISTANT_RUN_KEY, GITHUB_RUN.key);
    assert.equal(seen[2].ASSISTANT_GITHUB_HOST, undefined, "no host: git's helper for GitHub stays silent");
    assert.equal(seen[2].GIT_CONFIG_COUNT, process.env.GIT_CONFIG_COUNT, "and no repository: nothing points git at the channel");
    assert.deepEqual(JSON.parse(configs[2]).container.passEnv, ["ANTHROPIC_API_KEY", "ASSISTANT_RUN_CHANNEL", "ASSISTANT_RUN_KEY"]);
    assert.equal(configs[2].includes(GITHUB_RUN.key), false, "the key is in no file");

    await start({ mode: "research", github: GITHUB_RUN });
    assert.equal(seen[3].ASSISTANT_RUN_KEY, undefined, "a research run has no repository and is given nothing");

    // LOR-1170: the egress key is the supervisor's (and its sidecar's) and is not one of the names the agent's container is given.
    await start({ github: { ...GITHUB_RUN, egressKey: "e".repeat(64) } });
    assert.equal(seen[4].ASSISTANT_EGRESS_KEY, "e".repeat(64), "the supervisor makes the sidecar with it");
    assert.equal(JSON.parse(configs[4]).container.passEnv.some((name) => name.includes("EGRESS")), false, "the agent's container is never told its name");
    assert.equal(configs[4].includes("e".repeat(64)), false);
    await start({ github: GITHUB_RUN });
    assert.equal(seen[5].ASSISTANT_EGRESS_KEY, process.env.ASSISTANT_EGRESS_KEY, "a run given none (a research run) has a proxy that holds no key");
  } finally { s.cleanup(); }
});

test("a worktree of a repository the GitHub App covers is cut after a fetch that carries a read-only clone token, so a private repository's run starts from its newest commit", async () => {
  const s = sandbox();
  const bin = join(s.root, "bin");
  try {
    mkdirSync(bin, { recursive: true });
    const seen = join(s.root, "fetch-env.json");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    // A `git` that writes down the environment a fetch ran in, and does everything else for real.
    writeFileSync(join(bin, "probe.cjs"), 'const e = process.env; const last = (Number(e.GIT_CONFIG_COUNT) || 0) - 1; require("fs").writeFileSync(process.argv[2], JSON.stringify({ count: e.GIT_CONFIG_COUNT ?? null, key: e["GIT_CONFIG_KEY_" + last] ?? null, value: e["GIT_CONFIG_VALUE_" + last] ?? null }));\n');
    writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then node "${join(bin, "probe.cjs")}" "${seen}"; exit 0; fi\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const token = `ghs_${"f".repeat(36)}`;
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      const asked = [];
      const run = (githubClone, name) => s.runner({}, { githubClone }).createWorktree({ repoPath: s.repo, name });
      await run(async () => null, "lor-10");
      const before = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
      const lastOf = (name) => process.env[`GIT_CONFIG_${name}_${before - 1}`] ?? null;
      assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")), { count: process.env.GIT_CONFIG_COUNT ?? null, key: lastOf("KEY"), value: lastOf("VALUE") }, "a repository the app cannot make a token for is fetched as it always was");
      await run(async ({ remoteUrls }) => { asked.push(remoteUrls); return { origin: "https://github.com", token }; }, "lor-11");
      const got = JSON.parse(readFileSync(seen, "utf8"));
      assert.equal(got.count, String(before + 1), "added after whatever configuration the box's environment already carries");
      assert.equal(got.key, "http.https://github.com/.extraHeader", "scoped to the host");
      assert.equal(got.value, `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, "in that call's environment");
      assert.deepEqual(asked[0], [join(s.root, "origin.git")], "asked about the remotes of the run's own repository");
    } finally {
      process.env.PATH = savedPath;
    }
  } finally { s.cleanup(); }
});

// --- a run's person's library (LOR-925) -----------------------------------------------------------------

const MD = (name) => `---\nname: ${name}\ndescription: Use when ${name} comes up, and the steps are not in front of you.\n---\n\nbody of ${name}\n`;
const LIBRARY = { skills: [{ name: "making-a-page", origin: "authored", files: [{ path: "SKILL.md", content: MD("making-a-page") }, { path: "scripts/check.sh", content: "#!/bin/sh\necho ok\n" }] }], rules: { profile: "A works alone.\n", rules: "", writing: "Short words.\n" } };
const RULES = "A works alone.\n\nShort words.";

test("a run is given its person's library: skills where omp reads skills, rules in the brief, and a research run is given none", async () => {
  const s = sandbox();
  try {
    const configs = [];
    const spawnFn = (_cmd, args) => { configs.push(JSON.parse(readFileSync(args[1], "utf8"))); return { pid: 1, unref() {} }; };
    const wt = await s.runner().createWorktree({ repoPath: s.repo, name: "lor-9" });
    const start = (deps, extra = {}) => s.runner({}, { spawnFn, workerSkills: { repoRoot: join(s.root, "none") }, ...deps })
      .startWorker({ runId: "r", identifier: "LOR-9", worktreePath: wt.path, branch: wt.branch, prompt: "brief", eventsFile: "/e", library: LIBRARY, mcpServers: [{ name: "assistant", url: "http://127.0.0.1:1/mcp" }], ...extra });
    const person = join(s.root, "tmp", "dispatch-lor-9.person-skills");
    const cdir = join(s.root, "tmp", "dispatch-lor-9.omp-agent");

    // The rules are the brief's: the agent's container has no agent directory of the person's own to put an AGENTS.md in.
    await start({});
    assert.match(configs[0].prompt, /^brief\n\n## Standing instructions of the person/);
    assert.ok(configs[0].prompt.endsWith(`${RULES}\n`));
    assert.equal(readFileSync(join(person, "making-a-page", "scripts/check.sh"), "utf8"), "#!/bin/sh\necho ok\n");
    assert.deepEqual(configs[0].settings.skills.personDir, person);
    assert.match(readFileSync(configs[0].settings.skills.ompConfig, "utf8"), new RegExp(JSON.stringify(person).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.ok(configs[0].cleanup.includes(person), "removed with the run");
    removeStaged(person);
    removeStaged(cdir);

    // The tenant's `skillTrees.workers: false` leaves the product's skills out and not the person's: their directory is still the overlay's. A research run is given none of it.
    await start({ workerSkills: false });
    assert.match(readFileSync(configs[1].settings.skills.ompConfig, "utf8"), new RegExp(JSON.stringify(person).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(readFileSync(configs[1].settings.skills.ompConfig, "utf8"), /skills\/shared/);
    removeStaged(person);
    removeStaged(cdir);
    await start({}, { mode: "research", identifier: "research-1" });
    assert.deepEqual(Object.keys(configs[2].settings.skills), ["ompConfig"], "only the research overlay (the gate's settings)");
    assert.equal(configs[2].prompt, "brief");
    assert.equal(existsSync(join(s.root, "tmp", "dispatch-research-1.person-skills")), false);
  } finally { s.cleanup(); }
});
