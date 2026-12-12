// LOR-813 at the door of the real service: `GET /worker/<id>/github-token` and the run's `open_pull_request` tool on a running `server.mjs`, and a reservation refused by the real
// `--internal-reserve` subprocess. The Settings service is a fake (`github-settings.fixture.mjs`); no GitHub is reached.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { KEY, USERS, writeTenant } from "./multi-user.fixture.mjs";
import { runKeyFor } from "./run-key.mjs";
import { SETTINGS_KEY, USER_TOKEN, startFakeSettings } from "./github-settings.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "dispatch-github-"));
const RUNS = join(home, ".local/state/agent-pickup/runs");
const clients = join(home, "clients");
mkdirSync(RUNS, { recursive: true });
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
mkdirSync(join(clients, "homebase"), { recursive: true });
writeFileSync(join(clients, "homebase", "settings.token"), `${SETTINGS_KEY}\n`);
const identityKeyFile = join(home, "identity.key");
writeFileSync(identityKeyFile, `${KEY}\n`);
const widgets = join(home, "projects", "widgets");
mkdirSync(widgets, { recursive: true });
execFileSync("git", ["init", "-q", widgets]);
execFileSync("git", ["-C", widgets, "remote", "add", "origin", "https://github.com/acme/widgets.git"]);

let fake;
let server;
const children = [];
const tenantDir = join(home, "tenant");

const writeRun = (identifier, extra = {}) => writeFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), JSON.stringify({ identifier, runId: `run_${identifier}`, kind: "task", state: "running", startedAt: "2026-11-03T10:00:00.000Z", ...extra }));
const readRun = (identifier) => JSON.parse(readFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), "utf8"));

before(async () => {
  fake = await startFakeSettings({ identityKey: KEY });
  writeTenant(tenantDir, { dispatch: [`repoRoots: ["${join(home, "projects")}"]`, "repos:", "  - url: https://github.com/acme/widgets"] });
  const file = join(tenantDir, "tenant.yaml");
  const text = readFileSync(file, "utf8");
  assert.match(text, /^credentials:\n/m);
  writeFileSync(file, `${text.replace(/^credentials:\n/m, "credentials:\n  SETTINGS_API_KEY: settings.token\n")}\nsettings:\n  url: ${fake.url}\n`);
  Object.assign(process.env, { HOME: home, TMPDIR: join(home, ".cache/tmp"), ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: clients, ASSISTANT_IDENTITY_KEY_FILE: identityKeyFile, ANTHROPIC_API_KEY: "test", ASSISTANT_AGENT_IMAGE: "assistant-worker:test", ASSISTANT_AGENT_NETWORK: "assistant-agents" });
  delete process.env.NODE_TEST_CONTEXT;
  // LOR-816: the agents' containers reach a run's channel through a Unix socket in a directory, never an address of the host.
  const sockets = join(home, "run-sockets");
  mkdirSync(sockets, { recursive: true });
  const { child, port } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "DISPATCH_PORT", env: { ...process.env, ASSISTANT_AGENT_SOCKETS: sockets } });
  children.push(child);
  const bearer = readFileSync(join(clients, "homebase", "dispatch.token"), "utf8").trim();
  const rpc = async (base, path, method, params, session) => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}`, ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return { status: res.status, session: res.headers.get("mcp-session-id"), body: await res.json().catch(() => null) };
  };
  server = {
    port, bearer,
    base: `http://127.0.0.1:${port}`,
    socket: join(sockets, "run.sock"),
    tools: async (path, base = `http://127.0.0.1:${port}`) => {
      const opened = await rpc(base, path, "initialize", {});
      return (await rpc(base, path, "tools/list", {}, opened.session)).body.result.tools.map((t) => t.name);
    },
    call: async (path, name, args) => {
      const opened = await rpc(`http://127.0.0.1:${port}`, path, "initialize", {});
      const out = await rpc(`http://127.0.0.1:${port}`, path, "tools/call", { name, arguments: args }, opened.session);
      return { isError: out.body.result.isError, text: out.body.result.content[0].text };
    },
  };
});

after(async () => {
  for (const c of children) c.kill("SIGTERM");
  await fake.close();
  rmSync(home, { recursive: true, force: true });
});

test.beforeEach(() => fake.reset());

/** `fetch`'s shape (status, headers.get, text) for a request to the run channel's socket. */
const viaSocket = (path, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = httpRequest({ socketPath: server.socket, path, method, headers }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => { const body = Buffer.concat(chunks).toString("utf8"); resolve({ status: res.statusCode, headers: { get: (name) => res.headers[name.toLowerCase()] ?? null }, text: async () => body }); });
  });
  req.on("error", reject);
  req.end(body);
});
const tokenOf = (via, identifier, key) => via(`/worker/${identifier}/github-token`, { headers: key === undefined ? {} : { authorization: `Bearer ${key}` } });
const onLoopback = (path, options) => fetch(`${server.base}${path}`, options);

