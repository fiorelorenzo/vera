// The supervisor and the guard that run the hosted Google accounts inside the Google Workspace image. They are Python and run in that image, so this runs them
// with the box's own python3 for the parts that need nothing of the image (the plan of what is started, the client file, the sibling lookup of a refusal);
// the whole path through the real image is the Docker-in-Docker proof in docs/servers/gws.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { needs, needsBinary } from "../../deploy/test-sandbox/prerequisites.mjs";
import { freePort } from "../../guard/free-port.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const skip = needsBinary("python3");
// An account's process listens on 127.0.0.2 beside the supervisor's own 127.0.0.1 (Linux: the whole of 127/8 is the loopback).
const skipLazy = skip || needs("a second loopback address (127.0.0.2)", () => spawnSync("python3", ["-c", "import socket; socket.socket().bind(('127.0.0.2', 0))"]).status === 0);

const run = (code, env = {}) => spawnSync("python3", ["-c", `import sys, json; sys.path.insert(0, ${JSON.stringify(HERE)})\n${code}`], { encoding: "utf8", env: { ...process.env, ...env } });

function fixture(t, accounts, clients = {}) {
  const root = mkdtempSync(join(tmpdir(), "gws-accounts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "creds", "t1"), { recursive: true });
  for (const [file, body] of Object.entries(clients)) writeFileSync(join(root, "creds", "t1", file), JSON.stringify(body));
  const config = { tenant: "t1", tools: ["gmail", "drive"], credentialsDir: join(root, "creds"), storeDir: join(root, "store"), accounts };
  writeFileSync(join(root, "accounts.json"), JSON.stringify(config));
  return { root, config: join(root, "accounts.json") };
}

test("each account is its own process on its own port, store and pin, and the OAuth client is in none of what is printed", { skip }, (t) => {
  const { config } = fixture(t, [
    { name: "gws-personal", port: 8771, clientFile: "a.json", email: null },
    { name: "gws-work", port: 8772, clientFile: "b.json", email: "work@example.test" },
  ], { "a.json": { installed: { client_id: "id-a", client_secret: "secret-a" } } });
  const r = spawnSync("python3", [join(HERE, "accounts.py"), "--config", config, "--plan"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!/secret-a|id-a/.test(r.stdout));
  const plan = JSON.parse(r.stdout);
  assert.deepEqual(plan.map((p) => [p.name, p.port]), [["gws-personal", 8771], ["gws-work", 8772]]);
  assert.equal(plan[0].env.WORKSPACE_MCP_PORT, "8771");
  assert.equal(plan[0].env.WORKSPACE_MCP_HOST, "127.0.0.1");
  assert.match(plan[0].env.WORKSPACE_MCP_CREDENTIALS_DIR, /store\/gws-personal\/credentials$/);
  assert.match(plan[1].env.WORKSPACE_MCP_CREDENTIALS_DIR, /store\/gws-work\/credentials$/, "a store each: one can never answer for the other");
  assert.equal(plan[0].env.GWS_GUARD_PINNED_EMAIL, undefined, "pinned by the sign-in its store already holds");
  assert.equal(plan[1].env.GWS_GUARD_PINNED_EMAIL, "work@example.test", "pinned before its first consent");
  assert.equal(plan[0].env.GWS_GUARD_MOUNT_NAME, "gws-personal");
  assert.ok(plan[0].argv.includes("streamable-http") && plan[0].argv.includes("gmail"));
});

test("two accounts on one port are refused before anything starts", { skip }, (t) => {
  const { config } = fixture(t, [{ name: "a", port: 8771, clientFile: "a.json" }, { name: "b", port: 8771, clientFile: "b.json" }]);
  const r = spawnSync("python3", [join(HERE, "accounts.py"), "--config", config, "--plan"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /port 8771 is used by two accounts/);
});

test("an OAuth client file that is missing, not JSON or of no known kind is named; `installed` and `web` both read", { skip }, (t) => {
  const { root } = fixture(t, [], { "ok-installed.json": { installed: { client_id: "i", client_secret: "s" } }, "ok-web.json": { web: { client_id: "w", client_secret: "z" } }, "other.json": { service_account: {} }, "no-secret.json": { web: { client_id: "w" } } });
  writeFileSync(join(root, "creds", "t1", "broken.json"), "{");
  const read = (file) => run(`from pathlib import Path; import accounts\ntry:\n  print(json.dumps(accounts.read_client(Path(${JSON.stringify(join(root, "creds", "t1", file))}))))\nexcept accounts.ConfigError as e:\n  print('ERR', e)`).stdout.trim();
  assert.equal(read("ok-installed.json"), '["i", "s"]');
  assert.equal(read("ok-web.json"), '["w", "z"]');
  assert.match(read("missing.json"), /ERR the OAuth client file missing\.json is not in the credentials/);
  assert.match(read("broken.json"), /ERR .*not readable JSON/);
  assert.match(read("other.json"), /ERR .*neither 'installed' nor 'web'/);
  assert.match(read("no-secret.json"), /ERR .*has no client_secret/);
});

test("a refusal names the sibling account that already holds the address, and none when no server of the install does", { skip }, (t) => {
  const { root } = fixture(t, []);
  for (const [account, email] of [["gws-personal", "me@example.test"], ["gws-work", "work%40example.test"]]) {
    mkdirSync(join(root, "store", account, "credentials"), { recursive: true });
    writeFileSync(join(root, "store", account, "credentials", `${email}.json`), "{}");
  }
  const owner = (email) => run(`import guard; print(guard._mount_owning(${JSON.stringify(email)}))`, { GWS_GUARD_SIBLING_ROOT: join(root, "store") }).stdout.trim();
  assert.equal(owner("ME@example.test"), "gws-personal", "case does not matter");
  assert.equal(owner("work@example.test"), "gws-work", "a percent-encoded file name is the address");
  assert.equal(owner("stranger@example.test"), "None");
});

test("an explicit pin wins over the store, so an account is pinned before its first consent", { skip }, () => {
  const r = run("import guard; print(guard._detect_pinned_email())", { GWS_GUARD_PINNED_EMAIL: "  Pinned@Example.test " });
  assert.equal(r.stdout.trim(), "pinned@example.test");
});

// The consent callback of the Google server stores whatever Google hands over under the address Google reports. The stand-in below is that store (a directory of `<address>.json`).
const STORE_STAND_IN = `
import json, os, sys, types
from pathlib import Path

class LocalDirectoryCredentialStore:
    def __init__(self, base):
        self.base = Path(base)
    def store_credential(self, user_email, credentials):
        self.base.mkdir(parents=True, exist_ok=True)
        (self.base / (user_email + ".json")).write_text(json.dumps(credentials))
        return True

_store = LocalDirectoryCredentialStore(os.environ["STAND_IN_STORE"])
auth = types.ModuleType("auth")
module = types.ModuleType("auth.credential_store")
module.get_credential_store = lambda: _store
auth.credential_store = module
sys.modules["auth"] = auth
sys.modules["auth.credential_store"] = module
`;

test("a sign-in as another Google account than the pinned one is not stored, and the refusal never names the account's own server", { skip }, (t) => {
  const { root } = fixture(t, []);
  const store = join(root, "store", "gws-main", "credentials");
  const sibling = join(root, "store", "gws-work", "credentials");
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, "other@example.test.json"), "{}");
  const env = { STAND_IN_STORE: store, GWS_GUARD_SIBLING_ROOT: join(root, "store") };
  const r = run(`${STORE_STAND_IN}
import guard, os
guard._pin_store("main@example.test", "gws-main")
s = __import__("auth.credential_store", fromlist=["x"]).get_credential_store()
refused = s.store_credential("other@example.test", {"refresh_token": "stranger"})
kept = s.store_credential("Main@Example.test", {"refresh_token": "own"})
print(json.dumps({"refused": refused, "kept": kept, "files": sorted(os.listdir(os.environ["STAND_IN_STORE"]))}))`, env);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)), { refused: false, kept: true, files: ["Main@Example.test.json"] }, "the store holds only the pinned account's sign-in");

  // A stray file an older run left in the account's own store is not a sibling: the refusal names the server that really holds the address.
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "other@example.test.json"), "{}");
  writeFileSync(join(store, "lonely@example.test.json"), "{}");
  const owner = (email) => run(`import guard; print(guard._mount_owning(${JSON.stringify(email)}, exclude="gws-main"))`, env).stdout.trim();
  assert.equal(owner("other@example.test"), "gws-work", "the sibling, not gws-main itself");
  assert.equal(owner("lonely@example.test"), "None", "an address only the account's own store holds names no other server");
});

