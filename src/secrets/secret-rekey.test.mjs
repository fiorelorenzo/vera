// The index's stores, `rekey` and `status`: every sealed value moves to the new key, an envelope of an old key keeps opening, and a rekey stopped half way loses nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, inspect, openSecretIndex } from "./secret-index.mjs";
import { dropRetiredKeys, pendingRekey, rekey, vaultStatus } from "./secret-rekey.mjs";
import { credentialAad, envelopeInfo, keyId, loadKeyRing, loadVaultKey, openSealed, seal, vaultRingDir, writeFileAtomic } from "./vault.mjs";
import { INSTALLATION, addHolderKeys, readHolders } from "./holder-keys.mjs";

const TENANT = "t1";
const TENANT_FILE = { id: TENANT };
// Invented per run: nothing here may be read by a secret scanner as a key.
const val = (name) => `value-of-${name}-${Math.random().toString(36).slice(2)}`;

/** A small installation of every kind of store: the values it holds, sealed under its one key. */
function install({ names = ["a", "b", "c"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rekey-"));
  const env = { VERA_VAULT_KEY_FILE: join(dir, "config", "vault.key") };
  const key = loadVaultKey({ env, create: true });
  const roots = { credentials: join(dir, "cred"), clients: join(dir, "clients"), github: join(dir, "github"), data: join(dir, "data") };
  for (const root of Object.values(roots)) mkdirSync(root, { recursive: true });
  const values = new Map();
  const records = [];
  const file = (name) => {
    const value = val(name);
    const aad = credentialAad(TENANT, name);
    writeFileSync(join(roots.credentials, `${name}.token`), `${seal(value, { key, aad })}\n`, { mode: 0o600 });
    values.set(name, { value, aad });
    records.push({ id: `credential/${name}`, type: "token", class: "shared", owner: null, roles: [], origin: "credential", note: null, store: { kind: "sealed-file", root: "credentials", path: `${name}.token`, aad } });
  };
  for (const name of names) file(name);
  // A bare value, an alias, a container's own file and an envelope inside a JSON record.
  writeFileSync(join(roots.credentials, "plain.token"), "a-bare-value\n", { mode: 0o600 });
  records.push({ id: "credential/plain", type: "token", class: "shared", owner: null, roles: [], origin: "credential", note: null, store: { kind: "sealed-file", root: "credentials", path: "plain.token", aad: credentialAad(TENANT, "plain") } });
  records.push({ id: "machine-key/alias", type: "token", class: "personal", owner: "o@example.test", roles: [], origin: "machine-key", note: null, store: { kind: "alias", of: "credential/a" } });
  mkdirSync(join(roots.data, "gws-accounts"), { recursive: true });
  writeFileSync(join(roots.data, "gws-accounts", "me.json"), '{"token":"container-held"}\n');
  records.push({ id: "hosted/gws/sign-in", type: "hosted-account", class: "shared", owner: null, roles: [], origin: "hosted", note: null, store: { kind: "container", where: "gws-accounts", root: "data", path: "gws-accounts/me.json" } });
  const appValue = JSON.stringify({ clientSecret: val("client"), privateKey: val("pem") });
  const appAad = credentialAad(TENANT, "github-app");
  writeFileSync(join(roots.github, "app.json"), `${JSON.stringify({ version: 1, host: "github.com", id: 7, clientId: "Iv1.fixture", secrets: seal(appValue, { key, aad: appAad }) }, null, 2)}\n`);
  values.set("github-app", { value: appValue, aad: appAad });
  records.push({ id: "github/app", type: "github-app", class: "shared", owner: null, roles: [], origin: "github", note: null, store: { kind: "sealed-field", root: "github", path: "app.json", field: "secrets", aad: appAad } });
  const index = openSecretIndex({ file: join(dir, "state", "secret-index.sealed"), tenantId: TENANT, env });
  // Sealed with the installation's key file, as everything in it: what a release before there were holders wrote.
  writeFileAtomic(index.file, `${seal(JSON.stringify(canonical(TENANT, records)), { key, aad: credentialAad(TENANT, "secret-index") })}\n`);
  return { dir, env, key, roots, values, records: canonical(TENANT, records).entries, index };
}

/** Every value of the installation, read through the ring as a service would. */
function readAll(fx) {
  const out = new Map();
  for (const record of fx.records) {
    if (record.store.kind === "sealed-file" && record.id !== "credential/plain") out.set(record.id.split("/").pop(), openSealed(readFileSync(join(fx.roots[record.store.root], record.store.path), "utf8").trim(), { aad: record.store.aad, tenant: TENANT_FILE, env: fx.env }));
    if (record.store.kind === "sealed-field") out.set("github-app", openSealed(JSON.parse(readFileSync(join(fx.roots.github, record.store.path), "utf8"))[record.store.field], { aad: record.store.aad, tenant: TENANT_FILE, env: fx.env }));
  }
  return out;
}

const expectIntact = (fx) => {
  const read = readAll(fx);
  for (const [name, { value }] of fx.values) assert.equal(read.get(name), value, `${name} still opens to its value`);
};

const current = (fx) => readHolders(TENANT, { env: fx.env })?.holders[INSTALLATION]?.current;
const run = (fx, extra) => rekey({ tenant: TENANT_FILE, records: fx.records, roots: fx.roots, env: fx.env, index: fx.index, ...extra });
const status = (fx) => vaultStatus({ tenantId: TENANT, records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
const drop = (fx) => dropRetiredKeys({ tenantId: TENANT, records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });

test("a rekey moves every sealed value to a key of its owner, here the installation, leaves what the vault does not seal exactly as it was, and seals the index under it", async () => {
  const fx = install();
  const oldKid = keyId(fx.key);
  const plainBefore = readFileSync(join(fx.roots.credentials, "plain.token"), "utf8");
  const containerBefore = readFileSync(join(fx.roots.data, "gws-accounts", "me.json"), "utf8");
  const before = status(fx);
  assert.deepEqual([before.counts.vault, before.counts.plain, before.counts.alias, before.counts.container], [4, 1, 1, 1]);

  const report = await run(fx);
  const newKid = current(fx);
  assert.notEqual(newKid, oldKid);
  assert.deepEqual([report.keys, report.rotated, report.resumed, report.rekeyed, report.failed, report.leftover], [[{ holder: INSTALLATION, from: oldKid, to: newKid }], true, false, 4, [], []]);
  assert.equal(report.skipped, 3, "the bare value, the alias and the container's file are not the vault's");
  expectIntact(fx);
  const after = status(fx);
  assert.deepEqual(after.byKey, { [newKid]: 4 });
  assert.deepEqual(fx.index.sealing(), { kid: newKid });
  assert.equal(readFileSync(join(fx.roots.credentials, "plain.token"), "utf8"), plainBefore);
  assert.equal(readFileSync(join(fx.roots.data, "gws-accounts", "me.json"), "utf8"), containerBefore);
  assert.equal(JSON.parse(readFileSync(join(fx.roots.github, "app.json"), "utf8")).clientId, "Iv1.fixture", "the rest of a record is kept");
  assert.equal(pendingRekey(TENANT, fx.env), null);
  assert.deepEqual(fx.index.read().entries.map((e) => e.id), fx.records.map((e) => e.id), "the index still lists every secret");
});

test("an envelope sealed under an earlier key still opens after a rekey, until that key is dropped, and only then", async () => {
  const fx = install();
  await run(fx);
  const first = current(fx);
  const [a] = fx.records;
  const oldText = readFileSync(join(fx.roots.credentials, a.store.path), "utf8").trim();
  await run(fx);
  assert.equal(openSealed(oldText, { aad: a.store.aad, tenant: TENANT_FILE, env: fx.env }), fx.values.get("a").value, "a copy taken before the rekey opens through the earlier key");
  assert.deepEqual(status(fx).retired.sort(), [first, keyId(fx.key)].sort());
  const { dropped, blocked } = await drop(fx);
  assert.deepEqual([dropped, blocked], [[first], []]);
  assert.throws(() => openSealed(oldText, { aad: a.store.aad, tenant: TENANT_FILE, env: fx.env }), /does not hold/);
  expectIntact(fx);
});

test("a rekey stopped half way loses no entry: every value opens, and running it again finishes the same rekey without a third key", async () => {
  const fx = install({ names: ["a", "b", "c", "d", "e"] });
  let handled = 0;
  await assert.rejects(run(fx, { afterEntry: () => { if ((handled += 1) === 3) throw new Error("the machine went down"); } }), /the machine went down/);
  const [stopped] = pendingRekey(TENANT, fx.env);
  assert.equal(stopped.to, current(fx), "the new key already seals, so nothing new is sealed with an earlier one");
  expectIntact(fx);
  const mid = status(fx);
  assert.equal(mid.rekeyUnderWay[0].to, stopped.to);
  assert.ok(Object.keys(mid.byKey).length > 1, "some values moved and some not");
  assert.ok((await drop(fx)).blocked.includes("a rekey under way"), "no key is dropped while one is under way");

  const finished = await run(fx);
  assert.deepEqual([finished.resumed, finished.rotated, finished.keys, finished.failed, finished.leftover], [true, false, [stopped], [], []]);
  assert.equal(Object.keys(readHolders(TENANT, { env: fx.env }).holders[INSTALLATION].keys).length, 1, "no third key");
  assert.deepEqual(status(fx).byKey, { [stopped.to]: 6 });
  assert.equal(pendingRekey(TENANT, fx.env), null);
  expectIntact(fx);
  // Once done, a rekey that is asked for is a new one.
  const again = await run(fx);
  assert.deepEqual([again.rotated, again.resumed, again.rekeyed], [true, false, 6]);
  expectIntact(fx);
});

test("a rekey stopped right after the new key was made finishes with that key", async () => {
  const fx = install();
  const started = await addHolderKeys(TENANT, { env: fx.env, owners: [{ owner: null }], from: keyId(fx.key) });
  expectIntact(fx);
  const report = await run(fx);
  assert.deepEqual([report.resumed, report.keys, report.rekeyed, report.failed], [true, started.keys, 4, []]);
  assert.equal(current(fx), started.keys[0].to);
  expectIntact(fx);
});

test("a value that does not open stays where it is, is named, keeps the earlier keys and blocks dropping them; the rest still moves", async () => {
  const fx = install();
  const broken = fx.records.find((r) => r.id === "credential/b");
  writeFileAtomic(join(fx.roots.credentials, broken.store.path), `${seal("x", { key: Buffer.alloc(32, 9), aad: broken.store.aad })}\n`);
  const report = await run(fx, { dropOld: true });
  assert.deepEqual(report.failed.map((f) => f.id), ["credential/b"]);
  assert.match(report.failed[0].error, /does not hold/);
  assert.equal(report.rekeyed, 3);
  assert.deepEqual(report.dropped, [], "nothing is dropped after a failure");
  assert.ok(pendingRekey(TENANT, fx.env), "the rekey is still under way");
  const read = readAll({ ...fx, records: fx.records.filter((r) => r.id !== "credential/b") });
  assert.equal(read.get("a"), fx.values.get("a").value);
  const blocked = await drop(fx);
  assert.ok(blocked.blocked.includes("credential/b") && blocked.blocked.includes("a rekey under way"));
});

test("an installation that seals nothing has no key to change, and a rekey does not make one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rekey-none-"));
  const env = { VERA_VAULT_KEY_FILE: join(dir, "vault.key") };
  const roots = { credentials: dir };
  writeFileSync(join(dir, "plain.token"), "bare\n");
  const records = [{ id: "credential/plain", type: "token", class: "shared", owner: null, roles: [], origin: "credential", note: null, store: { kind: "sealed-file", root: "credentials", path: "plain.token", aad: "t/plain" } }];
  const report = await rekey({ tenant: { id: "t" }, records, roots, env });
  assert.deepEqual(report.keys, []);
  assert.equal(existsSync(join(dir, "vault.key")), false);
  assert.equal(inspect(records[0], roots).scheme, "plain");
  assert.equal(vaultStatus({ tenantId: "t", records, roots, env }).active, null);
});

test("a rekey gives each person their own key: their values move to it, one person's never to another's, and each holder rotates", async () => {
  const fx = install({ names: ["anna", "bruno", "team"] });
  const connector = (name, owner, ref) => ({ name, owner, auth: { kind: "token", ref }, transport: { kind: "streamable-http", url: "https://mcp.example.test" } });
  const tenant = { id: TENANT, credentials: { anna: {}, bruno: {}, team: {} }, servers: [connector("a", "anna@example.test", "anna"), connector("b", "bruno@example.test", "bruno")] };
  const go = () => rekey({ tenant, records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  const holderKid = () => Object.fromEntries(Object.entries(readHolders(TENANT, { env: fx.env }).holders).map(([id, h]) => [id === INSTALLATION ? "installation" : h.names.addresses[0], h.current]));
  const kidOf = (name) => inspect(fx.records.find((r) => r.id === `credential/${name}`), fx.roots).kid;

  const first = await go();
  assert.deepEqual([first.failed, first.leftover, first.keys.length], [[], [], 3]);
  const made = holderKid();
  assert.equal(new Set(Object.values(made)).size, 3);
  assert.deepEqual([kidOf("anna"), kidOf("bruno"), kidOf("team")], [made["anna@example.test"], made["bruno@example.test"], made.installation]);
  assert.deepEqual(status(fx).holders.map((h) => h.who).sort(), ["anna@example.test", "bruno@example.test", "the installation"]);

  // Bruno's file under Anna's name is not moved to her key.
  const annas = join(fx.roots.credentials, "anna.token");
  const original = readFileSync(annas, "utf8");
  const bruno = readFileSync(join(fx.roots.credentials, "bruno.token"), "utf8").trim();
  writeFileAtomic(annas, `${seal("planted", { key: loadKeyRing({ env: fx.env }).get(made["bruno@example.test"]), aad: credentialAad(TENANT, "anna") })}\n`);
  const planted = await go();
  assert.match(planted.failed.find((f) => f.id === "credential/anna").error, /bruno@example\.test, who does not own it/);
  writeFileAtomic(annas, original);
  assert.equal(readFileSync(join(fx.roots.credentials, "bruno.token"), "utf8").trim() === bruno, false, "the rest still moved");
  const finished = await go();
  assert.deepEqual([finished.resumed, finished.failed, finished.leftover], [true, [], []]);
  assert.equal(kidOf("anna"), holderKid()["anna@example.test"]);
});

test("an index record cannot name a file outside its root, and a record is listed once per place it stores a value", () => {
  const fx = install();
  const record = { ...fx.records[0], store: { ...fx.records[0].store, path: "../escape.token" } };
  assert.throws(() => inspect(record, fx.roots), /leaves credentials/);
  const twice = canonical(TENANT, [fx.records[0], { ...fx.records[0], id: "credential/zz-same-file" }]);
  assert.equal(twice.entries.length, 1, "one stored value is one record, so it is moved once");
});
