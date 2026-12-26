// The supervisor and the guard that run the hosted Google accounts inside the Google Workspace image. They are Python and run in that image, so this runs them
// with the box's own python3 for the parts that need nothing of the image (the plan of what is started, the client file, the sibling lookup of a refusal);
// the whole path through the real image is the Docker-in-Docker proof in docs/develop/servers/gws.md.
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

test("a thumbnail is read from Google's own https addresses only, asked at the card's size, and left out when too large or refused", { skip }, () => {
  const r = run(`import thumbnail
class R(dict):
    def __init__(self, status, location=None):
        super().__init__({"location": location} if location else {})
        self.status = status
class Http:
    asked = []
    follow_redirects = True
    def __init__(self, status=200, size=3, moved=()): self.status, self.size, self.moved = status, size, dict(moved)
    def request(self, url, method):
        assert not self.follow_redirects, "a redirect the client follows itself is never checked"
        self.asked.append(url)
        if url in self.moved:
            return R(302, self.moved[url]), b""
        return R(self.status), b"x" * self.size
def hops(location):
    Http.asked = []
    return [read("https://drive.google.com/a", moved={"https://drive.google.com/a": location}), Http.asked]
read = lambda link, **kw: (thumbnail.fetch(Http(**kw), link) or b"").decode()
first = {
    "read": read("https://lh3.googleusercontent.com/abc=s220"),
    "others": [read(link) for link in ["http://lh3.googleusercontent.com/a", "https://googleusercontent.com.example.net/a", "https://evil.example/a"]],
    "missing": read("https://drive.google.com/a", status=404),
    "large": read("https://drive.google.com/a", size=thumbnail.MAX_BYTES + 1),
    "asked": Http.asked,
}
print(json.dumps({**first,
    "google": hops("https://lh3.googleusercontent.com/b"),
    "elsewhere": hops("https://evil.example/b"),
    "plain": hops("http://lh3.googleusercontent.com/b"),
    "loop": hops("/a"),
}))`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    read: "xxx",
    others: ["", "", ""],
    missing: "",
    large: "",
    asked: ["https://lh3.googleusercontent.com/abc=s800", "https://drive.google.com/a", "https://drive.google.com/a"],
    google: ["xxx", ["https://drive.google.com/a", "https://lh3.googleusercontent.com/b"]],
    elsewhere: ["", ["https://drive.google.com/a"]],
    plain: ["", ["https://drive.google.com/a"]],
    loop: ["", Array(4).fill("https://drive.google.com/a")],
  });
});

