// LOR-1148: the index's stores, `rekey` and `status`: every sealed value moves to the new key, an envelope of an old key keeps opening, and a rekey stopped half way loses nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, inspect, openSecretIndex } from "./secret-index.mjs";
import { dropRetiredKeys, pendingRekey, rekey, vaultStatus } from "./secret-rekey.mjs";
import { credentialAad, envelopeInfo, keyId, loadKeyRing, loadVaultKey, openSealed, seal, stageVaultKey, vaultRingDir, writeFileAtomic } from "./vault.mjs";
import { sealV1 } from "./vault-v1.fixture.mjs";

const TENANT = "t1";
// Invented per run: nothing here may be read by a secret scanner as a key.
const val = (name) => `value-of-${name}-${Math.random().toString(36).slice(2)}`;

/** A small installation of every kind of store: the values it holds, sealed the way an old and a new release sealed them. */
function install({ v1 = ["a", "b"], v2 = ["c"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rekey-"));
  const env = { ASSISTANT_VAULT_KEY_FILE: join(dir, "config", "vault.key") };
  const key = loadVaultKey({ env, create: true });
  const roots = { credentials: join(dir, "cred"), clients: join(dir, "clients"), github: join(dir, "github"), data: join(dir, "data") };
  for (const root of Object.values(roots)) mkdirSync(root, { recursive: true });
  const values = new Map();
  const records = [];
  const file = (name, how) => {
    const value = val(name);
    const aad = credentialAad(TENANT, name);
    writeFileSync(join(roots.credentials, `${name}.token`), `${(how === 1 ? sealV1 : seal)(value, { key, aad })}\n`, { mode: 0o600 });
    values.set(name, { value, aad });
    records.push({ id: `credential/${name}`, type: "token", class: "shared", owner: null, roles: [], origin: "credential", note: null, store: { kind: "sealed-file", root: "credentials", path: `${name}.token`, aad } });
  };
  for (const name of v1) file(name, 1);
  for (const name of v2) file(name, 2);
  // A bare value, an alias, a container's own file and an envelope inside a JSON record.
  writeFileSync(join(roots.credentials, "plain.token"), "a-bare-value\n", { mode: 0o600 });
  records.push({ id: "credential/plain", type: "token", class: "shared", owner: null, roles: [], origin: "credential", note: null, store: { kind: "sealed-file", root: "credentials", path: "plain.token", aad: credentialAad(TENANT, "plain") } });
  records.push({ id: "machine-key/alias", type: "token", class: "personal", owner: "o@example.test", roles: [], origin: "machine-key", note: null, store: { kind: "alias", of: "credential/a" } });
  mkdirSync(join(roots.data, "gws-accounts"), { recursive: true });
  writeFileSync(join(roots.data, "gws-accounts", "me.json"), '{"token":"container-held"}\n');
  records.push({ id: "hosted/gws/sign-in", type: "hosted-account", class: "shared", owner: null, roles: [], origin: "hosted", note: null, store: { kind: "container", where: "gws-accounts", root: "data", path: "gws-accounts/me.json" } });
  const appValue = JSON.stringify({ clientSecret: val("client"), privateKey: val("pem") });
  const appAad = credentialAad(TENANT, "github-app");
  writeFileSync(join(roots.github, "app.json"), `${JSON.stringify({ version: 1, host: "github.com", id: 7, clientId: "Iv1.fixture", secrets: sealV1(appValue, { key, aad: appAad }) }, null, 2)}\n`);
  values.set("github-app", { value: appValue, aad: appAad });
  records.push({ id: "github/app", type: "github-app", class: "shared", owner: null, roles: [], origin: "github", note: null, store: { kind: "sealed-field", root: "github", path: "app.json", field: "secrets", aad: appAad } });
  const index = openSecretIndex({ file: join(dir, "state", "secret-index.sealed"), tenantId: TENANT, env });
  index.write(records);
  return { dir, env, key, roots, values, records: canonical(TENANT, records).entries, index };
}

/** Every value of the installation, read through the ring as a service would. */
function readAll(fx) {
  const out = new Map();
  for (const record of fx.records) {
    if (record.store.kind === "sealed-file" && record.id !== "credential/plain") out.set(record.id.split("/").pop(), openSealed(readFileSync(join(fx.roots[record.store.root], record.store.path), "utf8").trim(), { aad: record.store.aad, env: fx.env }));
    if (record.store.kind === "sealed-field") out.set("github-app", openSealed(JSON.parse(readFileSync(join(fx.roots.github, record.store.path), "utf8"))[record.store.field], { aad: record.store.aad, env: fx.env }));
  }
  return out;
}

const expectIntact = (fx) => {
  const read = readAll(fx);
  for (const [name, { value }] of fx.values) assert.equal(read.get(name), value, `${name} still opens to its value`);
};

test("a rekey moves every sealed value to the new key, leaves what the vault does not seal exactly as it was, and seals the index under the new key", () => {
  const fx = install();
  const oldKid = keyId(fx.key);
  const plainBefore = readFileSync(join(fx.roots.credentials, "plain.token"), "utf8");
  const containerBefore = readFileSync(join(fx.roots.data, "gws-accounts", "me.json"), "utf8");
  const before = vaultStatus({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  assert.deepEqual([before.counts.vault, before.counts.v1, before.counts.v2, before.counts.plain, before.counts.alias, before.counts.container], [4, 3, 1, 1, 1, 1]);
  assert.deepEqual(fx.index.sealing(), { version: 2, kid: oldKid });

  const report = rekey({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  const newKid = keyId(loadVaultKey({ env: fx.env }));
  assert.notEqual(newKid, oldKid);
  assert.deepEqual([report.from, report.to, report.rotated, report.resumed, report.rekeyed, report.failed, report.leftover], [oldKid, newKid, true, false, 4, [], []]);
  assert.equal(report.skipped, 3, "the bare value, the alias and the container's file are not the vault's");
  expectIntact(fx);
  const after = vaultStatus({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  assert.deepEqual(after.byKey, { [newKid]: 4 });
  assert.equal(after.counts.v1, 0);
  assert.deepEqual(fx.index.sealing(), { version: 2, kid: newKid });
  assert.equal(readFileSync(join(fx.roots.credentials, "plain.token"), "utf8"), plainBefore);
  assert.equal(readFileSync(join(fx.roots.data, "gws-accounts", "me.json"), "utf8"), containerBefore);
  assert.equal(JSON.parse(readFileSync(join(fx.roots.github, "app.json"), "utf8")).clientId, "Iv1.fixture", "the rest of a record is kept");
  assert.equal(pendingRekey(fx.env), null);
  assert.deepEqual(fx.index.read().entries.map((e) => e.id), fx.records.map((e) => e.id), "the index still lists every secret");
});

test("an envelope sealed under the old key still opens after a rekey, until the old key is dropped, and only then", () => {
  const fx = install();
  const [a] = fx.records;
  const oldText = readFileSync(join(fx.roots.credentials, a.store.path), "utf8").trim();
  rekey({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  assert.equal(openSealed(oldText, { aad: a.store.aad, env: fx.env }), fx.values.get("a").value, "a copy taken before the rekey, v1, opens through the ring");
  const v2Old = seal("old-copy", { key: fx.key, aad: "x/y" });
  assert.equal(envelopeInfo(v2Old).kid, keyId(fx.key));
  assert.equal(openSealed(v2Old, { aad: "x/y", env: fx.env }), "old-copy", "a v2 envelope names the old key id and the ring has it");
  const { dropped, blocked } = dropRetiredKeys({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  assert.deepEqual([dropped, blocked], [[keyId(fx.key)], []]);
  assert.throws(() => openSealed(v2Old, { aad: "x/y", env: fx.env }), /does not hold/);
  expectIntact(fx);
});

test("a rekey stopped half way loses no entry: every value opens, and running it again finishes the same rekey without a third key", () => {
  const fx = install({ v1: ["a", "b", "d"], v2: ["c", "e"] });
  const oldKid = keyId(fx.key);
  let handled = 0;
  assert.throws(
    () => rekey({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index, afterEntry: () => { if ((handled += 1) === 3) throw new Error("the machine went down"); } }),
    /the machine went down/,
  );
  const stopped = pendingRekey(fx.env);
  assert.equal(stopped.from, oldKid);
  expectIntact(fx);
  const mid = vaultStatus({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  assert.equal(mid.rekeyUnderWay.to, stopped.to);
  assert.ok(Object.keys(mid.byKey).length > 1, "some values moved and some not");
  assert.deepEqual(mid.active, stopped.to, "the new key was already the active one, so nothing new is sealed with the old");
  assert.equal(loadKeyRing({ env: fx.env }).size, 2);

  const finished = rekey({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  assert.deepEqual([finished.resumed, finished.rotated, finished.to, finished.failed, finished.leftover], [true, false, stopped.to, [], []]);
  assert.equal(readdirSync(vaultRingDir(fx.env)).filter((n) => n.endsWith(".key")).length, 2, "no third key");
  assert.deepEqual(vaultStatus({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index }).byKey, { [stopped.to]: 6 });
  assert.equal(pendingRekey(fx.env), null);
  expectIntact(fx);
  // Once done, a rekey that is asked for is a new one.
  const again = rekey({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  assert.deepEqual([again.rotated, again.resumed, again.rekeyed], [true, false, 6]);
  expectIntact(fx);
});

test("a rekey stopped between the new key being written and it being made active finishes the same way", () => {
  const fx = install();
  // What the first steps of a rekey leave: both keys in the ring, the marker written, and vault.key still the old key.
  const staged = stageVaultKey({ env: fx.env });
  writeFileAtomic(join(vaultRingDir(fx.env), "rekey.json"), `${JSON.stringify(staged)}\n`);
  expectIntact(fx);
  assert.equal(keyId(loadVaultKey({ env: fx.env })), staged.from);
  const report = rekey({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  assert.deepEqual([report.resumed, report.from, report.to, report.rekeyed, report.failed], [true, staged.from, staged.to, 4, []]);
  assert.equal(keyId(loadVaultKey({ env: fx.env })), staged.to, "the new key became the active one");
  assert.equal(loadKeyRing({ env: fx.env }).size, 2);
  expectIntact(fx);
});

test("a value that does not open stays where it is, is named, keeps the old key and blocks dropping it; the rest still moves", () => {
  const fx = install();
  const broken = fx.records.find((r) => r.id === "credential/b");
  writeFileAtomic(join(fx.roots.credentials, broken.store.path), `${seal("x", { key: Buffer.alloc(32, 9), aad: broken.store.aad })}\n`);
  const report = rekey({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index, dropOld: true });
  assert.deepEqual(report.failed.map((f) => f.id), ["credential/b"]);
  assert.match(report.failed[0].error, /does not hold/);
  assert.equal(report.rekeyed, 3);
  assert.deepEqual(report.dropped, [], "nothing is dropped after a failure");
  assert.ok(pendingRekey(fx.env), "the rekey is still under way");
  assert.equal(loadKeyRing({ env: fx.env }).size, 2);
  const read = readAll({ ...fx, records: fx.records.filter((r) => r.id !== "credential/b") });
  assert.equal(read.get("a"), fx.values.get("a").value);
  const blocked = dropRetiredKeys({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index });
  assert.ok(blocked.blocked.includes("credential/b") && blocked.blocked.includes("a rekey under way"));
});

test("with no new key, a rekey turns every v1 envelope into a v2 one under the active key and touches nothing else", () => {
  const fx = install();
  const report = rekey({ records: fx.records, roots: fx.roots, env: fx.env, index: fx.index, rotate: false });
  assert.deepEqual([report.rotated, report.from, report.to, report.rekeyed, report.current], [false, keyId(fx.key), keyId(fx.key), 3, 1]);
  assert.deepEqual(vaultStatus({ records: fx.records, roots: fx.roots, env: fx.env }).byKey, { [keyId(fx.key)]: 4 });
  assert.equal(existsSync(vaultRingDir(fx.env)), false, "no ring was made");
  expectIntact(fx);
  assert.deepEqual(rekey({ records: fx.records, roots: fx.roots, env: fx.env, rotate: false }).rekeyed, 0, "idempotent");
});

test("an installation that seals nothing has no key to change, and a rekey does not make one", () => {
  const dir = mkdtempSync(join(tmpdir(), "rekey-none-"));
  const env = { ASSISTANT_VAULT_KEY_FILE: join(dir, "vault.key") };
  const roots = { credentials: dir };
  writeFileSync(join(dir, "plain.token"), "bare\n");
  const records = [{ id: "credential/plain", type: "token", class: "shared", owner: null, roles: [], origin: "credential", note: null, store: { kind: "sealed-file", root: "credentials", path: "plain.token", aad: "t/plain" } }];
  const report = rekey({ records, roots, env });
  assert.equal(report.to, null);
  assert.equal(existsSync(join(dir, "vault.key")), false);
  assert.equal(inspect(records[0], roots).scheme, "plain");
  assert.equal(vaultStatus({ records, roots, env }).active, null);
});

test("an index record cannot name a file outside its root, and a record is listed once per place it stores a value", () => {
  const fx = install();
  const record = { ...fx.records[0], store: { ...fx.records[0].store, path: "../escape.token" } };
  assert.throws(() => inspect(record, fx.roots), /leaves credentials/);
  const twice = canonical(TENANT, [fx.records[0], { ...fx.records[0], id: "credential/zz-same-file" }]);
  assert.equal(twice.entries.length, 1, "one stored value is one record, so it is moved once");
});
