// A project's check from the tool to the container and back, with no container engine: the reader's real copy and archive, both services' real
// MCP servers over loopback with their keys, the workspace's real route and sandbox, and in the engine's place a shell of the test's own that
// runs the script the container would (with its directory in place of /work), only on the commands the test invents. What the guard says of the
// create body is asked too.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { checkSandboxCreate, sandboxPolicyFromTenant } from "../../install/docker-guard.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createCheckRoute } from "../workspace/check.mjs";
import { sandboxRuntime } from "../workspace/docker-api.mjs";
import { createSandbox } from "../workspace/sandbox.mjs";
import { createWorkspace } from "../workspace/workspace.mjs";
import { createSandboxClient, verdictOf } from "./check.mjs";
import { APOLLO, BOREAS, startRig } from "./reader.fixture.mjs";
import { createTools } from "./tools.mjs";
import { needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";

const NO_PROC = needsProc();

const JOBS = { cpus: 1, memoryMb: 512, timeoutSeconds: 60, outputMb: 10, homeMb: 1024, concurrentPerPerson: 4, totalMemoryMb: 4096 };
const CHECKS = { registries: ["registry.npmjs.org"], concurrentPerProject: 1, diskMb: 512 };
const IMAGE = "registry.example/vera-sandbox@sha256:" + "c".repeat(64);
const SOCKETS = "/srv/sockets";
const SOCKET_NAME = `r-${"e".repeat(12)}`;
const LONG = `deep/${"n".repeat(120)}.txt`;
const CERES = "c".repeat(24);
const PROJECTS = { ada: APOLLO, bo: BOREAS, cy: CERES };
const BEARER = "w".repeat(40);
const CHECK_KEY = "k".repeat(40);

/** The engine's place: what `create` was given is judged by the guard, and `wait` runs its script on this machine with the run's directory as /work. */
function shellDocker(policy) {
  const made = [];
  const outputs = new Map();
  const engine = {
    made,
    killed: [],
    /** While set, a run waits for it, or for its container to be killed. */
    held: null,
    async create(name, body) {
      made.push({ name, body, refused: checkSandboxCreate(policy, name, body) });
      return `c${made.length}`;
    },
    async start() {},
    async wait(id) {
      const { body } = made[Number(id.slice(1)) - 1];
      const work = body.HostConfig.Binds[0].split(":")[0];
      if (engine.held) await Promise.race([engine.held, new Promise((resolve) => (engine.release = resolve))]);
      if (engine.killed.includes(id)) return 137;
      const child = spawn("bash", ["-c", body.Cmd[2].replaceAll("/work", work)], { env: { PATH: process.env.PATH, HOME: join(work, ".home") } });
      const streams = [[], []];
      child.stdout.on("data", (chunk) => streams[0].push(chunk));
      child.stderr.on("data", (chunk) => streams[1].push(chunk));
      const code = await new Promise((resolve) => child.on("close", resolve));
      outputs.set(id, streams.map((chunks) => Buffer.concat(chunks)));
      return code;
    },
    async kill(id) {
      engine.killed.push(id);
      engine.release?.();
    },
    async logs(id) {
      const [stdout, stderr] = outputs.get(id) ?? [Buffer.alloc(0), Buffer.alloc(0)];
      return { stdout, stderr, stdoutBytes: stdout.length, stderrBytes: stderr.length };
    },
    async remove() {},
    async labelled() {
      return [];
    },
  };
  return engine;
}

let r;
let dir;
let workspaceServer;
let readerServer;
let docker;
let call;
let rpc;
let commit;
let enabled = true;
/** What the egress service says it refused the next check. */
let refusedNext = [];
const sockets = { open: new Set(), down: false };

const listening = (options) =>
  new Promise((resolve) => {
    const server = serveMcp({ port: 0, tools: [], call: async () => ({ text: "" }), ...options, onListening: () => resolve(server) });
  });

before(async () => {
  r = await startRig({ limits: { maxFileBytes: 4096 } });
  const repo = r.server.repo("acme/app");
  mkdirSync(join(repo.work, "web/vendor/lib"), { recursive: true });
  await repo.commit({
    "app/run.sh": "#!/bin/sh\necho ran\n",
    "app/data/a.txt": "one\n",
    "app/link.txt": { link: "data/a.txt" },
    [`app/${LONG}`]: "long\n",
    "web/package.json": "{}\n",
    "web/out.txt": { link: "../../outside" },
    "web/data/twice": { link: ".." },
    "web/chain.txt": { link: "data/twice/../x" },
    "web/big.bin": "x".repeat(8000),
    "onlybig/big.bin": "y".repeat(8000),
  });
  chmodSync(join(repo.work, "app/run.sh"), 0o755);
  repo.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},web/vendor/lib`);
  commit = await repo.commit({}, "exec and a submodule");
  // Three projects, each linking one folder of the same repository.
  r.links[CERES] = [];
  r.members[CERES] = ["cy"];
  r.link(APOLLO, "l1", 11, "acme/app", { folder: "app" });
  r.link(BOREAS, "l2", 11, "acme/app", { folder: "web" });
  r.link(CERES, "l3", 11, "acme/app", { folder: "onlybig" });

  dir = realpathSync(mkdtempSync(join(tmpdir(), "code-check-")));
  const workspace = createWorkspace({ dir });
  const policy = sandboxPolicyFromTenant({ id: "t", workspace: { jobs: JOBS } }, { image: IMAGE, workspaceRoot: dir, egressRoot: SOCKETS });
  docker = shellDocker(policy);
  const control = {
    openRegistries: async () => (sockets.down ? { ok: false, error: "the egress service is not running" } : (sockets.open.add(SOCKET_NAME), { ok: true, name: SOCKET_NAME })),
    closeRegistries: async (name) => (sockets.open.delete(name), { ok: true, refused: refusedNext.splice(0) }),
  };
  const sandbox = createSandbox({ workspace, runs: sandboxRuntime(docker), tenantId: "t", image: IMAGE, hostRoot: dir, egress: { root: SOCKETS, control }, jobs: JOBS, checks: CHECKS });
  const route = createCheckRoute({ sandbox, tenant: () => ({ features: { codeChecks: enabled } }), authorize: (headers) => ({ ok: true, caller: { userId: "uA", email: "ada@example.com", project: PROJECTS[headers["x-vera-identity"]] } }) });
  workspaceServer = await listening({ serverName: "workspace", token: BEARER, keys: { "/v1/check": () => CHECK_KEY }, http: route });
  const client = createSandboxClient({ url: `http://127.0.0.1:${workspaceServer.address().port}`, key: () => CHECK_KEY });
  const authorize = (headers) => ({ ok: true, caller: { userId: headers["x-vera-identity"], project: PROJECTS[headers["x-vera-identity"]] } });
  const tools = createTools({ reader: r.reader, authorize, sandbox: client });
  call = (command, person = "ada") => tools.call("repo_check", { command }, { headers: { "x-vera-identity": person }, conversationId: "c1" });
  readerServer = await listening({ serverName: "code-reader", token: BEARER, tools: tools.definitions, call: tools.call, caller: (headers) => authorize(headers).caller.userId });
  rpc = (person, message, signal) =>
    fetch(`http://127.0.0.1:${readerServer.address().port}/mcp`, { method: "POST", signal, headers: { authorization: `Bearer ${BEARER}`, "x-vera-identity": person, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", ...message }) });
});

after(async () => {
  for (const server of [workspaceServer, readerServer]) await new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)));
  rmSync(dir, { recursive: true, force: true });
  await r.close();
});

