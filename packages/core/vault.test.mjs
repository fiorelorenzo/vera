import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialAad, envelopeInfo, forgetRetiredKeys, isEnvelope, keyId, loadKeyRing, loadVaultKey, open, openSealed, readCredential, rotateVaultKey, seal, vaultKeyFile, vaultRingDir, writeVaultCredential } from "./vault.mjs";
import { sealV1 } from "./vault-v1.fixture.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "vault-test-"));

test("a sealed value opens only for the tenant and name it was sealed for", () => {
  const dir = scratch();
  const env = { ASSISTANT_VAULT_KEY_FILE: join(dir, "vault.key") };
  const key = loadVaultKey({ env, create: true });
  const envelope = seal("s3cret-value", { key, aad: credentialAad("t1", "A") });
  assert.ok(isEnvelope(envelope));
  assert.ok(!envelope.includes("s3cret"));
  assert.equal(open(envelope, { key, aad: credentialAad("t1", "A") }), "s3cret-value");
  assert.throws(() => open(envelope, { key, aad: credentialAad("t1", "B") }), /does not open/);
  assert.throws(() => open(envelope, { key, aad: credentialAad("t2", "A") }), /does not open/);
  assert.notEqual(seal("s3cret-value", { key, aad: "x" }), seal("s3cret-value", { key, aad: "x" }), "a fresh IV each time");
  const tampered = `${envelope.slice(0, -4)}AAAA`;
  assert.throws(() => open(tampered, { key, aad: credentialAad("t1", "A") }), /does not open/);
  assert.throws(() => open("assistant-vault:v1:AAAA", { key, aad: "x" }), /truncated/);
});

test("the key file is created once, 0600, and a loose one is refused", () => {
  const dir = scratch();
  const env = { ASSISTANT_VAULT_KEY_FILE: join(dir, "sub", "vault.key") };
  assert.throws(() => loadVaultKey({ env }), /no key file/);
  const key = loadVaultKey({ env, create: true });
  assert.equal(key.length, 32);
  assert.equal(statSync(vaultKeyFile(env)).mode & 0o777, 0o600);
  assert.deepEqual(loadVaultKey({ env, create: true }), key, "never replaced");
  chmodSync(vaultKeyFile(env), 0o644);
  assert.throws(() => loadVaultKey({ env }), /readable by group or others/);
  chmodSync(vaultKeyFile(env), 0o600);
  writeFileSync(vaultKeyFile(env), "c2hvcnQ=\n", { mode: 0o600 });
  assert.throws(() => loadVaultKey({ env }), /32-byte/);
});

test("readCredential reads a hand-made file as it always was, and a vault file by name", () => {
  const dir = scratch();
  const env = { ASSISTANT_VAULT_KEY_FILE: join(dir, "vault.key") };
  writeFileSync(join(dir, "plain.token"), "  plain-token\n");
  assert.equal(readCredential(join(dir, "plain.token")), "plain-token");
  const file = join(dir, "sealed.token");
  writeVaultCredential(file, "sealed-token", { aad: credentialAad("t", "REF"), env });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(readFileSync(file, "utf8"), /^assistant-vault:v2:[0-9a-f]{16}:/, "a new value names the key it was sealed with");
  assert.equal(readCredential(file, { aad: credentialAad("t", "REF"), env }), "sealed-token");
  assert.throws(() => readCredential(file, { env }), /by name/);
  assert.throws(() => readCredential(file, { aad: credentialAad("t", "REF"), env: { ASSISTANT_VAULT_KEY_FILE: join(dir, "missing.key") } }), /no key file/);
});

test("an empty or oversized credential is not sealed", () => {
  const dir = scratch();
  const key = loadVaultKey({ env: { ASSISTANT_VAULT_KEY_FILE: join(dir, "k") }, create: true });
  assert.throws(() => seal("", { key, aad: "x" }), /empty/);
  assert.throws(() => seal("x".repeat(17 * 1024), { key, aad: "x" }), /at most/);
});

test("an empty or partial key file is replaced once, under a lock, and a whole one never is", () => {
  const dir = scratch();
  const env = { ASSISTANT_VAULT_KEY_FILE: join(dir, "vault.key") };
  writeFileSync(vaultKeyFile(env), "", { mode: 0o600 });
  assert.throws(() => loadVaultKey({ env }), /does not hold a 32-byte key/);
  const key = loadVaultKey({ env, create: true });
  assert.equal(key.length, 32);
  assert.deepEqual(loadVaultKey({ env, create: true }), key);
  assert.deepEqual(loadVaultKey({ env }), key);
  writeFileSync(vaultKeyFile(env), "c2hvcnQ=\n", { mode: 0o600 });
  assert.equal(loadVaultKey({ env, create: true }).length, 32);
  assert.equal(existsSync(`${vaultKeyFile(env)}.lock`), false, "the lock is released");
  assert.equal(readdirSync(dir).filter((n) => n.endsWith(".tmp")).length, 0, "no temp file is left");
});

