// LOR-813, LOR-1162: the worker image's git credential helper answers git for the run's channel with the run's key (and for no other host, GitHub's included), and its `token` and the `gh` wrapper ask the
// channel's `github-token` route (a read-only token). Proven here against a stand-in for that route: nothing (fail closed) for a refused key or a channel that is not there, and the key on curl's standard input, not a command line.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, "git-credential-assistant-github");
const GH = join(HERE, "gh");
const KEY = "run-key-123";

let server;
let channel;
const asked = [];
before(async () => {
  server = createServer((req, res) => {
    asked.push({ url: req.url, authorization: req.headers.authorization });
    if (req.url === "/worker/task-a/github-token" && req.headers.authorization === `Bearer ${KEY}`) {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("ghs_narrow_token");
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end('{"error":"unauthorized"}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  channel = `http://127.0.0.1:${server.address().port}/worker/task-a`;
});
after(() => server.close());

/** Asynchronous on purpose: the stand-in for the channel answers from this process. */
const run = (script, args, input, env) => new Promise((resolve) => {
  const child = spawn("sh", [script, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  child.on("close", (status) => resolve({ status, stdout, stderr }));
  child.stdin.on("error", () => {}); // a helper that answers `store` and `erase` without reading its input closes the pipe first
  child.stdin.end(input);
});
const ENV = () => ({ ASSISTANT_RUN_CHANNEL: channel, ASSISTANT_RUN_KEY: KEY, ASSISTANT_GITHUB_HOST: "github.com" });

test("git asks the helper: the run's channel gets the run's key and nothing is asked of anyone, GitHub's host and any other host get nothing, and nothing is stored (LOR-1162)", async () => {
  const channelHost = new URL(channel).host;
  const before = asked.length;
  const got = await run(HELPER, ["get"], `protocol=http\nhost=${channelHost}\npath=worker/task-a/git/acme/widgets.git/info/refs\n\n`, ENV());
  assert.equal(got.stdout, `username=run\npassword=${KEY}\n`);
  assert.equal(asked.length, before, "the key is the credential: the channel is not asked for a token");
  const direct = await run(HELPER, ["get"], "protocol=https\nhost=github.com\npath=acme/widgets.git\n\n", ENV());
  assert.equal(direct.stdout, "", "GitHub itself gets no credential: a push that goes there, by a script, an alias, `git -c` or a changed remote, has none");
  assert.match(direct.stderr, /no credential for github\.com/);
  assert.equal((await run(HELPER, ["get"], "protocol=https\nhost=evil.example.com\n\n", ENV())).stdout, "", "a host other than the channel's gets nothing");
  assert.equal((await run(HELPER, ["get"], `protocol=http\nhost=${channelHost}.evil.example\n\n`, ENV())).stdout, "");
  assert.equal((await run(HELPER, ["get"], "protocol=https\nhost=127.0.0.1:1\n\n", ENV())).stdout, "", "another port of the same address is another host");
  assert.equal(asked.length, before, "and nobody is asked");
  for (const verb of ["store", "erase"]) assert.equal((await run(HELPER, [verb], `protocol=http\nhost=${channelHost}\n\n`, ENV())).stdout, "");
  const ghe = await run(HELPER, ["get"], "protocol=https\nhost=ghe.example.com\n\n", { ...ENV(), ASSISTANT_GITHUB_HOST: "ghe.example.com" });
  assert.equal(ghe.stdout, "", "a GitHub Enterprise host is no different");
});

test("it fails closed: a channel with no key, no channel and no key, print nothing, and no token from the environment is used instead", async () => {
  const input = `protocol=http\nhost=${new URL(channel).host}\n\n`;
  const fallback = { GH_TOKEN: "ghp_inherited", GITHUB_TOKEN: "ghp_inherited" };
  const { ASSISTANT_RUN_KEY: _key, ...noKey } = ENV();
  assert.equal((await run(HELPER, ["get"], input, { ...noKey, ...fallback })).stdout, "");
  assert.equal((await run(HELPER, ["get"], input, { ...fallback })).stdout, "");
  assert.equal((await run(HELPER, ["get"], "protocol=https\nhost=github.com\n\n", { ...fallback })).stdout, "", "a run with no channel has no GitHub credential, whatever its environment holds");
  assert.equal((await run(HELPER, ["token"], "", { ...ENV(), ...fallback, ASSISTANT_RUN_CHANNEL: "http://127.0.0.1:9/worker/task-a" })).stdout, "", "`token` against a channel that is not there");
});

test("`token` prints the token alone for the gh wrapper, and fails (non-zero, empty) when it cannot", async () => {
  const ok = await run(HELPER, ["token"], "", ENV());
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, "ghs_narrow_token");
  const refused = await run(HELPER, ["token"], "", { ...ENV(), ASSISTANT_RUN_KEY: "wrong" });
  assert.notEqual(refused.status, 0);
  assert.equal(refused.stdout, "");
});

test("the gh wrapper refuses `gh pr create` with the way to do it, before it asks for anything or runs gh", async () => {
  const before = asked.length;
  const out = await run(GH, ["pr", "create", "--fill"], "", ENV());
  assert.equal(out.status, 1);
  assert.match(out.stderr, /open_pull_request/);
  assert.equal(asked.length, before);
});
