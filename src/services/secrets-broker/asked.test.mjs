// A service asking the broker for a credential when it uses it: its own names and no other, proven with its own key; a value changed or removed is seen at the next
// ask; a broker that restarts in the middle of a call is waited for, briefly; every ask is in the audit trail by name and never by value.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAskedReader } from "../../secrets/asked-reader.mjs";
import { askKeyFile, askKeysDir, ensureAskKey, ensureBrokerKey } from "../../secrets/broker-key.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { makeTenantDir } from "../settings/test-support.mjs";
import { createBrokerServer } from "./http.mjs";
import { openAsked, openBroker, readAskKeys } from "./service.mjs";

const VALUE = `kv-${Math.random().toString(36).slice(2)}-never-recorded`;
const NAME = "ANTHROPIC_API_KEY";

async function world(t) {
  const fx = makeTenantDir();
  const file = join(fx.dir, "tenant.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^features:\n/m, "features:\n  settings: true\n").replace(/^credentials:\n/m, "credentials:\n  SETTINGS_API_KEY: settings-api.token\n"));
  const env = { VERA_CLIENTS_DIR: fx.clients, VERA_VAULT_KEY_FILE: join(fx.scratch, "vault.key") };
  const tenant = loadTenant(fx.dir);
  assert.equal(tenant.features.settings, true);
  const credential = resolveCredentialPath(fx.clients, tenant, tenant.credentials[NAME]);
  mkdirSync(join(fx.clients, tenant.id), { recursive: true });
  writeFileSync(credential, `${VALUE}\n`);
  const stateDir = join(fx.scratch, "state");
  const brokerKey = ensureBrokerKey(stateDir);
  ensureAskKey(stateDir, "websearch");
  ensureAskKey(stateDir, "other");
  const keyOf = (service) => readFileSync(askKeyFile(stateDir, service), "utf8").trim();
  const where = { tenantDir: fx.dir, stateDir: join(stateDir, "broker"), env };
  let server;
  let port = 0;
  const start = async () => {
    server = createBrokerServer({ broker: openBroker(where), asked: openAsked(where), askKeys: () => readAskKeys(askKeysDir(stateDir)), key: () => brokerKey });
    await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    port = server.address().port;
  };
  const stop = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
  await start();
  t.after(async () => {
    await stop();
    fx.cleanup();
  });
  const url = () => `http://127.0.0.1:${port}`;
  const post = async (path, key, body) => {
    const res = await fetch(`${url()}${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", connection: "close" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const audit = () => readFileSync(join(stateDir, "broker", "audit.jsonl"), "utf8");
  const reader = (options = {}) => createAskedReader({ service: "websearch", url: url(), keyFile: askKeyFile(stateDir, "websearch"), ...options });
  return { stateDir, brokerKey, keyOf, credential, post, audit, reader, start, stop, env };
}

test("a service is given its own name and nothing else, with its own key and no other", async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.post("/v1/credentials", w.keyOf("websearch"), { name: NAME }), { status: 200, body: { name: NAME, value: VALUE } });
  const foreign = await w.post("/v1/credentials", w.keyOf("websearch"), { name: "MONGO_PASSWORD" });
  assert.deepEqual([foreign.status, foreign.body.code], [403, "forbidden"]);
  assert.equal((await w.post("/v1/credentials", w.keyOf("other"), { name: NAME })).status, 403, "another service's key asks for that service's names");
  for (const key of ["", "a".repeat(64), w.brokerKey]) assert.equal((await w.post("/v1/credentials", key, { name: NAME })).status, 401);
  assert.equal((await w.post("/v1/leases", w.keyOf("websearch"), { caller: { kind: "machine" }, secret: "x" })).status, 401, "an asking key opens no other route");
  assert.deepEqual((await w.post("/v1/credentials", w.keyOf("websearch"))).body, { service: "websearch", names: [{ name: NAME, ok: true }] });

  const lines = w.audit().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((e) => [e.action, e.target, e.outcome, e.detail.service]), [["credential.ask", NAME, "ok", "websearch"], ["credential.ask", "MONGO_PASSWORD", "denied", "websearch"], ["credential.ask", NAME, "denied", "other"]]);
  assert.equal(w.audit().includes(VALUE), false, "no value is recorded");
});

test("a key made again counts at once, the service's and the credential's", async (t) => {
  const w = await world(t);
  let at = 0;
  const read = w.reader({ now: () => at });
  assert.equal(await read(NAME), VALUE);
  writeFileSync(w.credential, "rotated-value\n");
  writeFileSync(askKeyFile(w.stateDir, "websearch"), `${"b".repeat(64)}\n`);
  assert.equal(await read(NAME), VALUE, "held for a short time");
  at = 31_000;
  assert.equal(await read(NAME), "rotated-value");
  writeFileSync(w.credential, "");
  at = 62_000;
  await assert.rejects(read(NAME), /websearch cannot get the credential ANTHROPIC_API_KEY: .*no value/, "a value that is gone is let go, held or not");
});

test("a broker restarting in the middle of a call is waited for, and one that stays down ends in a clear error once what was held has run out", async (t) => {
  const w = await world(t);
  let at = 0;
  const waited = [];
  const wait = async (ms) => {
    waited.push(ms);
    if (waited.length === 2) await w.start();
  };
  const read = w.reader({ now: () => at, wait });
  await w.stop();
  assert.equal(await read(NAME), VALUE, "given once the broker is back");
  assert.deepEqual(waited, [250, 1_000]);

  await w.stop();
  at = 45_000;
  waited.length = 9;
  assert.equal(await read(NAME), VALUE, "what is held is used while its time lasts");
  at = 61_000;
  waited.length = 0;
  const down = w.reader({ now: () => at, wait: async () => {}, url: "http://127.0.0.1:1" });
  await assert.rejects(down(NAME), /websearch cannot get the credential ANTHROPIC_API_KEY: the secrets broker does not answer/);
  await w.start();
});

test("calls that want a value at the same moment ask once, and a wrong key says so without trying again", async (t) => {
  const w = await world(t);
  let asks = 0;
  const counting = w.reader({ fetchFn: (...args) => ((asks += 1), fetch(...args)) });
  assert.deepEqual(await Promise.all([counting(NAME), counting(NAME), counting(NAME)]), [VALUE, VALUE, VALUE]);
  assert.equal(asks, 1);
  writeFileSync(join(w.stateDir, "wrong.key"), `${"c".repeat(64)}\n`);
  asks = 0;
  const wrong = w.reader({ keyFile: join(w.stateDir, "wrong.key"), fetchFn: (...args) => ((asks += 1), fetch(...args)) });
  await assert.rejects(wrong(NAME), /the secrets broker does not accept its key/);
  assert.equal(asks, 1);
});
