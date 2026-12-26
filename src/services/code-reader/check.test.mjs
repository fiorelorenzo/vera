// A project's check from the tool to the container and back, with no container engine: the reader's real copy and archive, the real route and
// sandbox service of the workspace over loopback, and in the engine's place a shell of the test's own that runs the script the container would
// (with its directory in place of /work), only on the commands the test invents. What the guard says of the create body is asked too.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { checkSandboxCreate, sandboxPolicyFromTenant } from "../../install/docker-guard.mjs";
import { createCheckRoute } from "../workspace/check.mjs";
import { createSandbox } from "../workspace/sandbox.mjs";
import { createWorkspace } from "../workspace/workspace.mjs";
import { createSandboxClient, verdictOf } from "./check.mjs";
import { APOLLO, BOREAS, startRig } from "./reader.fixture.mjs";
import { createTools } from "./tools.mjs";

const JOBS = { cpus: 1, memoryMb: 512, timeoutSeconds: 60, outputMb: 10, homeMb: 1024, concurrentPerPerson: 4, totalMemoryMb: 4096 };
const CHECKS = { registries: ["registry.npmjs.org"], concurrentPerProject: 1, diskMb: 512 };
const IMAGE = "registry.example/vera-sandbox@sha256:" + "c".repeat(64);
const SOCKETS = "/srv/sockets";
const LONG = `deep/${"n".repeat(120)}.txt`;

/** The engine's place: what `create` was given is judged by the guard, and `wait` runs its script on this machine with the run's directory as /work. */
function shellDocker(policy, gate) {
  const made = [];
  const outputs = new Map();
  return {
    made,
    async create(name, body) {
      made.push({ name, body, refused: checkSandboxCreate(policy, name, body) });
      return `c${made.length}`;
    },
    async start() {},
    async wait(id) {
      const { body } = made[Number(id.slice(1)) - 1];
      const work = body.HostConfig.Binds[0].split(":")[0];
      await gate.held;
      const child = spawn("bash", ["-c", body.Cmd[2].replaceAll("/work", work)], { env: { PATH: process.env.PATH, HOME: join(work, ".home") } });
      const chunks = [];
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.stderr.on("data", (chunk) => chunks.push(chunk));
      const code = await new Promise((resolve) => child.on("close", resolve));
      outputs.set(id, Buffer.concat(chunks));
      return code;
    },
    async kill() {},
    async logs(id) {
      const stdout = outputs.get(id) ?? Buffer.alloc(0);
      return { stdout, stderr: Buffer.alloc(0), stdoutBytes: stdout.length, stderrBytes: 0 };
    },
    async remove() {},
    async labelled() {
      return [];
    },
  };
}

let r;
let dir;
let server;
let docker;
let call;
let commit;
let enabled = true;
const gate = { held: null };

before(async () => {
  r = await startRig({ limits: { maxFileBytes: 4096 } });
  const repo = r.server.repo("acme/app");
  mkdirSync(join(repo.work, "vendor/lib"), { recursive: true });
  await repo.commit({
    "run.sh": "#!/bin/sh\necho ran\n",
    "data/a.txt": "one\n",
    "link.txt": { link: "data/a.txt" },
    "out.txt": { link: "../../outside" },
    "data/twice": { link: ".." },
    "chain.txt": { link: "data/twice/../x" },
    "big.bin": "x".repeat(8000),
    [LONG]: "long\n",
    "apps/web/package.json": "{}\n",
  });
  chmodSync(join(repo.work, "run.sh"), 0o755);
  repo.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/lib`);
  commit = await repo.commit({}, "exec and a submodule");
  r.link(APOLLO, "l1", 11, "acme/app");
  // Another project links one folder of the same repository.
  r.link(BOREAS, "l2", 11, "acme/app", { folder: "apps/web" });
  const projects = { ada: APOLLO, bo: BOREAS };

  dir = realpathSync(mkdtempSync(join(tmpdir(), "code-check-")));
  const workspace = createWorkspace({ dir });
  const policy = sandboxPolicyFromTenant({ id: "t", workspace: { jobs: JOBS } }, { image: IMAGE, workspaceRoot: dir, egressRoot: SOCKETS });
  docker = shellDocker(policy, gate);
  const egress = { root: SOCKETS, control: { ensureRegistries: async () => ({ ok: true }) } };
  const sandbox = createSandbox({ workspace, docker, tenantId: "t", image: IMAGE, hostRoot: dir, egress, jobs: JOBS, checks: CHECKS });
  const route = createCheckRoute({ sandbox, tenant: () => ({ features: { codeChecks: enabled } }), authorize: (headers) => ({ ok: true, caller: { userId: "uA", email: "ada@example.com", project: projects[headers["x-vera-identity"]] } }) });
  server = createServer((req, res) => route(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = createSandboxClient({ url: `http://127.0.0.1:${server.address().port}`, key: () => "k" });
  const tools = createTools({ reader: r.reader, authorize: (headers) => ({ ok: true, caller: { project: projects[headers["x-vera-identity"]] } }), sandbox: client });
  call = (command, person = "ada") => tools.call("repo_check", { command }, { headers: { "x-vera-identity": person }, conversationId: "c1" });
});