test("processes racing to create the key all end up with the same, whole key", async () => {
  const dir = scratch();
  const file = join(dir, "vault.key");
  const code = `import("${new URL("./vault.mjs", import.meta.url).href}").then((m) => { process.stdout.write(m.loadVaultKey({ env: { ASSISTANT_VAULT_KEY_FILE: ${JSON.stringify(file)} }, create: true }).toString("hex")); });`;
  const run = () => new Promise((resolve, reject) => execFile(process.execPath, ["-e", code], (err, out) => (err ? reject(err) : resolve(out))));
  const keys = await Promise.all(Array.from({ length: 8 }, run));
  assert.equal(new Set(keys).size, 1);
  assert.equal(keys[0].length, 64);
  assert.equal(Buffer.from(readFileSync(file, "utf8").trim(), "base64").toString("hex"), keys[0]);
});

// ---- LOR-1148: the envelope names its key, v1 keeps opening, and the ring holds what a rotation retired ------------------------------------------------

test("a v2 envelope names the key that sealed it and refuses another, while a v1 envelope, which names none, still opens", () => {
  const dir = scratch();
  const env = { ASSISTANT_VAULT_KEY_FILE: join(dir, "vault.key") };
  const key = loadVaultKey({ env, create: true });
  const aad = credentialAad("t", "REF");
  const v2 = seal("value-two", { key, aad });
  assert.deepEqual({ ...envelopeInfo(v2), body: undefined }, { version: 2, kid: keyId(key), body: undefined });
  assert.equal(keyId(key).length, 16);
  assert.notEqual(keyId(key), keyId(Buffer.alloc(32, 1)));
  assert.throws(() => open(v2, { key: Buffer.alloc(32, 1), aad }), /sealed with key [0-9a-f]{16}, not the key given/);
  const v1 = sealV1("value-one", { key, aad });
  assert.deepEqual({ ...envelopeInfo(v1), body: undefined }, { version: 1, kid: null, body: undefined });
  assert.equal(open(v1, { key, aad }), "value-one");
  assert.equal(openSealed(v1, { aad, env }), "value-one");
  assert.equal(envelopeInfo("assistant-vault:v2:not-a-key-id:AAAA"), null);
  assert.equal(envelopeInfo("a bare value"), null);
  const file = join(dir, "old.token");
  writeFileSync(file, `${v1}\n`, { mode: 0o600 });
  assert.equal(readCredential(file, { aad, env }), "value-one", "a file written by an earlier release is read as before");
});

test("rotating the key keeps the old one in the ring: a value sealed under either opens, and the new key seals from then on", () => {
  const dir = scratch();
  const env = { ASSISTANT_VAULT_KEY_FILE: join(dir, "vault.key") };
  const oldKey = loadVaultKey({ env, create: true });
  const aad = credentialAad("t", "REF");
  const sealedOld = seal("under-old", { key: oldKey, aad });
  const sealedOldV1 = sealV1("under-old-v1", { key: oldKey, aad });
  const { from, to } = rotateVaultKey({ env });
  assert.equal(from, keyId(oldKey));
  const newKey = loadVaultKey({ env });
  assert.equal(to, keyId(newKey));
  assert.notEqual(from, to);
  assert.deepEqual([...loadKeyRing({ env }).keys()].sort(), [from, to].sort());
  for (const file of [vaultKeyFile(env), ...[from, to].map((kid) => join(vaultRingDir(env), `${kid}.key`))]) assert.equal(statSync(file).mode & 0o777, 0o600, file);
  assert.equal(statSync(vaultRingDir(env)).mode & 0o777, 0o700);
  assert.equal(openSealed(sealedOld, { aad, env }), "under-old", "a v2 envelope finds its key by id");
  assert.equal(openSealed(sealedOldV1, { aad, env }), "under-old-v1", "a v1 envelope is tried against the ring");
  writeVaultCredential(join(dir, "new.token"), "under-new", { aad, env });
  assert.equal(envelopeInfo(readFileSync(join(dir, "new.token"), "utf8")).kid, to);
  // Forgetting the retired key is the owner's act, and only then does what it sealed stop opening.
  assert.deepEqual(forgetRetiredKeys({ env }), [from]);
  assert.throws(() => openSealed(sealedOld, { aad, env }), new RegExp(`sealed with key ${from}, which this installation does not hold`));
  assert.throws(() => openSealed(sealedOldV1, { aad, env }), /does not open/);
  assert.equal(openSealed(seal("x", { key: newKey, aad }), { aad, env }), "x");
});
