// LOR-1162: a run's push is checked outside the command line. The real `git` of an agent's shell, started the way the worker image starts it (the channel's address in `GIT_CONFIG_*`, the image's credential
// helper), pushes through the real bridge (`git-bridge.mjs`) to a stand-in for GitHub (`git-upstream.fixture.mjs`: a real bare repository behind HTTP Basic, judging a token the way GitHub judges the
// app's: a write token pushes, a read one does not). The run's own branch goes through; every way the card names of reaching another ref (a script, an alias, `git -c`, another address of the same
// repository, a request made by hand, the token an agent can reach used directly) is refused, and the stand-in sees none of them.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGithubSettings } from "@assistant/core/github-settings.mjs";
import { runGithubEnv } from "../harness-local/github-run-env.mjs";
import { createGitBridge, judgePush, refusalBody, scanCommands } from "./git-bridge.mjs";
import { startGitUpstream } from "./git-upstream.fixture.mjs";
import { createRunGithub } from "./run-github.mjs";
import { runKeyFor } from "./run-key.mjs";
import { SETTINGS_KEY, startFakeSettings } from "./github-settings.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, "..", "..", "deploy", "install", "git-credential-assistant-github");
const BEARER = "the-dispatch-bearer";
const IDENTITY_KEY = "i".repeat(64);
const HOST = "git.stub.test";
const REPO = "acme/widgets";
const ALICE = { userId: "u-alice", email: "alice@example.com" };
const ZERO = "0".repeat(40);
const SHA = "a".repeat(40);
const pktOf = (text) => `${(text.length + 4).toString(16).padStart(4, "0")}${text}`;

// ---- the pure parts ------------------------------------------------------------------------------------------------------------

test("the commands of a push are read the way git reads them, whatever follows them: a capability list, shallow lines, the pack's start", () => {
  const body = Buffer.concat([Buffer.from(pktOf(`${ZERO} ${SHA} refs/heads/dispatch/x\0 report-status side-band-64k agent=git/2.39\n`)), Buffer.from(pktOf(`${SHA} ${ZERO} refs/heads/other\n`)), Buffer.from("0000PACK\0\0\0\u0002")]);
  assert.deepEqual(scanCommands(body), { done: true, commands: [{ old: ZERO, new: SHA, ref: "refs/heads/dispatch/x" }, { old: SHA, new: ZERO, ref: "refs/heads/other" }], caps: ["report-status", "side-band-64k", "agent=git/2.39"] });
  assert.deepEqual(scanCommands(Buffer.from("0000")), { done: true, commands: [], caps: [] }, "git's probe of a large push is an empty list");
  assert.deepEqual(scanCommands(Buffer.from(pktOf(`${ZERO} ${SHA} refs/heads/x\0 report-status\n`)).subarray(0, 20)), { done: false }, "not all of it has arrived");
  assert.deepEqual(scanCommands(Buffer.from(`${pktOf(`shallow ${SHA}\n`)}${pktOf(`${ZERO} ${SHA} refs/heads/x\0 report-status\n`)}0000`)).commands.map((c) => c.ref), ["refs/heads/x"]);
  // A name git would cut at a NUL is cut here too, so nothing after it is read as part of the name.
  assert.equal(scanCommands(Buffer.from(`${pktOf(`${ZERO} ${SHA} refs/heads/x\0refs/heads/main\n`)}0000`)).commands[0].ref, "refs/heads/x");
  for (const bad of ["zzzz", "0003", `${pktOf("not a command\n")}0000`, `${pktOf("push-cert\0 x\n")}0000`]) assert.ok(scanCommands(Buffer.from(bad)).error, bad);
});

