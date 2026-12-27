// Each tenant's own key: two tenants of one machine, a key service that does not answer, a wrapping key rotated (and stopped half way), a destroyed key and what a copy
// kept from before still opens.
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyService } from "./key-service.fixture.mjs";
import { createTenantKey, destroyTenantKey, readTenantRecord, retireWrappingKeys, rotateWrappingKey, unlockTenantKeys, useKeyWrapper } from "./tenant-keys.mjs";
import { credentialAad, envelopeInfo, keyId, loadKeyRing, open, openSealed, readCredential, seal, sealFor, vaultRingDir, writeVaultCredential } from "./vault.mjs";

/** A machine with a sealed credential for each of two tenants. */
async function machine(t, { service } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tenant-keys-"));
  const env = { VERA_VAULT_KEY_FILE: join(dir, "config", "vault.key") };
  if (service) {
    useKeyWrapper(service);
    t.after(() => useKeyWrapper(null));
  }
  const held = {};
  for (const tenant of ["acme", "globex"]) {
    if (service) await createTenantKey(tenant, { env });
    const file = join(dir, "credentials", tenant, "token");
    writeVaultCredential(file, `value-of-${tenant}`, { aad: credentialAad(tenant, "TOKEN"), env });
    held[tenant] = { file, aad: credentialAad(tenant, "TOKEN"), value: `value-of-${tenant}` };
  }
  const read = (tenant) => readCredential(held[tenant].file, { aad: held[tenant].aad, env });
  const envelope = (tenant) => readFileSync(held[tenant].file, "utf8").trim();
  return { dir, env, held, read, envelope };
}

