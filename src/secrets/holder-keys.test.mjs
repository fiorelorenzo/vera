// Each holder's own key: two people of one installation and the installation itself, a key service that does not answer, a wrapping key rotated (and stopped half way),
// a destroyed key and what a copy kept from before still opens, and an address that changes.
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyService } from "./key-service.fixture.mjs";
import { INSTALLATION, countPersonKeys, createKey, destroyPersonKeys, readHolders, renameAddress, retireWrappingKeys, rotateWrappingKey, unlockKeys, useKeyWrapper } from "./holder-keys.mjs";
import { credentialAad, envelopeInfo, keyId, loadKeyRing, open, openSealed, readCredential, resealEnvelope, seal, sealFor, vaultRingDir, writeVaultCredential } from "./vault.mjs";

const ID = "acme";
const ANNA = "anna@example.test";
const BRUNO = "bruno@example.test";
const connector = (name, owner, ref) => ({ name, ...(owner ? { owner } : {}), auth: { kind: "token", ref }, transport: { kind: "streamable-http", url: "https://mcp.example.test" } });
const tenant = {
  id: ID,
  credentials: { SHARED: {}, ANNA_TOKEN: {}, BRUNO_TOKEN: {} },
  servers: [connector("team", null, "SHARED"), connector("annas", ANNA, "ANNA_TOKEN"), connector("brunos", BRUNO, "BRUNO_TOKEN")],
};
const aadOf = (ref) => credentialAad(ID, ref);
const REFS = { installation: "SHARED", anna: "ANNA_TOKEN", bruno: "BRUNO_TOKEN" };

/** An installation with a sealed credential of its own and one of each of two people. */
async function machine(t, { service } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "holder-keys-"));
  const env = { VERA_VAULT_KEY_FILE: join(dir, "config", "vault.key") };
  if (service) {
    useKeyWrapper(service);
    t.after(() => useKeyWrapper(null));
    for (const owner of [null, { email: ANNA }, { email: BRUNO }]) await createKey(ID, owner, { env });
  }
  const file = (who) => join(dir, "credentials", `${who}.token`);
  for (const [who, ref] of Object.entries(REFS)) writeVaultCredential(file(who), `value-of-${who}`, { aad: aadOf(ref), tenant, env });
  const read = (who) => readCredential(file(who), { aad: aadOf(REFS[who]), tenant, env });
  const envelope = (who) => readFileSync(file(who), "utf8").trim();
  /** The key each holder seals with now, by who they are. */
  const keys = () => Object.fromEntries(Object.entries(readHolders(ID, { env }).holders).filter(([, h]) => !h.destroyed).map(([id, h]) => [id === INSTALLATION ? "installation" : h.names.addresses[0].split("@")[0], h.current]));
  return { dir, env, file, read, envelope, keys };
}