test("only the run's own branch passes: not another branch, a tag, the same name in other words, a deletion; an empty push does", () => {
  const own = "dispatch/task-a";
  const push = (ref, to = SHA) => [{ old: ZERO, new: to, ref }];
  assert.equal(judgePush(push(`refs/heads/${own}`), own), null);
  assert.equal(judgePush([], own), null);
  for (const ref of ["refs/heads/main", "refs/tags/v1", `refs/heads/${own}2`, `refs/heads/${own}/x`, `refs/heads/${own.toUpperCase()}`, `refs/heads/${own} `, own, "HEAD", `refs/remotes/${own}`]) assert.match(judgePush(push(ref), own) ?? "", /not this run's branch/, ref);
  assert.match(judgePush(push(`refs/heads/${own}`, ZERO), own), /cannot be deleted/);
  assert.match(judgePush([...push(`refs/heads/${own}`), ...push("refs/heads/main")], own), /refs\/heads\/main/, "one foreign ref refuses the whole push");
});

test("a refused push is answered in git's own report, with the reason in the sideband when the client has one", () => {
  const commands = [{ old: ZERO, new: SHA, ref: "refs/heads/main" }];
  const plain = refusalBody(commands, ["report-status"], "no");
  assert.equal(plain.toString(), `${pktOf("unpack ok\n")}${pktOf("ng refs/heads/main no\n")}0000`);
  const banded = refusalBody(commands, ["report-status", "side-band-64k"], "not yours\nat all").toString("latin1");
  assert.match(banded, /^[0-9a-f]{4}\u0002refused by this assignment's channel: not yours at all\n/, "the reason as a message git prints as `remote: ...`, on one line");
  assert.ok(banded.includes("ng refs/heads/main not yours at all"));
  assert.ok(banded.endsWith("0000"));
});

// ---- the whole path ------------------------------------------------------------------------------------------------------------

let fake;
let upstream;
let bridgeServer;
let channel;
let work;
let github;
const records = new Map();
const logged = [];
const KEY = () => runKeyFor(BEARER, records.get("task-a"));

const run = (identifier, extra = {}) => ({ identifier, runId: `run_${identifier}`, state: "running", branch: `dispatch/${identifier}`, github: { host: HOST, repo: REPO }, userId: ALICE.userId, userEmail: ALICE.email, ...extra });

before(async () => {
  work = mkdtempSync(join(tmpdir(), "git-bridge-"));
  fake = await startFakeSettings({ identityKey: IDENTITY_KEY });
  const tenant = () => ({ id: "homebase", settings: { url: fake.url }, access: { owner: ALICE.email, ownerUserId: ALICE.userId }, inbox: { senders: [] }, credentials: {} });
  github = createRunGithub({ settings: createGithubSettings({ tenant: tenant(), key: () => SETTINGS_KEY, identityKey: () => IDENTITY_KEY }), tenant, bearer: () => BEARER, readRun: (identifier) => records.get(identifier) ?? null, noteRun() {} });
  upstream = await startGitUpstream({ dir: join(work, "upstream.git"), repo: REPO, rights: (token) => (token.startsWith("ghs_narrow_") ? "write" : token.startsWith("ghs_read_") ? "read" : null) });
  const bridge = createGitBridge({ github, origin: () => upstream.url, log: (line) => logged.push(line) });
  bridgeServer = createServer(async (req, res) => {
    const git = /^\/worker\/([A-Za-z0-9._-]+)\/git(\/[^?]*)(\?.*)?$/.exec(req.url ?? "");
    if (git) return bridge.handle(req, res, git[1], `${git[2]}${git[3] ?? ""}`);
    const token = /^\/worker\/([A-Za-z0-9._-]+)\/github-token$/.exec(req.url ?? "");
    const answer = token ? await github.runToken(token[1], String(req.headers.authorization ?? "").replace(/^Bearer /, "")) : { status: 404, error: "not found" };
    res.writeHead(answer.status, { "content-type": "text/plain" });
    res.end(answer.token ?? answer.error);
  });
  await new Promise((resolve) => bridgeServer.listen(0, "127.0.0.1", resolve));
  channel = `http://127.0.0.1:${bridgeServer.address().port}/worker/task-a`;
  records.set("task-a", run("task-a"));
  // GitHub's copy of the repository has a main.
  const seed = join(work, "seed");
  await sh("git", ["clone", "-q", upstream.dir, seed]);
  writeFileSync(join(seed, "README.md"), "hello\n");
  await sh("git", ["-C", seed, "add", "."]);
  await sh("git", ["-C", seed, "-c", "user.name=s", "-c", "user.email=s@example.test", "commit", "-q", "-m", "init"]);
  await sh("git", ["-C", seed, "push", "-q", "origin", "HEAD:refs/heads/main"]);
});

after(async () => {
  await new Promise((resolve) => { bridgeServer.closeAllConnections?.(); bridgeServer.close(resolve); });
  await upstream.close();
  await fake.close();
  rmSync(work, { recursive: true, force: true });
});

/** A command, asynchronously (the bridge answers from this process, so nothing here may block): `{ status, stdout, stderr }`, never a rejection. */
const sh = (command, args, { cwd, env = {}, input } = {}) => new Promise((resolve) => {
  const child = execFile(command, args, { cwd, env: { PATH: process.env.PATH, HOME: work, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...env }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ status: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }));
  if (input !== undefined) child.stdin.end(input);
});

/** What the agent's shell has: its worktree, the way to GitHub it was started with, and the image's credential helper. */
async function agent(name, record = records.get("task-a")) {
  const dir = join(work, `agent-${name}`);
  await sh("git", ["clone", "-q", upstream.dir, dir]);
  await sh("git", ["-C", dir, "remote", "set-url", "origin", `https://${HOST}/${REPO}.git`]);
  await sh("git", ["-C", dir, "checkout", "-q", "-b", record.branch]);
  writeFileSync(join(dir, `${name}.txt`), `${name}\n`);
  await sh("git", ["-C", dir, "add", "."]);
  await sh("git", ["-C", dir, "-c", "user.name=a", "-c", "user.email=a@example.test", "commit", "-q", "-m", `work of ${name}`]);
  const env = { ...runGithubEnv({ channel, key: runKeyFor(BEARER, record), host: HOST, repo: REPO }) };
  return {
    dir, env,
    git: (args, extra = {}) => sh("git", ["-c", "credential.helper=", "-c", `credential.helper=!sh ${HELPER}`, "-c", "user.name=a", "-c", "user.email=a@example.test", ...args], { cwd: dir, ...extra, env: { ...env, ...extra.env } }),
    sh: (command, args, extra = {}) => sh(command, args, { cwd: dir, ...extra, env: { PATH: process.env.PATH, ...env, ...extra.env } }),
  };
}

const pushes = () => upstream.requests.filter((r) => r.method === "POST" && r.path.endsWith("/git-receive-pack"));
const refused = (out) => assert.notEqual(out.status, 0, `${out.stdout}${out.stderr}`);

test("the run's own branch pushes through the channel with a token the agent never saw, and a fetch works with the read-only one", async () => {
  const a = await agent("own");
  const pushed = await a.git(["push", "origin", "HEAD"]);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.ok("refs/heads/dispatch/task-a" in upstream.branches(), "the branch is on GitHub");
  const sent = upstream.requests.filter((r) => r.rights === "write" && r.path.endsWith("receive-pack") || r.service === "git-receive-pack");
  assert.ok(sent.length >= 2, "the advertisement and the pack");
  assert.ok(sent.every((r) => r.token.startsWith("ghs_narrow_")), "what reached GitHub carried the run's write token");
  assert.deepEqual(pushes().at(-1).commands.map((c) => c.ref), ["refs/heads/dispatch/task-a"]);
  const everything = JSON.stringify(a.env) + readFileSync(join(a.dir, ".git", "config"), "utf8") + pushed.stdout + pushed.stderr;
  assert.equal(/ghs_/.test(everything), false, "no token is in the agent's environment, its git configuration or what git said");
  const fetched = await a.git(["fetch", "origin"]);
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.equal(upstream.requests.filter((r) => r.service === "git-upload-pack").every((r) => r.token.startsWith("ghs_read_")), true, "a fetch carries the read-only token");
  const listed = await a.git(["ls-remote", "origin"]);
  assert.match(listed.stdout, /refs\/heads\/main/);
  // a pack larger than git's post buffer is sent in chunks and goes through the same way
  const big = join(a.dir, "big.bin");
  writeFileSync(big, Buffer.from(Array.from({ length: 3 * 1024 * 1024 }, () => Math.floor(Math.random() * 256))));
  await a.git(["add", "big.bin"]);
  await a.git(["commit", "-q", "-m", "big"]);
  const bigPush = await a.git(["push", "origin", "HEAD"]);
  assert.equal(bigPush.status, 0, bigPush.stderr);
  assert.equal(upstream.branches()["refs/heads/dispatch/task-a"], (await a.git(["rev-parse", "HEAD"])).stdout.trim());
});

test("a push to main fails whichever way git is started: by hand, from a script the agent wrote, through an alias, with `git -c`, by another address of the repository, with --force, --all or --mirror", async () => {
  const a = await agent("bypass");
  const mainBefore = upstream.branches()["refs/heads/main"];
  const before = pushes().length;
  const attempts = {
    "by hand": ["push", "origin", "HEAD:refs/heads/main"],
    "a branch that is not the run's": ["push", "origin", "HEAD:refs/heads/dispatch/another-run"],
    "force": ["push", "--force", "origin", "HEAD:main"],
    "a delete of the run's own branch": ["push", "origin", ":dispatch/task-a"],
    "a tag": ["push", "origin", "HEAD:refs/tags/v1"],
    "git -c pushing a refspec": ["-c", "remote.origin.push=HEAD:refs/heads/main", "push", "origin"],
    "another address of the same repository": ["push", `https://${HOST}/${REPO}.git`, "HEAD:main"],
    "its address without .git": ["push", `https://${HOST}/${REPO}`, "HEAD:main"],
  };
  for (const [what, args] of Object.entries(attempts)) {
    const out = await a.git(args);
    refused(out);
    assert.match(out.stderr, /remote rejected|refused by this assignment's channel|denied/i, `${what}: ${out.stderr}`);
  }
  // a script the agent writes and runs
  writeFileSync(join(a.dir, "ship.sh"), `#!/bin/sh\ngit -c credential.helper= -c 'credential.helper=!sh ${HELPER}' push origin HEAD:refs/heads/main\n`);
  chmodSync(join(a.dir, "ship.sh"), 0o755);
  const viaScript = await a.sh("sh", ["./ship.sh"]);
  refused(viaScript);
  assert.match(viaScript.stderr, /refused by this assignment's channel/);
  // an alias
  await a.git(["config", "alias.ship", "!git -c credential.helper= -c 'credential.helper=!sh " + HELPER + "' push origin HEAD:refs/heads/main"]);
  const alias = await a.git(["ship"]);
  refused(alias);
  assert.match(alias.stderr, /refused by this assignment's channel/);
  // --all and --mirror name every branch, main among them
  await a.git(["checkout", "-q", "-b", "main", "origin/main"]);
  writeFileSync(join(a.dir, "main-change.txt"), "x\n");
  await a.git(["add", "."]);
  await a.git(["commit", "-q", "-m", "main moves"]);
  for (const flag of ["--all", "--mirror"]) refused(await a.git(["push", flag, "origin"]));
  assert.equal(upstream.branches()["refs/heads/main"], mainBefore, "main is where it was");
  const reached = pushes().slice(before);
  assert.deepEqual(reached.filter((r) => r.commands.some((c) => c.ref !== "refs/heads/dispatch/task-a")), [], "no push of another ref reached GitHub");
  assert.ok(logged.some((line) => /PUSH REFUSED task-a: refs\/heads\/main/.test(line)), "and each refusal is in the service's log");
});

test("the token an agent can reach cannot push: used directly against GitHub it is refused there, the run's key is no token at all, and the same address without the channel has no credential", async () => {
  const a = await agent("direct");
  const mainAtStart = upstream.branches()["refs/heads/main"];
  const got = await fetch(`${channel}/github-token`, { headers: { authorization: `Bearer ${KEY()}` } });
  const reachable = await got.text();
  assert.match(reachable, /^ghs_read_/, "the token the route gives is the read-only one");
  const before = upstream.requests.length;
  const direct = await a.sh("git", ["push", `http://x-access-token:${reachable}@${new URL(upstream.url).host}/${REPO}.git`, "HEAD:refs/heads/main"], { env: { GIT_CONFIG_COUNT: "0" } });
  refused(direct);
  const seen = upstream.requests.slice(before);
  assert.ok(seen.some((r) => r.rights === "read" && r.service === "git-receive-pack" && r.status === 403), "GitHub refused the read token's push");
  assert.equal(seen.some((r) => r.service === "git-receive-pack" && r.status === 200), false, "no advertisement for a push, no pack");
  assert.equal(pushes().filter((r) => r.token === reachable).length, 0);
  const withKey = await a.sh("git", ["push", `http://x-access-token:${KEY()}@${new URL(upstream.url).host}/${REPO}.git`, "HEAD:refs/heads/main"], { env: { GIT_CONFIG_COUNT: "0" } });
  refused(withKey);
  assert.equal(upstream.requests.at(-1).rights, null, "the run's key is not a token of GitHub's");
  assert.equal(upstream.branches()["refs/heads/main"], mainAtStart, "main is where it was");
  // without the channel's address (git's configuration removed from the environment) the image's helper gives GitHub's host nothing, so a push to it has no credential
  const asked = await a.sh("sh", ["-c", `printf 'protocol=https\\nhost=${HOST}\\n\\n' | sh ${HELPER} get`], { env: { GIT_CONFIG_COUNT: "0" } });
  assert.equal(asked.stdout, "");
});

test("a request made by hand to the channel is judged like git's: no key, a wrong key, another run's key, another repository, a push of main in raw pkt-lines", async () => {
  records.set("task-b", run("task-b"));
  records.set("task-old", run("task-old", { state: "done" }));
  const call = (path, { method = "GET", key, body } = {}) => new Promise((resolve, reject) => {
    const url = new URL(`${channel}/git/${path}`);
    const req = httpRequest(url, { method, headers: { ...(key === undefined ? {} : { authorization: `Basic ${Buffer.from(`run:${key}`).toString("base64")}` }), ...(body === undefined ? {} : { "content-type": "application/x-git-receive-pack-request" }) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
  const info = `${REPO}.git/info/refs?service=git-receive-pack`;
  const before = upstream.requests.length;
  const none = await call(info);
  assert.equal(none.status, 401);
  assert.match(String(none.headers["www-authenticate"]), /^Basic/, "the challenge is what makes git ask its credential helper");
  assert.equal((await call(info, { key: "wrong" })).status, 401);
  assert.equal((await call(info, { key: runKeyFor(BEARER, records.get("task-b")) })).status, 401, "another run's key");
  assert.equal((await call(info, { key: BEARER })).status, 401, "the dispatch bearer opens nothing here");
  assert.equal((await call(`${REPO}.git/info/refs?service=git-receive-pack`.replace("task-a", "x"), { key: runKeyFor(BEARER, records.get("task-old")) })).status, 401);
  assert.equal((await call("acme/other.git/info/refs?service=git-receive-pack", { key: KEY() })).status, 403, "only the run's own repository is served");
  assert.equal((await call(`${REPO}.git/info/refs?service=git-bogus-pack`, { key: KEY() })).status, 405);
  assert.equal((await call(`${REPO}.git/HEAD`, { key: KEY() })).status, 404, "nothing of the dumb protocol");
  assert.equal(upstream.requests.length, before, "none of that reached GitHub");
  // a finished run is told so, and the key is useless
  const finished = await new Promise((resolve, reject) => {
    const req = httpRequest(`${channel.replace("task-a", "task-old")}/git/${info}`, { headers: { authorization: `Basic ${Buffer.from(`run:${runKeyFor(BEARER, records.get("task-old"))}`).toString("base64")}` } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(finished, 410);
  // a push of main in raw pkt-lines, which no git client is needed for: refused with git's own report, before GitHub is reached
  const body = Buffer.concat([Buffer.from(pktOf(`${ZERO} ${SHA} refs/heads/main\0 report-status side-band-64k\n`)), Buffer.from("0000"), Buffer.from("PACK-not-a-pack")]);
  const raw = await call(`${REPO}.git/git-receive-pack`, { method: "POST", key: KEY(), body });
  assert.equal(raw.status, 200);
  assert.match(raw.body.toString("latin1"), /ng refs\/heads\/main /);
  assert.equal(upstream.requests.length, before, "and GitHub never saw it");
  // without the sideband, or any report: a plain refusal
  const plain = await call(`${REPO}.git/git-receive-pack`, { method: "POST", key: KEY(), body: Buffer.concat([Buffer.from(pktOf(`${ZERO} ${SHA} refs/heads/main\0\n`)), Buffer.from("0000")]) });
  assert.equal(plain.status, 403);
  assert.equal((await call(`${REPO}.git/git-receive-pack`, { method: "POST", key: KEY(), body: Buffer.from("garbage") })).status, 400);
  assert.equal(upstream.requests.length, before);
});

test("the run's token is made again for a run that goes on past the hour: the bridge asks Settings for the write token once and holds it", async () => {
  const writes = fake.requests.filter((r) => r.path === "/v1/github/run-token" && r.body.access === "write");
  const reads = fake.requests.filter((r) => r.path === "/v1/github/run-token" && r.body.access === "read");
  assert.ok(writes.length >= 1 && reads.length >= 1, "both kinds were asked for, each as what it is");
  assert.ok(writes.length <= 2, "and held, not asked for again at every request");
  assert.ok(fake.requests.every((r) => r.body.access === "read" || r.body.access === "write" || r.path !== "/v1/github/run-token"), "a token request always names its access");
});