// ---- Starting an account's process on its first call ------------------------------------------------------------------------------------------------------------------------------------------
// The real `accounts.py` and the real `guard.py` run here; what stands in for the image is the package `guard.py` imports (`auth`, whose store holds no account, and `main`, a small HTTP server that
// records that it was started and what it was given).
const STUB_MAIN = `
import json, os, socket, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

def main():
    time.sleep(float(os.environ.get("STUB_START_DELAY", "0")))
    host, port = os.environ["WORKSPACE_MCP_HOST"], int(os.environ["WORKSPACE_MCP_PORT"])
    from core.server import server
    seen = {"pid": os.getpid(), "bind": host, "port": port, "mount": os.environ.get("GWS_GUARD_MOUNT_NAME"), "hasClient": bool(os.environ.get("GOOGLE_OAUTH_CLIENT_ID")),
            "argv": os.sys.argv[1:], "supervisorSettings": [k for k in os.environ if k.startswith("GWS_ACCOUNT_")], "added": server.added}
    # Written aside and renamed: the test polls for the name and must never open a file that is still being written.
    aside = os.path.join(os.environ["STUB_RECORD"], "writing.%d" % os.getpid())
    with open(aside, "w") as f:
        json.dump(seen, f)
    os.rename(aside, os.path.join(os.environ["STUB_RECORD"], "started.%d" % os.getpid()))

    sessions, ready = set(), set()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def send(self, status, body=b"", headers=()):
            self.send_response(status)
            for k, v in headers:
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def do_GET(self):
            sid = self.headers.get("mcp-session-id")
            if "text/event-stream" in (self.headers.get("Accept") or ""):
                # The standing stream of a client: it never ends by itself.
                if sid not in sessions:
                    return self.send(404, b"session not found")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                try:
                    while True:
                        self.wfile.write(b": ping\\n\\n")
                        self.wfile.flush()
                        time.sleep(0.2)
                except OSError:
                    return
            body = json.dumps({**seen, "path": self.path, "host": self.headers.get("Host")}).encode()
            self.send(200, body, [("Content-Type", "application/json")])
        def do_POST(self):
            message = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            sid = self.headers.get("mcp-session-id")
            method = message.get("method")
            if method == "initialize":
                sid = os.urandom(8).hex()
                sessions.add(sid)
                with open(os.path.join(os.environ["STUB_RECORD"], "initialize.%d.%d" % (os.getpid(), len(sessions))), "w") as f:
                    f.write(sid)
                body = json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": {"pid": os.getpid()}}).encode()
                return self.send(200, body, [("Content-Type", "application/json"), ("mcp-session-id", sid)])
            if sid not in sessions:
                return self.send(404, b"session not found")
            if method == "notifications/initialized":
                ready.add(sid)
                return self.send(202)
            if sid not in ready:
                return self.send(400, b"not initialized")
            body = json.dumps({"jsonrpc": "2.0", "id": message.get("id"), "result": {"pid": os.getpid(), "session": sid}}).encode()
            self.send(200, body, [("Content-Type", "application/json"), ("mcp-session-id", sid)])
        def do_DELETE(self):
            sessions.discard(self.headers.get("mcp-session-id"))
            self.send(200)
        def log_message(self, *args):
            pass

    # As the image's main.py: a plain bind first, which fails while the address still has the connections of a stopped process (TIME_WAIT).
    with socket.socket() as probe:
        probe.bind((host, port))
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
  // What `thumbnail.py` imports from the image to add its tool: decorators that keep the function, and a server that notes what was added.
  for (const [file, body] of [
    ["auth/service_decorator.py", "def require_google_service(*a):\n    return lambda f: f\n"],
    ["core/__init__.py", ""],
    ["core/server.py", "class _S:\n    added = []\n    def tool(self, **kw):\n        return lambda f: self.added.append([f.__name__, kw['meta']]) or f\nserver = _S()\n"],
    ["core/utils.py", "def handle_http_errors(*a, **kw):\n    return lambda f: f\n"],
    ["gdrive/__init__.py", ""],
    ["gdrive/drive_helpers.py", "resolve_drive_item = None\n"],
    ["mcp/__init__.py", ""],
    ["mcp/types.py", "def ToolAnnotations(**kw):\n    return kw\n"],
  ]) {
    mkdirSync(dirname(join(stub, file)), { recursive: true });
    writeFileSync(join(stub, file), body);
  }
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
  const accounts = JSON.parse(readFileSync(f.config, "utf8")).accounts.length;
  await until(() => (log.text.match(/listening on 127\.0\.0\.1:\d+/g) ?? []).length >= accounts, "the supervisor listens on every account's port");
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
  assert.deepEqual(body.added, [["get_drive_file_thumbnail", { ui: { visibility: ["app"] } }]], "the guard adds Vera's one tool, hidden from every model");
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

// ---- A session and a standing stream across an idle stop ------------------------------------------------------------------------------------------------------------------------------------
const request = (port, { method = "GET", path = "/mcp", headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, method, path, agent: false, timeout: 30000, headers: { connection: "close", ...(payload ? { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(payload);
  });
const rpc = (port, sid, message) => request(port, { method: "POST", headers: sid ? { "mcp-session-id": sid } : {}, body: { jsonrpc: "2.0", ...message } });
const openSession = async (port) => {
  const init = await rpc(port, null, { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  const sid = init.headers["mcp-session-id"];
  assert.equal((await rpc(port, sid, { method: "notifications/initialized" })).status, 202);
  return { sid, pid: init.json().result.pid };
};

test("a client's session survives an idle stop: its old session id is answered by the new process, and the client never sees another id or a 404", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json" }], { "a.json": CLIENT });
  const { log } = await supervise(t, f);
  const initializes = () => readdirSync(f.record).filter((name) => name.startsWith("initialize.")).length;

  const { sid, pid } = await openSession(port);
  const before = await rpc(port, sid, { id: 2, method: "tools/list" });
  assert.equal(before.status, 200);
  assert.equal(before.json().result.session, sid, "while the process is the one that issued it the id is untouched");

  await until(() => !alive(pid), "the idle process is stopped");
  const after = await rpc(port, sid, { id: 3, method: "tools/list" });
  assert.equal(after.status, 200, "the id the process that stopped issued is honoured by the new one");
  assert.notEqual(after.json().result.pid, pid, "a new process answered");
  assert.notEqual(after.json().result.session, sid, "the new process knows the session by an id of its own");
  assert.equal(after.headers["mcp-session-id"], sid, "and the client is told the id it already holds");
  assert.equal(initializes(), 2, "one initialize on the new process, run by the listener");
  assert.match(log.text, /a session of a previous process carried over/);
  assert.equal((await rpc(port, sid, { id: 4, method: "tools/list" })).json().result.pid, after.json().result.pid, "carried over once, not on every request");

  // Several requests at once after the next stop: one carry-over between them.
  await until(() => !alive(after.json().result.pid), "stopped again");
  const answers = await Promise.all([1, 2, 3].map((id) => rpc(port, sid, { id: 10 + id, method: "tools/list" })));
  assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
  assert.equal(initializes(), 3);

  // Ending the session ends it for the process too; an id nobody opened is the process's own 404.
  assert.equal((await request(port, { method: "DELETE", headers: { "mcp-session-id": sid } })).status, 200);
  assert.equal((await rpc(port, sid, { id: 20, method: "tools/list" })).status, 404);
  assert.equal((await rpc(port, "never-opened", { id: 21, method: "tools/list" })).status, 404);
});

test("a standing stream is not a request: it does not keep the process up, it ends when the process stops, and with the process stopped it is answered 405 without waking it", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json" }], { "a.json": CLIENT });
  const { log } = await supervise(t, f);
  const { sid, pid } = await openSession(port);

  let ended = false;
  let chunks = 0;
  const stream = http.request({ host: "127.0.0.1", port, path: "/mcp", agent: false, headers: { accept: "text/event-stream", "mcp-session-id": sid } }, (res) => {
    assert.equal(res.statusCode, 200);
    res.on("data", () => (chunks += 1));
    res.on("end", () => (ended = true));
    res.on("close", () => (ended = true));
  });
  stream.on("error", () => (ended = true));
  stream.end();
  await until(() => chunks > 0, "the stream carries the process's pings");

  await until(() => !alive(pid), "the process is stopped although the stream is open");
  assert.match(log.text, /gws-personal: stopping \(idle for 1\.5s\)/);
  await until(() => ended, "the stream is closed when the process stops");

  const retry = await request(port, { headers: { accept: "text/event-stream", "mcp-session-id": sid } });
  assert.equal(retry.status, 405, "the client's retry is told there is no stream");
  await sleep(300);
  assert.equal(f.started().length, 1, "and the process is still not running");
  assert.equal((await rpc(port, sid, { id: 5, method: "tools/list" })).status, 200, "the next request starts it, on the session the client holds");
  assert.equal(f.started().length, 2);
});

test("an account stopped with a connection open is started again by a call that comes at once, and two such calls share the one start", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json" }], { "a.json": CLIENT });
  const { log } = await supervise(t, f);
  const { sid, pid } = await openSession(port);

  // The standing stream is open when the process is stopped, so the process's end of it stays in TIME_WAIT on the address it listened on.
  const stream = http.request({ host: "127.0.0.1", port, path: "/mcp", agent: false, headers: { accept: "text/event-stream", "mcp-session-id": sid } }, (res) => res.resume());
  stream.on("error", () => {});
  t.after(() => stream.destroy());
  stream.end();
  await until(() => !alive(pid), "the idle process is stopped");

  const answers = await Promise.all([2, 3].map((id) => rpc(port, sid, { id, method: "tools/list" })));
  assert.deepEqual(answers.map((a) => a.status), [200, 200], answers[0].text + log.text);
  assert.equal(answers[0].json().result.pid, answers[1].json().result.pid);
  assert.equal(f.started().length, 2, "one start for both");
  assert.doesNotMatch(log.text, /not started/);
});

// ---- Keep-alive sockets: the client reuses one socket for its POSTs and then its standing stream ---------------------------------------------------------------------------------------------
function keepAlive(t, port) {
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => {});
  t.after(() => socket.destroy());
  const state = { buf: Buffer.alloc(0), closed: false };
  socket.on("data", (chunk) => (state.buf = Buffer.concat([state.buf, chunk])));
  socket.on("close", () => (state.closed = true));
  const head = () => {
    const end = state.buf.indexOf("\r\n\r\n");
    if (end < 0) return null;
    const text = state.buf.subarray(0, end).toString("latin1");
    const headers = Object.fromEntries(text.split("\r\n").slice(1).map((line) => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()]));
    return { end: end + 4, status: Number(text.split(" ")[1]), headers };
  };
  const write = (method, path, headers, payload) => {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const lines = [`${method} ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    if (payload !== undefined) lines.push("content-type: application/json", "accept: application/json, text/event-stream", `content-length: ${Buffer.byteLength(body)}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n${body}`);
  };
  return {
    socket,
    state,
    // One request and its whole answer (a body with a length), the socket left open.
    async call(method, path, headers, payload) {
      write(method, path, headers, payload);
      await until(() => {
        const h = head();
        return h && state.buf.length >= h.end + Number(h.headers["content-length"] ?? 0);
      }, "the answer");
      const h = head();
      const total = h.end + Number(h.headers["content-length"] ?? 0);
      const text = state.buf.subarray(h.end, total).toString("utf8");
      state.buf = state.buf.subarray(total);
      return { status: h.status, headers: h.headers, text, json: () => JSON.parse(text) };
    },
    // The head of an answer that has no end (the standing stream).
    async open(path, headers) {
      write("GET", path, headers);
      await until(() => head(), "the stream's head");
      return head();
    },
  };
}
const rpcOn = (conn, sid, message) => conn.call("POST", "/mcp", sid ? { "mcp-session-id": sid } : {}, { jsonrpc: "2.0", ...message });