test("each person's secret is sealed with their own key, the installation's with its own, and neither opens what another's sealed", async (t) => {
  const { env, envelope, keys, read } = await machine(t);
  const made = keys();
  assert.equal(new Set(Object.values(made)).size, 3);
  for (const who of Object.keys(REFS)) assert.deepEqual([envelopeInfo(envelope(who)).kid, read(who)], [made[who], `value-of-${who}`]);
  // One person's envelope read under the other's name, as a file moved between their records would be.
  assert.throws(() => openSealed(seal("planted", { key: loadKeyRing({ env }).get(made.anna), aad: aadOf("BRUNO_TOKEN") }), { aad: aadOf("BRUNO_TOKEN"), tenant, env }), /sealed with the key of anna@example\.test, who does not own it/);
  // What was a person's and is everybody's now still opens, and is moved to the installation's key.
  const shared = seal("shared-now", { key: loadKeyRing({ env }).get(made.anna), aad: aadOf("SHARED") });
  assert.equal(openSealed(shared, { aad: aadOf("SHARED"), tenant, env }), "shared-now");
  assert.equal(envelopeInfo(resealEnvelope(shared, { aad: aadOf("SHARED"), tenant, env })).kid, made.installation);
  // What the installation sealed for a record that is a person's now opens, and is moved to their key at the next pass.
  const installations = seal("earlier", { key: loadKeyRing({ env }).get(made.installation), aad: aadOf("ANNA_TOKEN") });
  assert.equal(openSealed(installations, { aad: aadOf("ANNA_TOKEN"), tenant, env }), "earlier");
  assert.equal(envelopeInfo(resealEnvelope(installations, { aad: aadOf("ANNA_TOKEN"), tenant, env })).kid, made.anna);
  // And it is not moved to them either: a value goes from the installation to its owner, never from one person to another.
  assert.throws(() => resealEnvelope(seal("planted", { key: loadKeyRing({ env }).get(made.anna), aad: aadOf("BRUNO_TOKEN") }), { aad: aadOf("BRUNO_TOKEN"), tenant, env }), /it is not moved/);
  // A key of one installation id opens nothing under another's name.
  assert.throws(() => openSealed(seal("planted", { key: loadKeyRing({ env }).get(made.installation), aad: "initech/TOKEN" }), { aad: "initech/TOKEN", env }), /a holder's of another tenant id/);
});

test("the owner is what the record says, whatever the caller asks with", async (t) => {
  const { env, envelope } = await machine(t);
  // A tenant file of another installation cannot say whose a record of this one is.
  assert.throws(() => openSealed(envelope("anna"), { aad: aadOf("ANNA_TOKEN"), tenant: { ...tenant, id: "initech" }, env }), /can only be asked of the tenant file of acme/);
  // A connector that several people use is the installation's: its value is not one person's key to destroy.
  const shared = { ...tenant, servers: [...tenant.servers, connector("also", BRUNO, "ANNA_TOKEN")] };
  assert.equal(envelopeInfo(sealFor("x", { aad: aadOf("ANNA_TOKEN"), tenant: shared, env })).kid, readHolders(ID, { env }).holders[INSTALLATION].current);
  // So is one something else of the file also names.
  const provider = { ...tenant, providers: [{ name: "p", credential: "ANNA_TOKEN" }] };
  assert.equal(envelopeInfo(sealFor("x", { aad: aadOf("ANNA_TOKEN"), tenant: provider, env })).kid, readHolders(ID, { env }).holders[INSTALLATION].current);
});

test("a person known by their account id and by their address has one key", async (t) => {
  const { env, keys } = await machine(t);
  const own = sealFor("k", { aad: `${ID}/own-keys/u1.anthropic`, env, also: { email: ANNA } });
  assert.equal(envelopeInfo(own).kid, keys().anna);
  assert.equal(openSealed(own, { aad: `${ID}/own-keys/u1.anthropic`, env }), "k");
  // Their GitHub sign-in names the account alone, and is theirs still.
  assert.equal(envelopeInfo(sealFor("t", { aad: `${ID}/github-user/u1`, env })).kid, keys().anna);
  assert.throws(() => openSealed(own, { aad: `${ID}/github-user/u2`, env }), /who does not own it|sealed for/);
});

test("a copy of a holder's key cut short, which a release from before could not read, is made again at the next seal", async (t) => {
  const { env, keys } = await machine(t);
  const kid = keys().anna;
  const copy = join(vaultRingDir(env), `${kid}.key`);
  writeFileSync(copy, readFileSync(copy, "utf8").slice(0, 10));
  assert.equal(loadKeyRing({ env }).has(kid), false);
  sealFor("x", { aad: aadOf("ANNA_TOKEN"), tenant, env });
  assert.equal(keyId(loadKeyRing({ env }).get(kid)), kid);
});

test("a key service that does not answer: nothing is read, and the error says what did not answer", async (t) => {
  const service = createKeyService();
  const { env, read } = await machine(t, { service });
  useKeyWrapper(service); // another process: nothing is unlocked in it yet
  assert.throws(() => read("anna"), /is not unlocked, and the key service answers later/);
  await unlockKeys(ID, { env });
  assert.equal(read("anna"), "value-of-anna");
  service.away = true;
  await assert.rejects(unlockKeys(ID, { env }), /a key of acme was not unwrapped by the key service: the key service did not answer/);
  assert.throws(() => read("anna"), /not unlocked/, "what was held is let go before the service is asked again");
  assert.throws(() => writeVaultCredential(join(env.VERA_VAULT_KEY_FILE, "..", "x"), "v", { aad: aadOf("SHARED"), tenant, env }), /not unlocked/);
  service.away = false;
  await unlockKeys(ID, { env });
  assert.equal(read("installation"), "value-of-installation");
  assert.equal(loadKeyRing({ env }).size, 0, "no plain copy of a key is kept where a service wraps it");
});

test("with the wrapping key file gone, nothing is read and the error says where it was", async (t) => {
  const { env, read } = await machine(t);
  rmSync(join(vaultRingDir(env), "wrapping"), { recursive: true });
  assert.throws(() => read("anna"), /was not unwrapped by the wrapping key file: .*is not at .*vault-keys\/wrapping/);
});

test("a wrapping key rotation stopped half way leaves every value readable, and running it again finishes it with no further key", async (t) => {
  const service = createKeyService();
  const { env, read } = await machine(t, { service });
  const wrappedBy = () => Object.fromEntries(Object.entries(readHolders(ID, { env }).holders).map(([id, h]) => [id, Object.values(h.keys)[0].wrappedBy]));
  const before = wrappedBy();
  const wrap = service.wrap;
  let wraps = 0;
  service.wrap = async (...args) => {
    if ((wraps += 1) === 2) throw new Error("the machine went down");
    return wrap(...args);
  };
  await assert.rejects(rotateWrappingKey({ env }), /the machine went down/);
  service.wrap = wrap;
  assert.deepEqual(wrappedBy(), before, "the record is written whole or not at all");
  await unlockKeys(ID, { env });
  for (const who of Object.keys(REFS)) assert.equal(read(who), `value-of-${who}`);
  const report = await rotateWrappingKey({ env });
  assert.deepEqual([report.holders, report.rewrapped, report.resumed], [3, 3, true]);
  assert.equal((await retireWrappingKeys({ env })).length, 3, "one earlier version of each holder, and no third");
  await unlockKeys(ID, { env });
  for (const who of Object.keys(REFS)) assert.equal(read(who), `value-of-${who}`);
});

test("a rotation of the file's wrapping key rewraps every holder's key and changes no value", async (t) => {
  const { env, read, envelope } = await machine(t);
  const envelopes = Object.keys(REFS).map(envelope);
  const report = await rotateWrappingKey({ env });
  assert.deepEqual([report.holders, report.rewrapped, report.resumed], [3, 3, false]);
  assert.equal(readdirSync(join(vaultRingDir(env), "wrapping")).filter((n) => n.endsWith(".key")).length, 2);
  assert.equal((await retireWrappingKeys({ env })).length, 1);
  for (const who of Object.keys(REFS)) assert.equal(read(who), `value-of-${who}`);
  assert.deepEqual(Object.keys(REFS).map(envelope), envelopes);
});

test("a person's key destroyed: nothing it sealed is read again, by this release or one before, and everybody else is untouched", async (t) => {
  const { dir, env, read, envelope, keys } = await machine(t);
  const kid = keys().anna;
  assert.ok(loadKeyRing({ env }).has(kid), "a release from before these keys finds it in the ring");
  cpSync(join(dir, "config"), join(dir, "backup"), { recursive: true });

  const destroyed = await destroyPersonKeys(ID, { userId: "u9", addresses: [ANNA] }, { env });
  assert.deepEqual([destroyed.holders.length, destroyed.keys, destroyed.revoked], [1, [kid], false]);
  assert.throws(() => read("anna"), /the key of a person of acme was destroyed/);
  assert.equal(loadKeyRing({ env }).has(kid), false, "no copy of it is left in the ring");
  assert.equal(existsSync(join(vaultRingDir(env), `${kid}.key`)), false);
  assert.equal(JSON.stringify(readHolders(ID, { env })).includes(ANNA), false, "the record keeps no name of theirs");
  assert.equal(read("bruno"), "value-of-bruno");
  assert.equal(read("installation"), "value-of-installation");
  assert.deepEqual((await destroyPersonKeys(ID, { userId: "u9", addresses: [ANNA] }, { env })).holders, [], "asking again finds nothing left");
  // Somebody who comes back under that address gets a key of their own, and nothing of the earlier one.
  const again = sealFor("x", { aad: aadOf("ANNA_TOKEN"), tenant, env });
  assert.notEqual(envelopeInfo(again).kid, kid);

  // With the file at home, a copy of the configuration from before (a backup) holds the wrapped key and its wrapping key: it still opens.
  const restored = { VERA_VAULT_KEY_FILE: join(dir, "backup", "vault.key") };
  assert.equal(openSealed(envelope("anna"), { aad: aadOf("ANNA_TOKEN"), tenant, env: restored }), "value-of-anna");
});

test("a destroyed key with a key service: a copy of the wrapped key from before opens nothing either", async (t) => {
  const service = createKeyService();
  const { dir, env, envelope } = await machine(t, { service });
  const sealed = envelope("anna");
  cpSync(join(dir, "config"), join(dir, "backup"), { recursive: true });
  assert.equal((await destroyPersonKeys(ID, { userId: "u9", addresses: [ANNA] }, { env })).revoked, true);
  const restored = { VERA_VAULT_KEY_FILE: join(dir, "backup", "vault.key") };
  await assert.rejects(unlockKeys(ID, { env: restored }), /was not unwrapped by the key service/);
  assert.throws(() => openSealed(sealed, { aad: aadOf("ANNA_TOKEN"), tenant, env: restored }), /not unlocked/);
});

test("an address that changes keeps the person's secrets open under the new one, and only theirs", async (t) => {
  const { env, envelope } = await machine(t);
  const moved = { ...tenant, servers: [connector("team", null, "SHARED"), connector("annas", "new@example.test", "ANNA_TOKEN"), connector("brunos", BRUNO, "BRUNO_TOKEN")] };
  const readMoved = () => openSealed(envelope("anna"), { aad: aadOf("ANNA_TOKEN"), tenant: moved, env });
  assert.throws(readMoved, /who does not own it: if their address changed by hand, `veractl vault rename --tenant acme --from anna@example\.test --to new@example\.test`/);
  assert.equal(renameAddress(ID, ANNA, BRUNO, { env }).renamed, 0, "somebody else's address is not taken over");
  const change = renameAddress(ID, ANNA, "new@example.test", { env });
  assert.equal(readMoved(), "value-of-anna");
  change.finish();
  assert.equal(readMoved(), "value-of-anna");
  assert.throws(() => openSealed(envelope("anna"), { aad: aadOf("ANNA_TOKEN"), tenant, env }), /who does not own it/, "the old address is nobody's now");
});

test("an address typed over by hand, with a key already made under the new one, is joined to the old one only when the operator says so", async (t) => {
  const { env, envelope } = await machine(t);
  const moved = { ...tenant, credentials: { ...tenant.credentials, AGAIN: {} }, servers: [connector("team", null, "SHARED"), connector("annas", "new@example.test", "ANNA_TOKEN"), connector("again", "new@example.test", "AGAIN"), connector("brunos", BRUNO, "BRUNO_TOKEN")] };
  const again = sealFor("typed-again", { aad: aadOf("AGAIN"), tenant: moved, env });
  const readMoved = () => openSealed(envelope("anna"), { aad: aadOf("ANNA_TOKEN"), tenant: moved, env });
  assert.equal(renameAddress(ID, ANNA, "new@example.test", { env }).renamed, 0);
  assert.throws(readMoved, /with `--join`/);
  renameAddress(ID, ANNA, "new@example.test", { env, join: true }).finish();
  assert.equal(readMoved(), "value-of-anna");
  assert.equal(openSealed(again, { aad: aadOf("AGAIN"), tenant: moved, env }), "typed-again");
});

test("an erasure cut off after the record said a key was destroyed is finished by the next one, which leaves no copy of it", async (t) => {
  const { env, keys } = await machine(t);
  const kid = keys().anna;
  const copy = join(vaultRingDir(env), `${kid}.key`);
  const kept = readFileSync(copy);
  await destroyPersonKeys(ID, { userId: "u9", addresses: [ANNA] }, { env });
  writeFileSync(copy, kept);
  assert.equal(countPersonKeys(ID, { userId: "u9", addresses: [ANNA] }, { env }), 1, "a copy left behind is something left");
  await destroyPersonKeys(ID, { userId: "u9", addresses: [ANNA] }, { env });
  assert.equal(existsSync(copy), false);
  assert.equal(countPersonKeys(ID, { userId: "u9", addresses: [ANNA] }, { env }), 0);
});

test("a holder's key cannot stand in for another under the same record, and an id that is no tenant's is refused", async (t) => {
  const { env, envelope, keys } = await machine(t);
  const key = loadKeyRing({ env }).get(keys().anna);
  assert.equal(open(envelope("anna"), { key, aad: aadOf("ANNA_TOKEN") }), "value-of-anna");
  assert.equal(keyId(key), envelopeInfo(envelope("anna")).kid);
  assert.throws(() => sealFor("x", { aad: "../secret-index", env }), /is no tenant id/);
});
