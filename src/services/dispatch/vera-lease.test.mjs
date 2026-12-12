// LOR-1152: a run uses a leased key through the worker image's `vera-lease`, the way an agent does: only the address of its channel and its own key in its environment, the channel reached
// through the same port forward `agent-entry.mjs` makes to the channel's socket, the real dispatch service and the real broker behind it. A run uses a leased token through git and
// through an environment variable (and a file, an AWS credential process and a Docker login), and nothing of the value is in what the run was given at its start or on disk after.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listenForwards } from "../../shared/socket-forward.mjs";
import { createGateBroker } from "../../agents/gate-broker.mjs";
import { AWS, DEPLOY, REGISTRY, VALUE } from "../secrets-broker/broker.fixture.mjs";
import { startLeaseStack } from "./lease-stack.fixture.mjs";

const INSTALL = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "deploy", "install");
const NODE_DIR = dirname(process.execPath);

let stack;
let forward;
let agentHome;
let agentEnv;

before(async () => {
  stack = await startLeaseStack();
  stack.writeRun("LOR-1152");
  // The forward the agent's container has: a port on its loopback to the run channel's socket (`agent-entry.mjs`).
  forward = await listenForwards([{ port: 0, socketPath: stack.server.socket }], { host: "127.0.0.1" });
  agentHome = join(stack.home, "agent-home");
  mkdirSync(agentHome, { recursive: true });
  // What a run is given at its start: an address and a key, a home of its own and nothing of any key's value.
  agentEnv = { PATH: `${INSTALL}:${NODE_DIR}:${process.env.PATH}`, HOME: agentHome, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ASSISTANT_RUN_CHANNEL: `http://127.0.0.1:${forward.ports[0]}/worker/LOR-1152`, ASSISTANT_RUN_KEY: stack.keyOf("LOR-1152") };
});

after(async () => {
  await forward.close();
  await stack.stop();
});

/** Runs a program as the agent would, resolves `{ code, out, err }`. */
const run = (command, args, { env = agentEnv, input } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(input ?? "");
  });
const lease = (args, options) => run(join(INSTALL, "vera-lease"), args, options);
const leasesOf = async () => (await stack.client.list({ run: "LOR-1152" })).leases;

/** A git server of one repository that wants the token as a password, and records what it was asked with. */
async function startGitServer(t, wanted) {
  const seen = [];
  const server = createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    seen.push({ url: req.url, auth });
    if (auth !== `Basic ${Buffer.from(`x-access-token:${wanted}`).toString("base64")}`) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end();
      return;
    }
    // An empty repository's advertisement, which `git ls-remote` reads as "nothing there" and success.
    const pkt = (text) => `${(text.length + 4).toString(16).padStart(4, "0")}${text}`;
    res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
    res.end(`${pkt("# service=git-upload-pack\n")}0000${pkt("0000000000000000000000000000000000000000 capabilities^{}\0multi_ack agent=git/test\n")}0000`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { seen, host: `127.0.0.1:${server.address().port}`, url: `http://127.0.0.1:${server.address().port}/repo.git` };
}

test("a run lists the keys it may lease, through the forward to its channel's socket", async () => {
  const answer = await lease(["list"]);
  assert.equal(answer.code, 0, answer.err);
  assert.deepEqual(answer.out.trim().split("\n").map((line) => line.split(/\s+/)[0]), ["ask-key", "aws-keys", "deploy-token", "registry-login"], "the keys granted to a run: not the one granted to another assignment");
});

test("git uses a leased token as its credential, for the host it was set up for and no other, and the lease is given back", async (t) => {
  const git = await startGitServer(t, DEPLOY);
  const helper = `!${join(INSTALL, "vera-lease")} git-credential --host ${git.host} deploy-token`;
  const before = (await leasesOf()).length;
  const ok = await run("git", ["-c", `credential.helper=${helper}`, "ls-remote", git.url]);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(git.seen.map((r) => r.auth === "" ? "none" : "token"), ["none", "token"], "git asked once without, got the 401 and asked the helper");
  const after = await leasesOf();
  assert.equal(after.length - before, 1);
  assert.deepEqual([after[0].name, after[0].state, after[0].uses], ["deploy-token", "released", 1], "leased, read once, given back");
  // Another host is nobody's: the helper answers nothing, git has no credential and fails, and no lease was asked for.
  const other = await run("git", ["-c", `credential.helper=!${join(INSTALL, "vera-lease")} git-credential --host elsewhere.example:1 deploy-token`, "ls-remote", git.url]);
  assert.notEqual(other.code, 0);
  assert.equal((await leasesOf()).length, after.length);
  assert.ok(!other.err.includes(DEPLOY) && !ok.err.includes(DEPLOY));
});