test("each tenant seals with its own key, and neither opens what the other sealed", async (t) => {
  const { env, held, read, envelope } = await machine(t);
  const [a, g] = ["acme", "globex"].map((id) => readTenantRecord(id, { env }).current);
  assert.notEqual(a, g);
  assert.equal(envelopeInfo(envelope("acme")).kid, a);
  assert.equal(read("acme"), "value-of-acme");
  assert.equal(read("globex"), "value-of-globex");
  // Another tenant's name, as a file moved between their folders would be read.
  assert.throws(() => openSealed(envelope("acme"), { aad: held.globex.aad, env }), /another tenant.s/);
  // And a value sealed for one by name is not the other's key either.
  assert.equal(envelopeInfo(sealFor("x", { aad: credentialAad("globex", "OTHER"), env })).kid, g);
  // A value sealed with one tenant's key under the other's name does not open, although the ring holds a copy of that key for a release from before.
  const theirs = seal("planted", { key: loadKeyRing({ env }).get(g), aad: held.acme.aad });
  assert.throws(() => openSealed(theirs, { aad: held.acme.aad, env }), /another tenant's/);
  assert.throws(() => openSealed(seal("planted", { key: loadKeyRing({ env }).get(g), aad: "initech/TOKEN" }), { aad: "initech/TOKEN", env }), /another tenant's/, "nor for a tenant with no key yet");
});

test("a copy of a tenant key cut short, which a release from before could not read, is made again at the next seal", async (t) => {
  const { env, held } = await machine(t);
  const kid = readTenantRecord("acme", { env }).current;
  const copy = join(vaultRingDir(env), `${kid}.key`);
  writeFileSync(copy, readFileSync(copy, "utf8").slice(0, 10));
  assert.equal(loadKeyRing({ env }).has(kid), false);
  sealFor("x", { aad: held.acme.aad, env });
  assert.equal(keyId(loadKeyRing({ env }).get(kid)), kid);
});

test("a key service that does not answer: nothing is read, and the error says which tenant and what did not answer", async (t) => {
  const service = createKeyService();
  const { env, read } = await machine(t, { service });
  useKeyWrapper(service); // another process: nothing is unlocked in it yet
  await unlockTenantKeys("acme", { env });
  assert.equal(read("acme"), "value-of-acme");
  assert.throws(() => read("globex"), /globex is not unlocked, and the key service answers later/);
  service.away = true;
  await assert.rejects(unlockTenantKeys("acme", { env }), /the key of tenant acme was not unwrapped by the key service: the key service did not answer/);
  assert.throws(() => read("acme"), /not unlocked/, "what was held is let go before the service is asked again");
  assert.throws(() => writeVaultCredential(join(env.VERA_VAULT_KEY_FILE, "..", "x"), "v", { aad: credentialAad("acme", "X"), env }), /not unlocked/);
  service.away = false;
  await unlockTenantKeys("acme", { env });
  assert.equal(read("acme"), "value-of-acme");
  assert.equal(loadKeyRing({ env }).size, 0, "no plain copy of a tenant key is kept where a service wraps it");
});

test("with the wrapping key file gone, nothing is read and the error says where it was", async (t) => {
  const { env, read } = await machine(t);
  rmSync(join(vaultRingDir(env), "wrapping"), { recursive: true });
  assert.throws(() => read("acme"), /was not unwrapped by the wrapping key file: .*is not at .*vault-keys\/wrapping/);
});

test("a wrapping key rotation stopped half way leaves every value readable, and running it again finishes it with no further key", async (t) => {
  const service = createKeyService();
  const { env, read } = await machine(t, { service });
  const before = Object.fromEntries(["acme", "globex"].map((id) => [id, readTenantRecord(id, { env })]));
  const wrap = service.wrap;
  let wraps = 0;
  service.wrap = async (...args) => {
    if ((wraps += 1) === 2) throw new Error("the machine went down");
    return wrap(...args);
  };
  await assert.rejects(rotateWrappingKey({ env }), /the machine went down/);
  service.wrap = wrap;
  const wrappedBy = (id) => Object.values(readTenantRecord(id, { env }).keys)[0].wrappedBy;
  const half = ["acme", "globex"].filter((id) => wrappedBy(id) !== Object.values(before[id].keys)[0].wrappedBy);
  assert.equal(half.length, 1, "one record moved and one did not");
  for (const id of ["acme", "globex"]) {
    await unlockTenantKeys(id, { env });
    assert.equal(read(id), `value-of-${id}`);
  }
  const report = await rotateWrappingKey({ env });
  assert.deepEqual([report.resumed, report.rewrapped], [true, 1]);
  for (const id of ["acme", "globex"]) assert.equal(wrappedBy(id), await service.current(id));
  assert.equal((await retireWrappingKeys({ env })).length, 2, "one earlier version of each tenant, and no third");
  for (const id of ["acme", "globex"]) {
    await unlockTenantKeys(id, { env });
    assert.equal(read(id), `value-of-${id}`);
  }
});

test("a rotation of the file's wrapping key rewraps every tenant's key and changes no value", async (t) => {
  const { env, read, envelope } = await machine(t);
  const envelopes = [envelope("acme"), envelope("globex")];
  const report = await rotateWrappingKey({ env });
  assert.deepEqual([report.tenants.sort(), report.rewrapped, report.resumed], [["acme", "globex"], 2, false]);
  assert.equal(readdirSync(join(vaultRingDir(env), "wrapping")).filter((n) => n.endsWith(".key")).length, 2);
  assert.equal((await retireWrappingKeys({ env })).length, 1);
  assert.equal(read("acme"), "value-of-acme");
  assert.equal(read("globex"), "value-of-globex");
  assert.deepEqual([envelope("acme"), envelope("globex")], envelopes);
});

test("a destroyed key: nothing it sealed is read or sealed again, by this release or one before, and the other tenant is untouched", async (t) => {
  const { dir, env, read, envelope } = await machine(t);
  const kid = readTenantRecord("acme", { env }).current;
  assert.ok(loadKeyRing({ env }).has(kid), "a release from before tenant keys finds it in the ring");
  cpSync(join(dir, "config"), join(dir, "backup"), { recursive: true });

  assert.deepEqual(await destroyTenantKey("acme", { env }), { keys: [kid], revoked: false });
  assert.throws(() => read("acme"), /the key of tenant acme was destroyed/);
  assert.throws(() => writeVaultCredential(join(dir, "new"), "v", { aad: credentialAad("acme", "NEW"), env }), /destroyed/);
  assert.equal(loadKeyRing({ env }).has(kid), false, "no copy of it is left in the ring");
  assert.equal(existsSync(join(vaultRingDir(env), `${kid}.key`)), false);
  assert.equal(read("globex"), "value-of-globex");
  assert.deepEqual(await destroyTenantKey("acme", { env }), { keys: [kid], revoked: false }, "running it again finishes it");

  // With the file at home, a copy of the configuration from before (a backup) holds the wrapped key and its wrapping key: it still opens.
  const restored = { VERA_VAULT_KEY_FILE: join(dir, "backup", "vault.key") };
  assert.equal(openSealed(envelope("acme"), { aad: credentialAad("acme", "TOKEN"), env: restored }), "value-of-acme");
});

test("a destroyed key with a key service: a copy of the wrapped key from before opens nothing either", async (t) => {
  const service = createKeyService();
  const { dir, env, envelope } = await machine(t, { service });
  const sealed = envelope("acme");
  cpSync(join(dir, "config"), join(dir, "backup"), { recursive: true });
  assert.equal((await destroyTenantKey("acme", { env })).revoked, true);
  const restored = { VERA_VAULT_KEY_FILE: join(dir, "backup", "vault.key") };
  assert.ok(readTenantRecord("acme", { env: restored }).keys, "the copy still holds the wrapped key");
  await assert.rejects(unlockTenantKeys("acme", { env: restored }), /was not unwrapped by the key service/);
  assert.throws(() => openSealed(sealed, { aad: credentialAad("acme", "TOKEN"), env: restored }), /not unlocked/);
});

test("a tenant key cannot stand in for another under the same record, and an id that is no tenant's is refused", async (t) => {
  const { env, held, envelope } = await machine(t);
  const key = loadKeyRing({ env }).get(readTenantRecord("acme", { env }).current);
  assert.equal(open(envelope("acme"), { key, aad: held.acme.aad }), "value-of-acme");
  assert.equal(keyId(key), envelopeInfo(envelope("acme")).kid);
  assert.throws(() => sealFor("x", { aad: "../escape/x", env }), /is no tenant id/);
});
