// LOR-798: the verdict on a server is whether the server answers, never how busy `doctor` itself was. The closing `doctor` of an install
// ended with every early row `initialize: This operation was aborted` while the servers answered in milliseconds, because the
// environment check of the servers after them held the event loop (`spawnSync` of two `docker compose` calls each) for longer than
// the 10 s limit already running on the early requests. The `docker` here is a script that takes a fixed time per call, the way the
// installer's compose does on a busy box, and runs the `exec`'d command in a shell with exactly the environment a test gives the head;
// the servers are real HTTP endpoints, so the wire is what is exercised.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServers, makeEnvVarCheck } from "./lib/doctor.mjs";
import { credentialAad, loadVaultKey, writeVaultCredential } from "@assistant/core/vault.mjs";

const TENANT_ID = "doctor-servers-test";
const ORIGINAL_PATH = process.env.PATH;

/**
 * A `docker` first on PATH: logs its arguments and takes `delay` seconds. `ps` answers `next` (a running next head); `exec` runs its command in a shell whose whole
 * environment is `env` (the head's), or, with `execFails`, fails the way `docker compose` does when the service is not running.
 */
function fakeDocker(t, { delay = 0, next = "", env = "SVC_TOKEN=tok", execFails = false }) {
  const dir = mkdtempSync(join(tmpdir(), "doctor-servers-bin-"));
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "docker"), `#!/bin/sh
echo "$*" >> "${log}"
sleep ${delay}
for last; do :; done
case " $* " in
  *" ps "*) [ -z "${next}" ] || echo "${next}" ;;
  *" exec "*)
    ${execFails ? 'echo "service api is not running" >&2; exit 1' : `exec env -i PATH=/usr/bin:/bin ${env} sh -c "$last"`} ;;
esac
exit 0
`);
  chmodSync(join(dir, "docker"), 0o755);
  process.env.PATH = `${dir}:${ORIGINAL_PATH}`;
  t.after(() => {
    process.env.PATH = ORIGINAL_PATH;
    rmSync(dir, { recursive: true, force: true });
  });
  return { calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

/** An MCP endpoint that answers at once, or (`hang`) accepts the request and never answers; with `bearer`, a request without that bearer is a 401. */
function startMcp(t, { hang = false, bearer = null } = {}) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        if (hang) return;
        if (bearer !== null && req.headers.authorization !== `Bearer ${bearer}`) {
          res.statusCode = 401;
          return res.end(JSON.stringify({ error: "invalid_token" }));
        }
        const msg = JSON.parse(body || "{}");
        res.setHeader("content-type", "application/json");
        if (msg.method === "notifications/initialized") {
          res.statusCode = 202;
          return res.end();
        }
        const result = msg.method === "initialize"
          ? { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } }
          : msg.method === "tools/list" ? { tools: [] } : { isError: false, content: [{ type: "text", text: "ok" }] };
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      });
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}/mcp`));
  });
}

/** The address of a server that was there and is stopped. */
async function stoppedUrl() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  await new Promise((resolve) => server.close(resolve));
  return url;
}

const headerServer = (name, url) => ({
  name,
  auth: { kind: "header", header: "Authorization", ref: "SVC_TOKEN", scheme: "Bearer" },
  transport: { kind: "streamable-http", url },
  healthcheck: { tool: "get_thing", args: {} },
});

function tenantWith(t, servers) {
  const clientsDir = mkdtempSync(join(tmpdir(), "doctor-servers-clients-"));
  mkdirSync(join(clientsDir, TENANT_ID), { recursive: true });
  writeFileSync(join(clientsDir, TENANT_ID, "svc.token"), "right-token\n");
  t.after(() => rmSync(clientsDir, { recursive: true, force: true }));
  return { tenant: { id: TENANT_ID, credentials: { SVC_TOKEN: "svc.token" }, servers }, clientsDir };
}

test("servers that answer pass while the environment checks of the servers after them are still running", async (t) => {
  // Ten servers, each asked a 0.2 s `docker` call: the same call blocking the loop would hold it 4 s, four times the 1 s limit of a request.
  fakeDocker(t, { delay: 0.2 });
  const url = await startMcp(t);
  const { tenant, clientsDir } = tenantWith(t, Array.from({ length: 10 }, (_, i) => headerServer(`svc-${i + 1}`, url)));
  const rows = await checkServers({ tenant, clientsDir, compose: "/nonexistent", probeTimeoutMs: 1000 });
  assert.deepEqual(rows.map((r) => `${r.name}: ${r.status}`), tenant.servers.map((s) => `${s.name}: pass`), JSON.stringify(rows));
});

test("a server that is stopped or never answers still fails its row, and the servers that answer pass beside it", async (t) => {
  fakeDocker(t, { delay: 0.01 });
  const up = await startMcp(t);
  const hanging = await startMcp(t, { hang: true });
  const down = await stoppedUrl();
  const { tenant, clientsDir } = tenantWith(t, [
    headerServer("up-first", up),
    headerServer("stopped", down),
    headerServer("hanging", hanging),
    { ...headerServer("hosted-stopped", down), auth: { kind: "none" }, hosted: { kind: "google-workspace" } },
    headerServer("up-last", up),
  ]);
  const rows = await checkServers({ tenant, clientsDir, compose: "/nonexistent", probeTimeoutMs: 400 });
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.equal(byName["up-first"].status, "pass");
  assert.equal(byName["up-last"].status, "pass");
  assert.equal(byName.stopped.status, "fail");
  assert.match(byName.stopped.reason, /^initialize: /);
  assert.equal(byName.hanging.status, "fail");
  assert.match(byName.hanging.reason, /^initialize: .*aborted/);
  assert.equal(byName["hosted-stopped"].status, "fail");
});

test("the environment check asks the next head while an update runs one", async (t) => {
  const running = fakeDocker(t, { next: "abc123" });
  assert.deepEqual(await makeEnvVarCheck({ compose: "/c.yml", tenantId: TENANT_ID })({ ref: "SVC_TOKEN" }), { present: true });
  assert.match(running.calls().at(-1), /--profile head-next exec -T api-next /);

  const idle = fakeDocker(t, {});
  await makeEnvVarCheck({ compose: "/c.yml", tenantId: TENANT_ID })({ ref: "SVC_TOKEN" });
  assert.match(idle.calls().at(-1), / exec -T api /);
});

test("the environment check is the head's own shell: a variable that is set passes, one that is unset or empty fails", async (t) => {
  const ask = (ref) => makeEnvVarCheck({ compose: "/c.yml", tenantId: TENANT_ID })({ ref });
  fakeDocker(t, { env: "SVC_TOKEN=tok OTHER=x" });
  assert.deepEqual(await ask("SVC_TOKEN"), { present: true });
  const missing = await ask("NOT_IN_THE_HEAD");
  assert.equal(missing.present, false);
  assert.match(missing.reason, /NOT_IN_THE_HEAD is empty or unset in the running container/);

  fakeDocker(t, { env: "SVC_TOKEN=" });
  assert.equal((await ask("SVC_TOKEN")).present, false, "a variable that is set to nothing is not a credential");

  fakeDocker(t, { env: "" });
  assert.equal((await ask("SVC_TOKEN")).present, false);
});

test("a head that cannot be asked, or a name that is not a variable name, is not read as a missing credential and never reaches a shell", async (t) => {
  const ask = (ref) => makeEnvVarCheck({ compose: "/c.yml", tenantId: TENANT_ID })({ ref });
  fakeDocker(t, { execFails: true });
  const stopped = await ask("SVC_TOKEN");
  assert.equal(stopped.present, false);
  assert.match(stopped.reason, /^docker compose exec failed: service api is not running/);

  const untouched = fakeDocker(t, {});
  for (const name of ['A"; touch /tmp/oops; "', "A B", "$(id)", "1A", ""]) {
    const refused = await ask(name);
    assert.equal(refused.present, false, name);
    assert.match(refused.reason, /is not an environment variable name/);
  }
  assert.deepEqual(untouched.calls().filter((call) => call.includes(" exec ")), [], "no shell is asked about a name that is not a variable name");

  process.env.PATH = mkdtempSync(join(tmpdir(), "doctor-servers-empty-"));
  const noDocker = await ask("SVC_TOKEN");
  assert.equal(noDocker.present, false);
  assert.match(noDocker.reason, /docker compose exec failed/);
});

test("a server whose credential is missing in the head fails its row without a call to the server; the others still pass", async (t) => {
  fakeDocker(t, { env: "SVC_TOKEN=tok" });
  const url = await startMcp(t);
  // The address of the second server is a stopped one: a call to it would fail with `initialize`, so the reason says whether it was made.
  const withoutKey = { ...headerServer("no-key", await stoppedUrl()), auth: { kind: "header", header: "Authorization", ref: "OTHER_TOKEN", scheme: "Bearer" } };
  const { tenant, clientsDir } = tenantWith(t, [headerServer("has-key", url), withoutKey]);
  tenant.credentials.OTHER_TOKEN = "svc.token";
  const rows = await checkServers({ tenant, clientsDir, compose: "/nonexistent", probeTimeoutMs: 1000 });
  assert.deepEqual(rows.map((r) => `${r.name}: ${r.status}`), ["has-key: pass", "no-key: fail"]);
  assert.match(rows[1].reason, /^OTHER_TOKEN is empty or unset in the running container$/);
});

test("a key typed in the head, which the vault keeps sealed, reaches the server as its value", async (t) => {
  fakeDocker(t, { delay: 0 });
  const url = await startMcp(t, { bearer: "right-token" });
  const { tenant, clientsDir } = tenantWith(t, [headerServer("sealed", url)]);
  const keyDir = mkdtempSync(join(tmpdir(), "doctor-servers-vault-"));
  const previous = process.env.ASSISTANT_VAULT_KEY_FILE;
  process.env.ASSISTANT_VAULT_KEY_FILE = join(keyDir, "vault.key");
  t.after(() => {
    if (previous === undefined) delete process.env.ASSISTANT_VAULT_KEY_FILE;
    else process.env.ASSISTANT_VAULT_KEY_FILE = previous;
    rmSync(keyDir, { recursive: true, force: true });
  });
  loadVaultKey({ create: true });
  writeVaultCredential(join(clientsDir, TENANT_ID, "svc.token"), "right-token", { aad: credentialAad(TENANT_ID, "SVC_TOKEN") });
  assert.match(readFileSync(join(clientsDir, TENANT_ID, "svc.token"), "utf8"), /^assistant-vault:v2:/);
  const rows = await checkServers({ tenant, clientsDir, compose: "/nonexistent", probeTimeoutMs: 1000 });
  assert.deepEqual(rows.map((r) => `${r.name}: ${r.status}`), ["sealed: pass"], JSON.stringify(rows));
});
