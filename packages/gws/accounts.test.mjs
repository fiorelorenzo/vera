// LOR-766: the supervisor and the guard that run the hosted Google accounts inside the Google Workspace image. They are Python and run in that image, so this runs them
// with the box's own python3 for the parts that need nothing of the image (the plan of what is started, the client file, the sibling lookup of a refusal);
// the whole path through the real image is the Docker-in-Docker proof in docs/servers/gws.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
const skip = python.status === 0 ? false : "python3 is not installed";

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

// LOR-801: the consent callback of the Google server stores whatever Google hands over under the address Google reports. The stand-in below is that store (a directory of `<address>.json`).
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