test("the github-token route answers a run's own key with the narrowed token as plain text, and refuses everything else, on the loopback and on the run channel's socket", async () => {
  const alice = { userId: USERS.alice.uid, userEmail: USERS.alice.email };
  writeRun("task-a", { ...alice, branch: "dispatch/task-a", github: { host: "github.com", repo: "acme/widgets" } });
  writeRun("task-b", { userId: USERS.bob.uid, userEmail: USERS.bob.email, branch: "dispatch/task-b", github: { host: "github.com", repo: "acme/widgets" } });
  writeRun("task-old", { ...alice, state: "done", github: { host: "github.com", repo: "acme/widgets" } });
  const keyOf = (identifier) => runKeyFor(server.bearer, readRun(identifier));

  for (const [where, via] of [["loopback", onLoopback], ["socket", viaSocket]]) {
    assert.equal((await tokenOf(via, "task-a", "wrong")).status, 401, `${where}: wrong key`);
    assert.equal((await tokenOf(via, "task-a")).status, 401, `${where}: no key`);
    assert.equal((await tokenOf(via, "task-a", server.bearer)).status, 401, `${where}: the dispatch bearer is not a run key`);
    assert.equal((await tokenOf(via, "task-a", keyOf("task-b"))).status, 401, `${where}: another run's key`);
    assert.equal((await tokenOf(via, "task-old", keyOf("task-old"))).status, 410, `${where}: a finished run`);
  }
  assert.equal(fake.requests.length, 0, "none of that reached Settings");
  const good = await tokenOf(viaSocket, "task-a", keyOf("task-a"));
  assert.equal(good.status, 200);
  assert.match(good.headers.get("content-type"), /^text\/plain/);
  assert.equal(good.headers.get("cache-control"), "no-store");
  assert.equal(await good.text(), "ghs_read_1_acme_widgets", "the read-only token: what an agent can reach cannot push (LOR-1162)");
  assert.deepEqual(fake.requests.map((r) => ({ path: r.path, body: r.body, uid: r.uid })), [{ path: "/v1/github/run-token", body: { repo: "acme/widgets", host: "github.com", access: "read" }, uid: USERS.alice.uid }]);
  const again = await tokenOf(onLoopback, "task-a", keyOf("task-a"));
  assert.equal(await again.text(), "ghs_read_1_acme_widgets", "held: no second request to Settings");
  assert.equal(fake.requests.length, 1);
  assert.equal((await viaSocket("/mcp", { method: "POST" })).status, 404, "the socket serves a run's channel and nothing else");
});

test("a run's git channel is served on the loopback and on the run channel's socket, behind the run's key: a push of main is refused there with git's own report, before Settings or GitHub is asked for anything (LOR-1162)", async () => {
  const alice = { userId: USERS.alice.uid, userEmail: USERS.alice.email };
  writeRun("task-git", { ...alice, branch: "dispatch/task-git", github: { host: "github.com", repo: "acme/widgets" } });
  writeRun("task-git-old", { ...alice, state: "done", branch: "dispatch/task-git-old", github: { host: "github.com", repo: "acme/widgets" } });
  const keyOf = (identifier) => runKeyFor(server.bearer, readRun(identifier));
  const basic = (key) => ({ authorization: `Basic ${Buffer.from(`run:${key}`).toString("base64")}` });
  const zero = "0".repeat(40);
  const pkt = (text) => `${(text.length + 4).toString(16).padStart(4, "0")}${text}`;
  const pushOf = (ref) => Buffer.concat([Buffer.from(pkt(`${zero} ${"a".repeat(40)} ${ref}\0 report-status side-band-64k\n`)), Buffer.from("0000PACK")]);
  const info = "/worker/task-git/git/acme/widgets.git/info/refs?service=git-receive-pack";
  const push = "/worker/task-git/git/acme/widgets.git/git-receive-pack";
  for (const [where, via] of [["loopback", (path, options) => onLoopback(path, options).then(async (r) => ({ status: r.status, headers: r.headers, text: () => r.text() }))], ["socket", viaSocket]]) {
    const noKey = await via(info);
    assert.equal(noKey.status, 401, `${where}: no key`);
    assert.match(noKey.headers.get("www-authenticate"), /^Basic/, `${where}: the challenge that makes git ask its helper`);
    assert.equal((await via(info, { headers: basic("wrong") })).status, 401, `${where}: wrong key`);
    assert.equal((await via(info, { headers: basic(server.bearer) })).status, 401, `${where}: the dispatch bearer is not a run key`);
    assert.equal((await via("/worker/task-git-old/git/acme/widgets.git/info/refs?service=git-receive-pack", { headers: basic(keyOf("task-git-old")) })).status, 410, `${where}: a finished run`);
    assert.equal((await via("/worker/task-git/git/acme/other.git/info/refs?service=git-receive-pack", { headers: basic(keyOf("task-git")) })).status, 403, `${where}: another repository`);
    const refused = await via(push, { method: "POST", headers: { ...basic(keyOf("task-git")), "content-type": "application/x-git-receive-pack-request" }, body: pushOf("refs/heads/main") });
    assert.equal(refused.status, 200, `${where}: git is answered, in its own report`);
    assert.match(await refused.text(), /ng refs\/heads\/main /, `${where}: the push of main is refused`);
  }
  assert.equal(fake.requests.length, 0, "and nothing was asked of Settings for any of it: no token was made for a push that was refused");
  assert.equal((await viaSocket("/worker/task-git/git/../../mcp")).status, 404, "the socket serves the git address of a run and nothing like another path");
});

