import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialAad, envelopeInfo, forgetRetiredKeys, isEnvelope, keyId, loadKeyRing, loadVaultKey, open, openSealed, readCredential, seal, vaultKeyFile, vaultRingDir, writeFileAtomic, writeVaultCredential } from "./vault.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "vault-test-"));

test("a sealed value opens only for the tenant and name it was sealed for", () => {
  const dir = scratch();
  const env = { VERA_VAULT_KEY_FILE: join(dir, "vault.key") };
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
  assert.throws(() => open(`vera-vault:v2:${keyId(key)}:AAAA`, { key, aad: "x" }), /truncated/);
});

test("the key file is created once, 0600, and a loose one is refused", () => {
  const dir = scratch();
  const env = { VERA_VAULT_KEY_FILE: join(dir, "sub", "vault.key") };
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
  const env = { VERA_VAULT_KEY_FILE: join(dir, "vault.key") };
  writeFileSync(join(dir, "plain.token"), "  plain-token\n");
  assert.equal(readCredential(join(dir, "plain.token")), "plain-token");
  const file = join(dir, "sealed.token");
  writeVaultCredential(file, "sealed-token", { aad: credentialAad("t", "REF"), tenant: { id: "t" }, env });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(readFileSync(file, "utf8"), /^vera-vault:v2:[0-9a-f]{16}:/, "a new value names the key it was sealed with");
  assert.equal(readCredential(file, { aad: credentialAad("t", "REF"), tenant: { id: "t" }, env }), "sealed-token");
  assert.throws(() => readCredential(file, { env }), /by name/);
  assert.throws(() => readCredential(file, { aad: credentialAad("t", "REF"), env: { VERA_VAULT_KEY_FILE: join(scratch(), "missing.key") } }), /no key file/);
});

test("an empty or oversized credential is not sealed", () => {
  const dir = scratch();
  const key = loadVaultKey({ env: { VERA_VAULT_KEY_FILE: join(dir, "k") }, create: true });
  assert.throws(() => seal("", { key, aad: "x" }), /empty/);
  assert.throws(() => seal("x".repeat(17 * 1024), { key, aad: "x" }), /at most/);
});

test("an empty or partial key file is replaced once, under a lock, and a whole one never is", () => {
  const dir = scratch();
  const env = { VERA_VAULT_KEY_FILE: join(dir, "vault.key") };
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
  const code = `import("${new URL("./vault.mjs", import.meta.url).href}").then((m) => { process.stdout.write(m.loadVaultKey({ env: { VERA_VAULT_KEY_FILE: ${JSON.stringify(file)} }, create: true }).toString("hex")); });`;
  const run = () => new Promise((resolve, reject) => execFile(process.execPath, ["-e", code], (err, out) => (err ? reject(err) : resolve(out))));
  const keys = await Promise.all(Array.from({ length: 8 }, run));
  assert.equal(new Set(keys).size, 1);
  assert.equal(keys[0].length, 64);
  assert.equal(Buffer.from(readFileSync(file, "utf8").trim(), "base64").toString("hex"), keys[0]);
});

// ---- the envelope names its key and the ring holds what a rotation retired ------------------------------------------------

test("an envelope names the key that sealed it and refuses another, and text that starts like an envelope but is not one of ours is refused, never read as a bare value", () => {
  const dir = scratch();
  const env = { VERA_VAULT_KEY_FILE: join(dir, "vault.key") };
  const key = loadVaultKey({ env, create: true });
  const aad = credentialAad("t", "REF");
  const sealed = seal("value-two", { key, aad });
  assert.deepEqual({ ...envelopeInfo(sealed), body: undefined }, { kid: keyId(key), body: undefined });
  assert.equal(keyId(key).length, 16);
  assert.notEqual(keyId(key), keyId(Buffer.alloc(32, 1)));
  assert.throws(() => open(sealed, { key: Buffer.alloc(32, 1), aad }), /sealed with key [0-9a-f]{16}, not the key given/);
  assert.equal(envelopeInfo("vera-vault:v2:not-a-key-id:AAAA"), null);
  assert.equal(envelopeInfo("a bare value"), null);
  const other = join(dir, "other.token");
  writeFileSync(other, "vera-vault:v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n", { mode: 0o600 });
  assert.ok(isEnvelope(readFileSync(other, "utf8")));
  assert.equal(envelopeInfo(readFileSync(other, "utf8")), null);
  assert.throws(() => readCredential(other, { aad, env }), /not a vault envelope/);
});

test("a value sealed with the installation's key, before tenants had their own, still opens, from the file or from the ring, until a retired key is forgotten", () => {
  const dir = scratch();
  const env = { VERA_VAULT_KEY_FILE: join(dir, "vault.key") };
  const oldKey = loadVaultKey({ env, create: true });
  const aad = credentialAad("t", "REF");
  const sealedOld = seal("under-old", { key: oldKey, aad });
  assert.equal(openSealed(sealedOld, { aad, env }), "under-old");
  // What a rekey of an earlier release leaves: the old key in the ring, a new one in the file.
  writeFileAtomic(join(vaultRingDir(env), `${keyId(oldKey)}.key`), `${oldKey.toString("base64")}\n`);
  writeFileAtomic(vaultKeyFile(env), `${Buffer.alloc(32, 5).toString("base64")}\n`);
  assert.deepEqual([...loadKeyRing({ env }).keys()].sort(), [keyId(oldKey), keyId(Buffer.alloc(32, 5))].sort());
  assert.equal(openSealed(sealedOld, { aad, env }), "under-old", "an envelope finds its key by id");
  assert.deepEqual(forgetRetiredKeys({ env }), [keyId(oldKey)]);
  assert.throws(() => openSealed(sealedOld, { aad, env }), new RegExp(`sealed with key ${keyId(oldKey)}, which this installation does not hold`));
});

// A full disk, made with a file size limit: a write stops part way. The old value has to stay, whole, and nothing half written beside it.
test("a file that cannot be written whole throws and leaves what was there, with no temp file", () => {
  const dir = scratch();
  const file = join(dir, "sealed.token");
  writeFileAtomic(file, "the value that was there\n");
  const code = `import("${new URL("./vault.mjs", import.meta.url).href}").then((m) => m.writeFileAtomic(${JSON.stringify(file)}, "x".repeat(8000)));`;
  const run = spawnSync("bash", ["-c", 'ulimit -f 1; exec "$0" -e "$1"', process.execPath, code], { encoding: "utf8" });
  assert.notEqual(run.status, 0, run.stderr);
  assert.match(run.stderr, /EFBIG/);
  assert.equal(readFileSync(file, "utf8"), "the value that was there\n");
  assert.deepEqual(readdirSync(dir), ["sealed.token"]);
});