const nothingKept = () => {
  assert.deepEqual(existsSync(join(dir, "scratch")) ? readdirSync(join(dir, "scratch")) : [], [], "nothing of the run is left");
  assert.equal(sockets.open.size, 0, "the check's socket is closed");
};
const reasonOf = (answer) => [answer.structured.check.outcome, answer.structured.check.reason?.kind];
const until = async (condition) => {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 10));
};

test("a command runs on the commit's own tree, in a container that has nothing else, and the answer says what, on what and when", { skip: NO_PROC }, async () => {
  // The setup's word is in a file that is gone before the command runs, and on a stream the command's output never reaches.
  const answer = await call(`./run.sh && cat link.txt ${LONG} && test ! -e .git && test ! -e /work/setup.mark && echo "it's $((40 + 2))"`);
  assert.equal(answer.isError, false, answer.text);
  const { name, body, refused } = docker.made.at(-1);
  assert.equal(refused, null, "the guard allows the body the service builds");
  assert.match(name, /^vera-sandbox-t--/);
  assert.equal(body.HostConfig.Binds.length, 2);
  assert.equal(body.HostConfig.Binds[1], `${SOCKETS}/${SOCKET_NAME}:/run/vera/egress:ro`);
  assert.equal(body.HostConfig.NetworkMode, "none");
  assert.ok(!body.Env.some((entry) => entry.startsWith("VERA_LEASE_TOKEN")));
  assert.match(answer.text, new RegExp(`acme/app@${commit}`));
  assert.match(answer.text, /: passed \(exit 0\) after \d+ s, run \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
  assert.match(answer.text, /> ran\n> one\n> long\n> it's 42/);
  assert.doesNotMatch(answer.text, / ready/);
  assert.match(answer.text, /network: reading registry\.npmjs\.org, nothing else/);
  const finding = JSON.parse(answer.text.slice(answer.text.indexOf("findings ") + "findings ".length));
  assert.deepEqual(finding[0].sources, [{ repository: "acme/app", commit, command: finding[0].sources[0].command }]);
  assert.match(finding[0].claim, /` passes on acme\/app at [0-9a-f]{10} /);
  assert.deepEqual([answer.structured.check.outcome, answer.structured.check.commit, answer.structured.check.tail.split("\n").at(-1)], ["passed", commit, "it's 42"]);
  nothingKept();
});

test("an exit other than 0 is a failure, a pipe hides none, and what the sandbox lacked is no verdict", { skip: NO_PROC }, async () => {
  const failed = await call("false | cat");
  assert.equal(failed.structured.check.outcome, "failed", failed.text);
  assert.match(failed.text, /: failed \(exit 1\)/);
  // The setup's own exit code, from the command itself, is the command's.
  assert.deepEqual(reasonOf(await call("exit 125")), ["failed", undefined]);

  const docking = await call('echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock." >&2; exit 1');
  assert.deepEqual([docking.structured.check.outcome, docking.structured.check.reason], ["blocked", { kind: "docker" }]);
  assert.match(docking.text, /no verdict on the code: it needs Docker.*> Cannot connect to the Docker daemon/);
  assert.doesNotMatch(docking.text, /plan_note/, "nothing is offered to the plan as verified");

  const missing = await call("no-such-program-at-all");
  assert.deepEqual(missing.structured.check.reason, { kind: "program", program: "no-such-program-at-all" });
  nothingKept();
});

const findingOf = (answer) => JSON.parse(answer.text.slice(answer.text.indexOf("findings ") + "findings ".length))[0];

test("a run refused a host keeps a pass that is not verified and says the host, and has no verdict for any other exit, whatever the program printed", { skip: NO_PROC }, async () => {
  refusedNext = ["nodejs.org"];
  const failed = await call("echo 'curl: (56) CONNECT tunnel failed, response 403'; false");
  assert.deepEqual(reasonOf(failed), ["blocked", "network"], failed.text);
  assert.match(failed.text, /no verdict on the code: it asked for what a check is not given \(nodejs\.org\)/);
  assert.doesNotMatch(failed.text, /plan_note/);

  refusedNext = ["nodejs.org"];
  const passed = await call("true");
  assert.deepEqual(passed.structured.check.outcome, "passed", passed.text);
  assert.deepEqual(passed.structured.check.reason, { kind: "network", detail: "nodejs.org" });
  assert.match(passed.text, /it passed, but not on everything: it asked for what a check is not given \(nodejs\.org\)/);
  assert.equal(findingOf(passed).verified, false);
  // With no socket to the registries at all, what ran was short of them.
  sockets.down = true;
  const cut = await call("true");
  sockets.down = false;
  assert.deepEqual(reasonOf(cut), ["passed", "network"], cut.text);
  assert.match(cut.text, /network: none \(the egress service is not running\)/);
  assert.equal(findingOf(cut).verified, false);
  nothingKept();
});

test("a copy that is not whole keeps a pass that is not verified and says what was left out; any other exit, and a setup that did not finish, is no verdict", { skip: NO_PROC }, async () => {
  const failed = await call("test -e big.bin", "bo");
  assert.deepEqual(reasonOf(failed), ["blocked", "copy"], failed.text);
  assert.match(failed.text, /not in the copy: .*big\.bin.*; submodules: web\/vendor\/lib; links that leave the tree: .*out\.txt/);
  assert.doesNotMatch(failed.text, /plan_note/);

  const passed = await call("true", "bo");
  assert.equal(passed.structured.check.outcome, "passed", passed.text);
  assert.equal(passed.structured.check.reason.kind, "copy");
  assert.match(passed.structured.check.reason.detail, /web\/big\.bin, web\/vendor\/lib, web\//);
  assert.match(passed.text, /it passed, but not on everything: the copy was not whole/);
  assert.equal(findingOf(passed).verified, false);
  assert.match(findingOf(passed).claim, /not on the whole copy/);
  // Nothing of the linked folder was kept, so there is no folder to run in: the command never ran.
  const unprepared = await call("true", "cy");
  assert.deepEqual(reasonOf(unprepared), ["blocked", "setup"], unprepared.text);
  assert.match(unprepared.text, /the command never ran.*> .*linked folder is not in the copy/);
  assert.doesNotMatch(unprepared.text, /plan_note/);
  nothingKept();
});

test("a stopped chat stops its container, another person's cancel does not, and a closed request does", { skip: NO_PROC }, async () => {
  docker.held = new Promise(() => {});
  const running = async (person, id, signal) => {
    const before = docker.made.length;
    const answer = rpc(person, { id, method: "tools/call", params: { name: "repo_check", arguments: { command: "true" } } }, signal);
    await until(() => docker.made.length === before + 1 && docker.release);
    return { answer, container: `c${docker.made.length}` };
  };

  const first = await running("ada", 7);
  const busy = await call("true");
  assert.match(busy.text, /a check of this project is running already/);
  await rpc("bo", { method: "notifications/cancelled", params: { requestId: 7 } });
  assert.deepEqual(docker.killed, [], "a cancel reaches only its own caller's calls");
  await rpc("ada", { method: "notifications/cancelled", params: { requestId: 7 } });
  const stopped = await (await first.answer).json();
  assert.equal(stopped.result.isError, true);
  await until(() => docker.killed.length > 0 && sockets.open.size === 0);
  assert.deepEqual(docker.killed, [first.container]);

  docker.release = null;
  const gone = new AbortController();
  const second = await running("ada", 8, gone.signal);
  gone.abort();
  await assert.rejects(second.answer);
  await until(() => docker.killed.includes(second.container) && sockets.open.size === 0);
  docker.held = null;
  assert.equal((await call("true")).structured.check.outcome, "passed", "the project's turn is free again");
  nothingKept();
});

test("a second call under the same id does not take over the first's cancel, and another session's cancel does not reach it", async () => {
  const signals = [];
  const release = [];
  const server = serveMcp({ port: 0, token: "t", serverName: "t", tools: [], caller: (headers) => headers.who, call: (_name, _args, { signal }) => new Promise((done) => (signals.push(signal), release.push(() => done({ text: "" })))) });
  await new Promise((resolve) => server.once("listening", resolve));
  const post = (session, msg) => fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: "POST", headers: { authorization: "Bearer t", who: "ada", "mcp-session-id": session }, body: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  const asked = { id: 7, method: "tools/call", params: { name: "repo_check" } };
  const cancel = { method: "notifications/cancelled", params: { requestId: 7 } };
  const calls = [post("one", asked)];
  await until(() => signals.length === 1);
  calls.push(post("one", asked));
  await until(() => signals.length === 2);
  await post("two", cancel);
  assert.equal(signals[0].aborted, false);
  await post("one", cancel);
  await until(() => signals[0].aborted);
  assert.equal(signals[1].aborted, false);
  release.forEach((end) => end());
  await Promise.all(calls);
  server.close();
});

test("the check route takes its own key alone, that key opens nothing else, and an installation with the feature off runs none", { skip: NO_PROC }, async () => {
  const at = `http://127.0.0.1:${workspaceServer.address().port}`;
  const ask = (path, key) => fetch(`${at}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }).then((res) => res.status);
  assert.equal(await ask("/v1/check", BEARER), 401);
  assert.equal(await ask("/mcp", CHECK_KEY), 401);
  assert.equal(await ask("/mcp", BEARER), 200);

  const before = docker.made.length;
  enabled = false;
  const off = await call("true");
  enabled = true;
  assert.deepEqual([off.isError, docker.made.length], [true, before]);
  assert.match(off.text, /runs no checks/);
  nothingKept();
});

test("what the run printed decides whether there is a verdict, and never turns into one", () => {
  const of = (output, exitCode = 1, more = {}) => {
    const { outcome, reason } = verdictOf({ output, exitCode, timedOut: false, ...more });
    return reason ? `${outcome}:${reason.kind}` : outcome;
  };
  assert.equal(of("3 passed", 0), "passed");
  assert.deepEqual(verdictOf({ output: "", exitCode: 0, leftOut: ["a file"] }).missing.kind, "copy");
  assert.equal(of("1 failing\nAssertionError"), "failed");
  assert.equal(of("MongoServerSelectionError: connect ECONNREFUSED 127.0.0.1:27017"), "blocked:database");
  assert.equal(of(" ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment"), "blocked:runtime");
  assert.equal(of("ERROR: Package 'x' requires a different Python: 3.11.2 not in '>=3.13'"), "blocked:runtime");
  assert.equal(of("sh: 1: cargo: not found", 127), "blocked:program");
  assert.equal(of("egress denied: a check reaches the installation's package registries and nothing else"), "blocked:network");
  assert.equal(of("npm error audit endpoint returned an error"), "blocked:network");
  assert.equal(of("", null, { timedOut: true }), "blocked:time");
  assert.equal(of("", 137), "blocked:memory");
  assert.equal(of("", 1, { stoppedBecause: "the run's directory passed 1 bytes" }), "blocked:disk");
});