after(async () => {
  await new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)));
  rmSync(dir, { recursive: true, force: true });
  await r.close();
});

const nothingKept = () => assert.deepEqual(existsSync(join(dir, "scratch")) ? readdirSync(join(dir, "scratch")) : [], [], "nothing of the run is left");

test("a command runs on the commit's own tree, in a container that has nothing else, and the answer says what, on what and when", async () => {
  const answer = await call(`./run.sh && cat link.txt ${LONG} && test ! -e out.txt && test ! -e chain.txt && test ! -e big.bin && test ! -e .git && echo "it's $((40 + 2))"`);
  assert.equal(answer.isError, false, answer.text);
  const { name, body, refused } = docker.made.at(-1);
  assert.equal(refused, null, "the guard allows the body the service builds");
  assert.match(name, /^vera-sandbox-t--/);
  assert.equal(body.HostConfig.Binds.length, 2);
  assert.equal(body.HostConfig.Binds[1], `${SOCKETS}/registries:/run/vera/egress:ro`);
  assert.equal(body.HostConfig.NetworkMode, "none");
  assert.ok(!body.Env.some((entry) => entry.startsWith("VERA_LEASE_TOKEN")));
  assert.match(answer.text, new RegExp(`acme/app@${commit}`));
  assert.match(answer.text, /: passed \(exit 0\) after \d+ s, run \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
  assert.match(answer.text, /> ran\n> one\n> long\n> it's 42/);
  assert.match(answer.text, /not in the copy: .*big\.bin.*; submodules: vendor\/lib; links that leave the tree: .*out\.txt/);
  assert.match(answer.text, /network: reading registry\.npmjs\.org, nothing else/);
  const finding = JSON.parse(answer.text.slice(answer.text.indexOf("findings ") + "findings ".length));
  assert.deepEqual(finding[0].sources, [{ repository: "acme/app", commit, command: finding[0].sources[0].command }]);
  assert.match(finding[0].claim, /` passes on acme\/app at [0-9a-f]{10} /);
  assert.deepEqual([answer.structured.check.outcome, answer.structured.check.commit, answer.structured.check.tail.split("\n").at(-1)], ["passed", commit, "it's 42"]);
  nothingKept();
});

test("an exit other than 0 is a failure, a pipe hides none, and what the sandbox lacked is no verdict", async () => {
  const failed = await call("false | cat");
  assert.equal(failed.structured.check.outcome, "failed", failed.text);
  assert.match(failed.text, /: failed \(exit 1\)/);

  const docking = await call('echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock." >&2; exit 1');
  assert.deepEqual([docking.structured.check.outcome, docking.structured.check.reason], ["blocked", { kind: "docker" }]);
  assert.match(docking.text, /no verdict on the code: it needs Docker.*> Cannot connect to the Docker daemon/);
  assert.doesNotMatch(docking.text, /plan_note/, "nothing is offered to the plan as verified");

  const missing = await call("no-such-program-at-all");
  assert.deepEqual(missing.structured.check.reason, { kind: "program", program: "no-such-program-at-all" });
  nothingKept();
});

test("a project that links one folder has that folder alone in the copy", async () => {
  const answer = await call("ls ../..; ls", "bo");
  assert.equal(answer.isError, false, answer.text);
  assert.match(answer.text, /> apps\n> package\.json$/m);
  assert.match(answer.text, /the linked folder apps\/web alone/);
});

test("one check of a project goes at a time, and an installation with the feature off runs none", async () => {
  let release;
  gate.held = new Promise((resolve) => (release = resolve));
  const before = docker.made.length;
  const first = call("true");
  while (docker.made.length === before) await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await call("true");
  assert.equal(second.isError, true);
  assert.match(second.text, /a check of this project is running already/);
  release();
  assert.equal((await first).isError, false);
  gate.held = null;
  enabled = false;
  const off = await call("true");
  enabled = true;
  assert.deepEqual([off.isError, docker.made.length], [true, before + 1]);
  assert.match(off.text, /runs no checks/);
  nothingKept();
});

test("what the run printed decides whether there is a verdict, and never turns into one", () => {
  const of = (output, exitCode = 1, more = {}) => {
    const { outcome, reason } = verdictOf({ output, exitCode, timedOut: false, ...more });
    return reason ? `${outcome}:${reason.kind}` : outcome;
  };
  assert.equal(of("3 passed", 0), "passed");
  assert.equal(of("1 failing\nAssertionError"), "failed");
  assert.equal(of("MongoServerSelectionError: connect ECONNREFUSED 127.0.0.1:27017"), "blocked:database");
  assert.equal(of(" ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment"), "blocked:runtime");
  assert.equal(of("ERROR: Package 'x' requires a different Python: 3.11.2 not in '>=3.13'"), "blocked:runtime");
  assert.equal(of("sh: 1: cargo: not found", 127), "blocked:program");
  assert.equal(of("egress denied: a check reaches the installation's package registries and nothing else"), "blocked:network");
  assert.equal(of("", null, { timedOut: true }), "blocked:time");
  assert.equal(of("", 137), "blocked:memory");
  assert.equal(of("", 1, { stoppedBecause: "the run's directory passed 1 bytes" }), "blocked:disk");
});
