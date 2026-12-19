// The supervisor that runs each person's own telegram-mcp inside the telegram-mcp image. It is Python and runs in that image, so this runs it with the box's own python3 and a stand-in for
// upstream's `main.py` (a small HTTP server that records what it was started with): the plan, then the supervisor itself (an account's process is started by the first connection and only for an
// account that is signed in, stopped when it is idle, stopped when the account is signed in again or leaves the file, and never given a bearer of the gate).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { needsBinary } from "../../deploy/test-sandbox/prerequisites.mjs";
import { freePort } from "../../guard/free-port.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const skip = needsBinary("python3");

function fixture(t, accounts) {
  const root = mkdtempSync(join(tmpdir(), "telegram-accounts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const app = join(root, "app");
  mkdirSync(data, { recursive: true });
  mkdirSync(app, { recursive: true });
  // The stand-in for `main.py`: it writes what it was given to `<session>.started.<n>` and answers every GET with that, on the host and port it was told.
  writeFileSync(join(app, "main.py"), [
    "import json, os, time",
    "from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer",
    "keep = {k: v for k, v in os.environ.items() if k.startswith(('MCP_', 'TELEGRAM_'))}",
    "keep['pid'] = os.getpid()",
    "with open(os.environ['TELEGRAM_SESSION_NAME'] + '.started.' + str(time.time_ns()), 'w') as f: json.dump(keep, f)",
    "class H(BaseHTTPRequestHandler):",
    "    protocol_version = 'HTTP/1.1'",
    "    def do_GET(self):",
    "        body = json.dumps({**keep, 'path': self.path}).encode()",
    "        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)",
    "    def log_message(self, *a): pass",
    "ThreadingHTTPServer((os.environ['MCP_HOST'], int(os.environ['MCP_PORT'])), H).serve_forever()",
  ].join("\n"));
  const config = join(root, "accounts.json");
  const write = (list) => writeFileSync(config, JSON.stringify({ dataDir: data, accounts: list }));
  write(accounts);
  return { root, data, app, config, write };
}

const run = (config, args = []) => spawnSync("python3", [join(HERE, "accounts.py"), "--config", config, ...args], { encoding: "utf8" });
const started = (data, account) => (existsSync(join(data, account)) ? readdirSync(join(data, account)).filter((f) => f.includes(".started.")) : []);
const given = (data, account, n = 0) => JSON.parse(readFileSync(join(data, account, started(data, account).sort()[n]), "utf8"));
const until = async (ok, what, ms = 20000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`gave up: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const get = (port, path = "/mcp") =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, agent: false, headers: { connection: "close" }, timeout: 30000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end();
  });
// What a socket the test holds open has been sent so far. The stand-in writes the head of its answer and then its body, and they reach the socket as one chunk or as two (as two when the machine is
// busy): the first `data` event is not the answer, so every chunk is kept and `answered` waits for the whole of it.
const collect = (socket) => {
  const got = { bytes: Buffer.alloc(0) };
  socket.on("data", (chunk) => (got.bytes = Buffer.concat([got.bytes, chunk])));
  return got;
};
const bodyOf = (got) => {
  const end = got.bytes.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const length = Number(/^content-length: *(\d+)/im.exec(got.bytes.subarray(0, end).toString("latin1"))?.[1]);
  return got.bytes.length >= end + 4 + length ? got.bytes.subarray(end + 4, end + 4 + length).toString("utf8") : null;
};
const answered = async (got) => {
  await until(() => bodyOf(got) !== null, "the whole answer arrives on the open connection");
  return bodyOf(got);
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const signIn = (data, account) => {
  mkdirSync(join(data, account), { recursive: true });
  writeFileSync(join(data, account, "telegram.session"), "");
};
const touch = (file, ahead) => utimesSync(file, new Date(Date.now() + ahead), new Date(Date.now() + ahead));

async function supervise(t, f, env = {}) {
  const child = spawn("python3", [join(HERE, "accounts.py"), "--config", f.config], {
    env: { ...process.env, TELEGRAM_MCP_APP_DIR: f.app, TELEGRAM_API_ID: "12345", TELEGRAM_ACCOUNT_IDLE_SECONDS: "1.5", TELEGRAM_ACCOUNT_START_TIMEOUT: "30", TELEGRAM_MCP_TOKEN_SAM: "gate-bearer-of-sam", TELEGRAM_MCP_USER_TOKEN_SAM: "second-bearer-of-sam", ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const log = { text: "" };
  child.stderr.on("data", (chunk) => (log.text += chunk));
  t.after(async () => {
    child.kill("SIGTERM");
    await once(child, "exit");
  });
  const accounts = JSON.parse(readFileSync(f.config, "utf8")).accounts.length;
  await until(() => (log.text.match(/listening on 0\.0\.0\.0:\d+/g) ?? []).length >= accounts, "the supervisor listens on every account's port");
  return { child, log };
}


test("each account is its own process on its own port and its own directory of the volume, and no key of the gate is in what is printed", { skip }, (t) => {
  const { config, data } = fixture(t, [
    { account: "sam", port: 8801, expectedUsername: "sam_tg" },
    { account: "ann", port: 8802, expectedUsername: null },
  ]);
  const r = run(config, ["--plan"]);
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.deepEqual(plan.map((p) => [p.account, p.port]), [["sam", 8801], ["ann", 8802]]);
  assert.equal(plan[0].env.TELEGRAM_SESSION_NAME, join(data, "sam", "telegram"));
  assert.equal(plan[1].env.TELEGRAM_SESSION_NAME, join(data, "ann", "telegram"), "a login each: one person's process can never answer with another's");
  assert.equal(plan[0].env.TELEGRAM_ALIASES_FILE, join(data, "sam", "aliases.json"));
  assert.equal(plan[0].env.TELEGRAM_TRANSCRIPT_CACHE_DIR, join(data, "sam", "transcripts"));
  assert.equal(plan[0].env.TELEGRAM_EXPECTED_USERNAME, "sam_tg");
  assert.equal(plan[1].env.TELEGRAM_EXPECTED_USERNAME, undefined);
  assert.ok(!/TOKEN/.test(r.stdout));
});

test("two accounts on one port, or one account twice, are refused before anything starts", { skip }, (t) => {
  assert.match(run(fixture(t, [{ account: "a", port: 8801 }, { account: "b", port: 8801 }]).config, ["--plan"]).stderr, /port 8801 is used by two accounts/);
  assert.match(run(fixture(t, [{ account: "a", port: 8801 }, { account: "a", port: 8802 }]).config, ["--plan"]).stderr, /account a is listed twice/);
});

test("no process exists before the first connection; it is started by the first one, answered through the proxy, stopped when idle and started again by the next; the gate's bearers never reach it", { skip }, async (t) => {
  const [sam, ann] = [await freePort(), await freePort()];
  const f = fixture(t, [{ account: "sam", port: sam }, { account: "ann", port: ann }]);
  signIn(f.data, "sam");
  const { log } = await supervise(t, f);
  await sleep(500);
  assert.deepEqual(started(f.data, "sam"), [], "a signed-in account has no process until it is called");

  net.connect(sam, "127.0.0.1").on("error", () => {}).end();
  await sleep(300);
  assert.deepEqual(started(f.data, "sam"), [], "a bare connection (the container's check) starts nothing");

  const answer = await get(sam);
  assert.equal(answer.status, 200);
  const body = JSON.parse(answer.body);
  assert.equal(body.path, "/mcp");
  assert.equal(started(f.data, "sam").length, 1);
  assert.equal(body.MCP_HOST, "127.0.0.1");
  assert.notEqual(body.MCP_PORT, String(sam), "the process listens on a port of its own; the account's is the supervisor's");
  assert.equal(body.TELEGRAM_API_ID, "12345", "the installation's application is shared");
  assert.equal(body.TELEGRAM_SESSION_NAME, join(f.data, "sam", "telegram"));
  assert.ok(!Object.keys(body).some((k) => /TOKEN|ACCOUNT_/.test(k)), "no bearer of the gate and no setting of the supervisor in the process of an account");

  await until(() => !alive(body.pid), "the idle process is stopped");
  assert.match(log.text, /sam: stopping \(idle for 1\.5s\)/);
  const again = JSON.parse((await get(sam)).body);
  assert.notEqual(again.pid, body.pid, "a connection after that starts it again");
  assert.equal(started(f.data, "sam").length, 2);

  // An account that is not signed in has nothing to run: the request is refused and starts nothing.
  const refused = await get(ann);
  assert.equal(refused.status, 503);
  assert.match(refused.body, /ann is not signed in/);
  assert.deepEqual(started(f.data, "ann"), []);
});

test("a connection that stays open keeps the process up until it closes", { skip }, async (t) => {
  const [sam, ann] = [await freePort(), await freePort()];
  const f = fixture(t, [{ account: "sam", port: sam }, { account: "ann", port: ann }]);
  signIn(f.data, "sam");
  signIn(f.data, "ann");
  const { log } = await supervise(t, f);
  const socket = net.connect(sam, "127.0.0.1");
  socket.on("error", () => {});
  const got = collect(socket);
  socket.write(`GET /mcp HTTP/1.1\r\nHost: x\r\n\r\n`);
  const { pid } = JSON.parse(await answered(got));
  // Ann is called after sam's connection was made and nothing holds hers: her process being stopped for idleness proves the supervisor has gone round after sam's idle period (1.5 s) ran out, and
  // sam's is still up. That is the state to wait for; a fixed pause only hopes the supervisor ran in it.
  const other = JSON.parse((await get(ann)).body);
  await until(() => !alive(other.pid), "ann's idle process is stopped");
  assert.match(log.text, /ann: stopping \(idle for 1\.5s\)/);
  assert.ok(alive(pid), "held by the open connection");
  socket.destroy();
  await until(() => !alive(pid), "stopped once the connection is gone");
});

test("a process that dies is not kept in mind: the next connection starts one, and a start that fails is answered 503 and tried again", { skip }, async (t) => {
  const port = await freePort();
  const f = fixture(t, [{ account: "sam", port }]);
  signIn(f.data, "sam");
  const main = readFileSync(join(f.app, "main.py"), "utf8");
  writeFileSync(join(f.app, "main.py"), "import sys\nsys.exit(3)\n");
  const { log } = await supervise(t, f);
  const failed = await get(port);
  assert.equal(failed.status, 503);
  assert.match(failed.body, /exited with 3/);
  writeFileSync(join(f.app, "main.py"), main);
  assert.equal((await get(port)).status, 200, "the next connection tries again");
  assert.match(log.text, /sam: not started/);
});

test("an account signed in again has its running process stopped, and the next connection starts it on the new session; an account that leaves the file closes its port", { skip }, async (t) => {
  const [sam, ann] = [await freePort(), await freePort()];
  const f = fixture(t, [{ account: "sam", port: sam }, { account: "ann", port: ann }]);
  signIn(f.data, "sam");
  signIn(f.data, "ann");
  const { log } = await supervise(t, f, { TELEGRAM_ACCOUNT_IDLE_SECONDS: "0" });
  const first = JSON.parse((await get(sam)).body);
  const other = JSON.parse((await get(ann)).body);
  await sleep(2500);
  assert.ok(alive(first.pid), "an idle period of 0 never stops it");

  writeFileSync(join(f.data, "sam", "linked.json"), "{}");
  touch(join(f.data, "sam", "linked.json"), 5000);
  await until(() => !alive(first.pid), "sam's process is stopped when she signs in again");
  assert.ok(alive(other.pid), "ann's is not touched");
  const second = JSON.parse((await get(sam)).body);
  assert.notEqual(second.pid, first.pid);
  assert.equal(started(f.data, "sam").length, 2);

  f.write([{ account: "sam", port: sam }]);
  touch(f.config, 5000);
  await until(() => !alive(other.pid), "ann's process is stopped when her account leaves the file");
  await assert.rejects(get(ann), /ECONNREFUSED/, "and nothing listens on her port any more");
  assert.match(log.text, /ann: stopping, its entry changed/);
  assert.ok(alive(second.pid), "sam's is not touched");
});

test("two accounts called at the same moment are given different ports, and each request reaches its own account's process", { skip }, async (t) => {
  const ports = [await freePort(), await freePort(), await freePort()];
  const names = ["sam", "ann", "joe"];
  const f = fixture(t, names.map((account, i) => ({ account, port: ports[i] })));
  for (const name of names) signIn(f.data, name);
  await supervise(t, f);
  const answers = await Promise.all(ports.map((port) => get(port)));
  const bodies = answers.map((a) => JSON.parse(a.body));
  assert.deepEqual(bodies.map((b) => b.TELEGRAM_SESSION_NAME), names.map((name) => join(f.data, name, "telegram")), "each port answers with its own account's process");
  assert.equal(new Set(bodies.map((b) => b.MCP_PORT)).size, 3, "no two processes were given one port");
});

test("the container's healthcheck passes with every signed-in account idle, and wakes none", { skip }, async (t) => {
  const [sam, ann] = [await freePort(), await freePort()];
  const f = fixture(t, [{ account: "sam", port: sam }, { account: "ann", port: ann }]);
  signIn(f.data, "sam");
  await supervise(t, f);
  const r = spawnSync("python3", [join(HERE, "healthcheck.py"), f.config], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(started(f.data, "sam"), []);
});

test("the container's healthcheck passes with nobody signed in and fails for a signed-in account whose process does not answer", { skip }, (t) => {
  const { data, config } = fixture(t, [{ account: "sam", port: 8801 }]);
  const check = () => spawnSync("python3", [join(HERE, "healthcheck.py"), config], { encoding: "utf8" });
  assert.equal(check().status, 0, "a fresh install is healthy");
  mkdirSync(join(data, "sam"), { recursive: true });
  writeFileSync(join(data, "sam", "telegram.session"), "");
  const r = check();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /sam does not answer on port 8801/);
});