// ---- Starting an account's process on its first call ------------------------------------------------------------------------------------------------------------------------------------------
// The real `accounts.py` and the real `guard.py` run here; what stands in for the image is the package `guard.py` imports (`auth`, whose store holds no account, and `main`, a small HTTP server that
// records that it was started and what it was given).
const STUB_MAIN = `
import json, os, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

def main():
    time.sleep(float(os.environ.get("STUB_START_DELAY", "0")))
    host, port = os.environ["WORKSPACE_MCP_HOST"], int(os.environ["WORKSPACE_MCP_PORT"])
    seen = {"pid": os.getpid(), "bind": host, "port": port, "mount": os.environ.get("GWS_GUARD_MOUNT_NAME"), "hasClient": bool(os.environ.get("GOOGLE_OAUTH_CLIENT_ID")),
            "argv": os.sys.argv[1:], "supervisorSettings": [k for k in os.environ if k.startswith("GWS_ACCOUNT_")]}
    with open(os.path.join(os.environ["STUB_RECORD"], "started.%d" % os.getpid()), "w") as f:
        json.dump(seen, f)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def do_GET(self):
            body = json.dumps({**seen, "path": self.path, "host": self.headers.get("Host")}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *args):
            pass

    ThreadingHTTPServer((host, port), Handler).serve_forever()
`;