test("open_pull_request is listed on a run that works on a covered repository only, and opens it as the run's person on the run's own branch", async () => {
  writeRun("task-pr", { userId: USERS.bob.uid, userEmail: USERS.bob.email, branch: "dispatch/bob-branch", github: { host: "github.com", repo: "acme/widgets" } });
  writeRun("task-plain", { userId: USERS.bob.uid, userEmail: USERS.bob.email, branch: "dispatch/plain" });
  assert.ok((await server.tools("/worker/task-pr")).includes("open_pull_request"));
  assert.equal((await server.tools("/worker/task-plain")).includes("open_pull_request"), false, "a run with no covered repository is not offered a tool that could only refuse");
  const out = await server.call("/worker/task-pr", "open_pull_request", { title: "Bob's fix", body: "Why.", head: "main", repo: "evil/x", userId: USERS.alice.uid });
  assert.equal(out.isError, false);
  assert.deepEqual(JSON.parse(out.text), { number: 7, url: "https://github.com/acme/widgets/pull/7" });
  assert.equal(out.text.includes(USER_TOKEN), false);
  assert.deepEqual(fake.requests.map((r) => ({ path: r.path, uid: r.uid, email: r.email, body: r.body })), [{ path: "/v1/github/pull-request", uid: USERS.bob.uid, email: USERS.bob.email, body: { repo: "acme/widgets", host: "github.com", head: "dispatch/bob-branch", title: "Bob's fix", body: "Why." } }]);
  assert.equal(readRun("task-pr").pullRequest.url, "https://github.com/acme/widgets/pull/7");
  assert.equal((await server.call("/worker/task-plain", "open_pull_request", { title: "t" })).isError, true);
});

test("a reservation on a repository of dispatch.repos is refused with the Settings service's words, unchanged, and nothing is reserved", async () => {
  const words = "Connect your own GitHub from Settings, Repositories, before an agent can work on acme/widgets for you.";
  fake.rules.access = () => ({ allowed: false, code: "not_connected", message: words });
  // The runs the tests above wrote would fill the cap.
  for (const file of readdirSync(RUNS)) rmSync(join(RUNS, file));
  const before = readdirSync(RUNS).sort();
  const alice = { userId: USERS.alice.uid, email: USERS.alice.email, isOwner: false, via: "identity" };
  // `dispatchTask` blocks its process while the reservation subprocess runs, so it runs in a process of its own and this one keeps answering as the Settings service.
  const script = `const d = await import(${JSON.stringify(pathToFileURL(join(HERE, "dispatch.mjs")).href)}); try { console.log(JSON.stringify({ ok: d.dispatchTask({ repo: "widgets", task: "Fix it", caller: ${JSON.stringify(alice)} }) })); } catch (e) { console.log(JSON.stringify({ error: e.message })); } process.exit(0);`;
  const outcome = await new Promise((resolve) => execFile(process.execPath, ["--input-type=module", "-e", script], { env: process.env }, (_error, out) => resolve(JSON.parse(out.trim().split("\n").pop()))));
  assert.equal(outcome.error, words, "the service's sentence, as it said it");
  assert.deepEqual(readdirSync(RUNS).sort(), before, "no run record was written");
  assert.deepEqual(fake.requests.map((r) => ({ path: r.path, uid: r.uid, email: r.email, body: r.body })), [{ path: "/v1/github/access", uid: USERS.alice.uid, email: USERS.alice.email, body: { repo: "acme/widgets", host: "github.com" } }]);
});

test("list_repos marks a covered repository for the person asking: Settings' words when blocked, 'unknown' when it cannot be asked, nothing for a repository the app does not cover", async () => {
  const dispatch = await import("./dispatch.mjs");
  const alice = { userId: USERS.alice.uid, email: USERS.alice.email, isOwner: false, via: "identity" };
  fake.rules.access = () => ({ allowed: false, code: "not_installed", message: "Install the app on acme/widgets." });
  const [row] = await dispatch.listTrackedRepos({ caller: alice });
  assert.equal(row.repo, "widgets");
  assert.deepEqual(row.github, { state: "blocked", code: "not_installed", message: "Install the app on acme/widgets." });
  fake.rules.access = () => ({ allowed: true, code: "ok", message: "" });
  const bob = { userId: USERS.bob.uid, email: USERS.bob.email, isOwner: false, via: "identity" };
  assert.deepEqual((await dispatch.listTrackedRepos({ caller: bob }))[0].github, { state: "ready" });
  const handPlaced = join(home, "projects", "hand-placed");
  mkdirSync(handPlaced, { recursive: true });
  execFileSync("git", ["init", "-q", handPlaced]);
  const rows = await dispatch.listTrackedRepos({ caller: bob });
  assert.equal(rows.find((r) => r.repo === "hand-placed").github, undefined, "a repository the app does not cover is not marked");
  rmSync(handPlaced, { recursive: true, force: true });
});