test("a standing stream that arrives on a keep-alive socket that carried POSTs is still a stream: the process stops with it open, and the stream is closed then", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json" }], { "a.json": CLIENT });
  await supervise(t, f, { LAZYPROXY_KEEPALIVE_TIMEOUT: "60" });
  const conn = keepAlive(t, port);

  const init = await rpcOn(conn, null, { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  const sid = init.headers["mcp-session-id"];
  const pid = init.json().result.pid;
  assert.equal((await rpcOn(conn, sid, { method: "notifications/initialized" })).status, 202);
  assert.equal((await rpcOn(conn, sid, { id: 2, method: "tools/list" })).status, 200);
  const stream = await conn.open("/mcp", { accept: "text/event-stream", "mcp-session-id": sid });
  assert.equal(stream.status, 200);
  await until(() => conn.state.buf.length > stream.end, "the pings of the stream arrive");

  await until(() => !alive(pid), "the process stops with the stream open on the socket that carried the POSTs");
  await until(() => conn.state.closed, "and the stream is closed when it stops");
});

test("a session id is carried over on a reused socket: both requests of one keep-alive socket are answered, under the client's id", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json" }], { "a.json": CLIENT });
  await supervise(t, f, { LAZYPROXY_KEEPALIVE_TIMEOUT: "1" });
  const { sid, pid } = await openSession(port);
  await until(() => !alive(pid), "the idle process is stopped");

  const conn = keepAlive(t, port);
  const first = await rpcOn(conn, sid, { id: 2, method: "tools/list" });
  const second = await rpcOn(conn, sid, { id: 3, method: "tools/list" });
  for (const answer of [first, second]) {
    assert.equal(answer.status, 200);
    assert.equal(answer.headers["mcp-session-id"], sid, "the client is told the id it holds");
    assert.notEqual(answer.json().result.session, sid, "the new process knows it by another");
  }
  assert.equal(first.json().result.session, second.json().result.session, "carried over once for the socket");
});

test("a client that stalls in the middle of a request, or holds a socket with nothing to ask, does not hold the process up", { skip: skipLazy }, async (t) => {
  const port = await freePort();
  const f = lazyFixture(t, [{ name: "gws-personal", port, clientFile: "a.json" }], { "a.json": CLIENT });
  await supervise(t, f, { LAZYPROXY_READ_TIMEOUT: "1", LAZYPROXY_KEEPALIVE_TIMEOUT: "1" });

  // A body that is promised and never comes.
  const stalled = net.connect(port, "127.0.0.1");
  stalled.on("error", () => {});
  let stalledClosed = false;
  stalled.on("close", () => (stalledClosed = true));
  stalled.write('POST /mcp HTTP/1.1\r\nHost: x\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{"jsonrpc"');
  await until(() => f.started().length === 1, "the request started the process");
  const { pid } = f.started()[0];
  await until(() => stalledClosed, "the stalled client is dropped");
  await until(() => !alive(pid), "and the process is not held by it");

  // A keep-alive socket that asks nothing more.
  const idle = keepAlive(t, port);
  assert.equal((await idle.call("GET", "/mcp", {})).status, 200);
  await until(() => idle.state.closed, "the idle keep-alive socket is dropped");
});