function lazyFixture(t, accounts, clients) {
  const f = fixture(t, accounts, clients);
  const stub = join(f.root, "stub");
  const record = join(f.root, "record");
  mkdirSync(join(stub, "auth"), { recursive: true });
  mkdirSync(record, { recursive: true });
  writeFileSync(join(stub, "auth", "__init__.py"), "");
  writeFileSync(join(stub, "auth", "credential_store.py"), "class _S:\n    def list_users(self):\n        return []\ndef get_credential_store():\n    return _S()\n");
  writeFileSync(join(stub, "main.py"), STUB_MAIN);
  const started = () => readdirSync(record).filter((name) => name.startsWith("started.")).map((name) => ({ file: name, ...JSON.parse(readFileSync(join(record, name), "utf8")) }));
  return { ...f, stub, record, started };
}

const CLIENT = { installed: { client_id: "id-lazy", client_secret: "secret-lazy" } };

async function supervise(t, f, env = {}) {
  const child = spawn("python3", [join(HERE, "accounts.py"), "--config", f.config], {
    env: { ...process.env, GWS_APP_DIR: f.stub, STUB_RECORD: f.record, GWS_ACCOUNT_IDLE_SECONDS: "1.5", GWS_ACCOUNT_START_TIMEOUT: "30", ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const log = { text: "" };
  child.stderr.on("data", (chunk) => (log.text += chunk));
  t.after(async () => {
    child.kill("SIGTERM");
    await once(child, "exit");
  });
  await until(() => /listening on 127\.0\.0\.1:\d+/.test(log.text), "the supervisor listens");
  return { child, log };
}

const until = async (ok, what, ms = 20000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) assert.fail(`gave up: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const get = (port, path) =>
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
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("no process exists before the first connection; the first one starts the guard and is answered through the proxy; a probe or a bare connection starts nothing", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json", email: null }], { "a.json": CLIENT });
  await supervise(t, f);

  assert.deepEqual(f.started(), [], "nothing runs before the first call");
  const probe = await get(port, "/health");
  assert.equal(probe.status, 200, "the container's health check passes with the account idle");
  assert.deepEqual(JSON.parse(probe.body), { status: "idle" });
  net.connect(port, "127.0.0.1").on("error", () => {}).end();
  await sleep(500);
  assert.deepEqual(f.started(), [], "a health check and a connection that sends nothing do not wake the account");

  const answer = await get(port, "/mcp");
  assert.equal(answer.status, 200);
  const body = JSON.parse(answer.body);
  assert.equal(body.path, "/mcp");
  assert.equal(body.host, `127.0.0.1:${port}`, "the request reaches the process as the client sent it");
  assert.equal(body.bind, "127.0.0.2", "the process listens beside the supervisor, on the account's own port");
  assert.equal(body.port, port);
  assert.equal(body.mount, "gws-personal", "started through the guard, with the account's own environment");
  assert.equal(body.hasClient, true);
  assert.ok(body.argv.includes("streamable-http") && body.argv.includes("gmail"));
  assert.deepEqual(body.supervisorSettings, [], "the supervisor's own settings are not the process's");
  assert.equal(f.started().length, 1);

  const second = JSON.parse((await get(port, "/mcp")).body);
  assert.equal(second.pid, body.pid, "a second connection while it runs uses the same process");
  const health = JSON.parse((await get(port, "/health")).body);
  assert.equal(health.path, "/health", "once it runs the health check is the process's own answer");
});

test("a process with no connection and no traffic for the idle period is stopped, and the next connection starts it again; a health check keeps nothing alive, an open connection does", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json", email: null }], { "a.json": CLIENT });
  const { log } = await supervise(t, f);

  const first = JSON.parse((await get(port, "/mcp")).body);
  // The container's check every few hundred ms for longer than the idle period: it must not keep the process.
  const probing = setInterval(() => get(port, "/health").catch(() => {}), 300);
  await until(() => !alive(first.pid), "the idle process is stopped");
  clearInterval(probing);
  assert.match(log.text, /gws-personal: stopping \(idle for 1\.5s\)/);

  const again = JSON.parse((await get(port, "/mcp")).body);
  assert.notEqual(again.pid, first.pid, "a connection after that starts it again");
  assert.equal(f.started().length, 2);

  // A connection a client keeps open keeps the process up; closing it starts the idle clock.
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => {});
  socket.write(`GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  await once(socket, "data");
  await sleep(4000);
  assert.ok(alive(again.pid), "an open connection holds the process");
  socket.destroy();
  await until(() => !alive(again.pid), "it is stopped once the connection is gone and the idle period has passed");
});

test("connections that arrive while the process starts wait for the one start; a start that fails is answered 503 and retried by the next connection", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json", email: null }], {});
  const { log } = await supervise(t, f, { STUB_START_DELAY: "1" });

  // The OAuth client file is not there yet: the guard cannot be started.
  const refused = await get(port, "/mcp");
  assert.equal(refused.status, 503);
  assert.match(refused.body, /gws-personal could not be started: .*OAuth client file a\.json/);
  assert.deepEqual(f.started(), []);

  writeFileSync(join(f.root, "creds", "t1", "a.json"), JSON.stringify(CLIENT));
  const answers = await Promise.all([get(port, "/mcp"), get(port, "/mcp"), get(port, "/mcp")]);
  assert.deepEqual(answers.map((a) => a.status), [200, 200, 200], "they were held through the start and then answered");
  assert.equal(new Set(answers.map((a) => JSON.parse(a.body).pid)).size, 1);
  assert.equal(f.started().length, 1, "one start for all of them");
  assert.match(log.text, /gws-personal: not started/);
});

test("a process that never listens is answered 503 once the start timeout passes, and the next connection tries again", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json", email: null }], { "a.json": CLIENT });
  await supervise(t, f, { STUB_START_DELAY: "30", GWS_ACCOUNT_START_TIMEOUT: "1" });
  const first = await get(port, "/mcp");
  assert.equal(first.status, 503);
  assert.match(first.body, /did not listen within 1s/);
  const second = await get(port, "/mcp");
  assert.equal(second.status, 503, "tried again, not remembered as failed");
});

test("one account's connection never starts another's process", { skip: skipLazy }, async (t) => {
  const [a, b] = [await freePort(), await freePort()];
  const f = lazyFixture(t, [{ name: "gws-a", port: a, clientFile: "a.json" }, { name: "gws-b", port: b, clientFile: "a.json" }], { "a.json": CLIENT });
  await supervise(t, f);
  await get(b, "/mcp");
  assert.deepEqual(f.started().map((s) => s.mount), ["gws-b"]);
});

test("the container's health check passes with every account idle and wakes none", { skip: skipLazy }, async (t) => {
  const [a, b] = [await freePort(), await freePort()];
  const f = lazyFixture(t, [{ name: "gws-a", port: a, clientFile: "a.json" }, { name: "gws-b", port: b, clientFile: "a.json" }], { "a.json": CLIENT });
  await supervise(t, f);
  const check = spawnSync("python3", [join(HERE, "healthcheck.py"), f.config], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(f.started(), []);
});

test("the two copies of the lazy listener (here and in the telegram supervisor's directory) are the same file", { skip }, () => {
  assert.equal(readFileSync(join(HERE, "lazyproxy.py"), "utf8"), readFileSync(join(HERE, "..", "telegram", "lazyproxy.py"), "utf8"));
});