test("an environment variable carries a leased key for one command and for it alone; a file does the same and is gone when it ends", async () => {
  const printed = await lease(["env", "deploy-token", "--", process.execPath, "-e", "process.stdout.write(process.env.DEPLOY_TOKEN + '|' + process.env.ASSISTANT_RUN_KEY.length)"]);
  assert.equal(printed.code, 0, printed.err);
  assert.equal(printed.out, `${DEPLOY}|${agentEnv.ASSISTANT_RUN_KEY.length}`);
  assert.equal(agentEnv.DEPLOY_TOKEN, undefined, "not in the run's own environment");
  const code = await lease(["env", "registry-login", "--as", "REGISTRY_PASSWORD", "--", process.execPath, "-e", "process.exit(process.env.REGISTRY_PASSWORD ? 7 : 1)"]);
  assert.equal(code.code, 7, "the command's own exit code is the answer");
  // A key may not set what a child loads or the run's own key.
  const refused = await lease(["env", "deploy-token", "--as", "PATH", "--", process.execPath, "-e", "0"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /may not set/);
  assert.equal(refused.out, "");
  const file = join(agentHome, "tokens", "deploy.txt");
  const shown = await lease(["file", "deploy-token", file, "--", process.execPath, "-e", `const fs=require("fs");process.stdout.write(JSON.stringify({text:fs.readFileSync(${JSON.stringify(file)},"utf8"),mode:fs.statSync(${JSON.stringify(file)}).mode&0o777}))`]);
  assert.equal(shown.code, 0, shown.err);
  assert.deepEqual(JSON.parse(shown.out), { text: `${DEPLOY}\n`, mode: 0o600 });
  assert.equal(existsSync(file), false, "removed when the command ended");
  // A command that cannot start, and one a signal ends, still leave nothing.
  const missing = await lease(["file", "deploy-token", file, "--", "/nonexistent/vera-lease-test"]);
  assert.equal(missing.code, 127);
  assert.equal(existsSync(file), false);
  assert.ok((await leasesOf()).every((l) => l.state === "released" || l.state === "expired"), "every lease is given back");
});

test("an AWS credential process answers the key's access key as JSON; a Docker login asks the helper for the registry's password, and the helper keeps no value", async () => {
  const aws = await lease(["aws-credential-process", "aws-keys"]);
  assert.equal(aws.code, 0, aws.err);
  assert.deepEqual(JSON.parse(aws.out), { Version: 1, ...AWS });
  const login = await lease(["docker-login", "registry.example.test", "registry-login", "--username", "ci"]);
  assert.equal(login.code, 0, login.err);
  const config = JSON.parse(readFileSync(join(agentHome, ".docker", "config.json"), "utf8"));
  assert.deepEqual(config.credHelpers, { "registry.example.test": "vera-lease" });
  const helper = join(INSTALL, "docker-credential-vera-lease");
  const got = await run(helper, ["get"], { input: "https://registry.example.test\n" });
  assert.equal(got.code, 0, got.err);
  assert.deepEqual(JSON.parse(got.out), { ServerURL: "registry.example.test", Username: "ci", Secret: REGISTRY });
  assert.deepEqual(JSON.parse((await run(helper, ["list"])).out), { "registry.example.test": "ci" });
  const unknown = await run(helper, ["get"], { input: "registry.elsewhere.test\n" });
  assert.deepEqual([unknown.code, unknown.out.trim()], [1, "credentials not found in native keychain"]);
  assert.equal((await run(helper, ["store"], { input: "{}" })).code, 1, "it stores nothing");
  assert.equal(readFileSync(join(agentHome, ".config", "vera-lease", "docker.json"), "utf8").includes(REGISTRY), false);
});

/** Answers the first gate the run opens, the way the person does in the task panel: the same store the service writes. */
async function answerGate(resolution) {
  const gates = createGateBroker({ dir: () => join(stack.home, ".local/state/agent-escalation/gates") });
  for (let i = 0; i < 400; i += 1) {
    const [gate] = (await gates.list({ runId: "LOR-1152", status: "pending" })).gates;
    if (gate) {
      await gates.resolve({ gateId: gate.id, resolution });
      return gate;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the run opened no gate");
}

test("a key that asks first waits for the person's answer in the run's gate; a standing yes lets the next lease through unasked, and a withdrawn one asks again", async () => {
  const env = { ...agentEnv, VERA_LEASE_ASK_POLL_MS: "50" };
  // The first lease: the command waits, the person taps "Allow for 30 days" on the gate, the key is leased.
  const first = lease(["get", "ask-key", "--show", "--host", "Prod.Example.com"], { env });
  const gate = await answerGate("Allow for 30 days");
  assert.deepEqual(gate.options, ["Allow once", "Allow for 30 days", "Deny"]);
  assert.match(gate.question, /"ask-key".*the host prod\.example\.com/);
  const done = await first;
  assert.equal(done.code, 0, done.err);
  assert.equal(done.out.trim(), `${VALUE}-ask`);
  assert.match(done.err, /asks the person first.*waiting for their answer/);
  const standing = (await stack.client.approvals({ state: "active", secret: "ask-key" })).approvals;
  assert.deepEqual(standing.map((a) => [a.kind, a.scope]), [["standing", "host:prod.example.com"]]);
  // Unattended: the same key for the same host is leased with no gate and no waiting.
  const again = await lease(["get", "ask-key", "--show", "--host", "prod.example.com"], { env });
  assert.deepEqual([again.code, again.out.trim(), again.err], [0, `${VALUE}-ask`, ""]);
  assert.equal((await createGateBroker({ dir: () => join(stack.home, ".local/state/agent-escalation/gates") }).list({ runId: "LOR-1152", status: "pending" })).gates.length, 0);
  // Another host is another question, and "Deny" is the end of it.
  const other = lease(["get", "ask-key", "--show", "--host", "staging.example.com"], { env });
  await answerGate("Deny");
  const refused = await other;
  assert.deepEqual([refused.code, refused.out], [1, ""]);
  assert.match(refused.err, /the person did not allow "ask-key"/);
  // The standing approval is withdrawn: the next lease for the first host asks again.
  await stack.client.withdraw(standing[0].id, { label: "settings" });
  const asked = lease(["get", "ask-key", "--show", "--host", "prod.example.com"], { env });
  await answerGate("Allow once");
  assert.equal((await asked).out.trim(), `${VALUE}-ask`);
  assert.equal((await stack.client.approvals({ state: "active", secret: "ask-key" })).approvals.length, 0, "a yes to one lease is spent by it");
});

test("it fails closed: no channel, a key that is not granted, a wrong run key and a run that has ended give no value and say why", async () => {
  const noChannel = await lease(["get", "deploy-token"], { env: { PATH: agentEnv.PATH, HOME: agentHome } });
  assert.deepEqual([noChannel.code, noChannel.out], [1, ""]);
  assert.match(noChannel.err, /no channel to lease keys through/);
  const notGranted = await lease(["get", "run-only"]);
  assert.deepEqual([notGranted.code, notGranted.out], [1, ""]);
  assert.match(notGranted.err, /no key named "run-only" is granted to this run/);
  const wrongKey = await lease(["get", "deploy-token"], { env: { ...agentEnv, ASSISTANT_RUN_KEY: "0".repeat(64) } });
  assert.match(wrongKey.err, /the run's key was refused/);
  assert.equal((await lease(["get", "Bad_Name"])).code, 1);
  assert.equal((await lease(["env", "deploy-token"])).code, 2, "a usage mistake is exit 2");
  // The run ends: the same key opens nothing.
  const key = stack.keyOf("LOR-1152");
  stack.writeRun("LOR-1152", { state: "done" });
  const ended = await lease(["get", "deploy-token", "--show"], { env: { ...agentEnv, ASSISTANT_RUN_KEY: key } });
  assert.deepEqual([ended.code, ended.out], [1, ""]);
  assert.match(ended.err, /this assignment has ended/);
  stack.writeRun("LOR-1152");
});

test("nothing of any value is in what the run was given, in any file of its home or of the service's, or in the broker's audit once it is done", async () => {
  // What the run was given at its start.
  for (const [name, value] of Object.entries(agentEnv)) for (const secret of [DEPLOY, REGISTRY, AWS.SecretAccessKey, VALUE]) assert.equal(String(value).includes(secret), false, name);
  // Everything under the run's home and the stack's scratch (run records, the agent's home, its tmp): no value in any file.
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) files.push(path);
    }
  };
  walk(stack.home);
  assert.ok(files.length > 3);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const secret of [DEPLOY, REGISTRY, AWS.SecretAccessKey, AWS.SessionToken, `${VALUE}-run-only`]) assert.equal(text.includes(secret), false, `${file} holds a value`);
  }
  const leases = await leasesOf();
  assert.ok(leases.length >= 6);
  assert.ok(leases.every((l) => l.state === "released"), "every lease the run took is given back");
  assert.ok(!stack.broker.auditText().includes(DEPLOY), "nor does the audit");
});
