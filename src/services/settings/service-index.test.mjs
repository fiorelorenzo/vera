// What the Settings service's start does to the vault: it writes the index of every secret and moves what is sealed to the tenant's key, changing no value; a second start
// finds both right and writes nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { credentialAad, envelopeInfo, loadVaultKey, readCredential, seal } from "../../secrets/vault.mjs";
import { INSTALLATION, readHolders } from "../../secrets/holder-keys.mjs";
import { makeTenantDir } from "./test-support.mjs";
import { indexFileFor } from "./secret-census.mjs";

const SERVICE = join(dirname(fileURLToPath(import.meta.url)), "service.mjs");

/** Starts the service on port 0, waits for the two lines of its start (the index, then listening), stops it, and returns the index line. */
function start(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVICE], { env: { ...process.env, ...env, SETTINGS_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`the service did not start:\n${out}`)); }, 30_000);
    const onData = (chunk) => {
      out += chunk;
      if (!out.includes("settings service listening")) return;
      clearTimeout(timer);
      child.kill("SIGKILL");
      const line = out.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((l) => l?.msg === "secret index" || l?.msg === "the secret index could not be written");
      line ? resolve(line) : reject(new Error(`no line about the index:\n${out}`));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", reject);
  });
}

test("the service's start writes the index and moves what is sealed to the tenant's key, changing no value; the next start writes nothing", async (t) => {
  const fx = makeTenantDir();
  t.after(() => fx.cleanup());
  const tenantFile = join(fx.dir, "tenant.yaml");
  const doc = parse(readFileSync(tenantFile, "utf8"));
  doc.features = { ...(doc.features ?? {}), settings: true };
  doc.credentials.SETTINGS_API_KEY = "settings-api.token";
  writeFileSync(tenantFile, stringify(doc, { lineWidth: 0 }));
  const env = { VERA_TENANT_DIR: fx.dir, VERA_CLIENTS_DIR: fx.clients, VERA_VAULT_KEY_FILE: join(fx.scratch, "config", "vault.key"), VERA_CONFIG_HOME: join(fx.scratch, "config"), VERA_STATE_DIR: join(fx.scratch, "state") };
  // An installation before its index exists: a sealed credential and a bare one.
  const key = loadVaultKey({ env, create: true });
  const value = `fx-${Math.random().toString(36).slice(2)}`;
  mkdirSync(join(fx.clients, "homebase"), { recursive: true });
  const sealedFile = join(fx.clients, "homebase", "linear-homebase.pat");
  writeFileSync(sealedFile, `${seal(value, { key, aad: credentialAad("homebase", "LINEAR_HOMEBASE_API_KEY") })}\n`, { mode: 0o600 });
  writeFileSync(join(fx.clients, "homebase", "hindsight.token"), "a-bare-value\n", { mode: 0o600 });
  const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const untouched = [join(fx.clients, "homebase", "hindsight.token"), join(fx.scratch, "config", "vault.key")];
  const before = untouched.map(digest);

  const first = await start(env);
  assert.equal(first.msg, "secret index");
  assert.equal(first.wrote, true);
  assert.ok(first.total >= 10, `${first.total} secrets indexed`);
  const indexFile = indexFileFor(join(fx.scratch, "state", "settings"));
  const current = readHolders("homebase", { env }).holders[INSTALLATION].current;
  assert.equal(envelopeInfo(readFileSync(sealedFile, "utf8")).kid, current, "the value, which is nobody's own, is under the installation's key");
  const written = [indexFile, sealedFile].map(digest);

  const second = await start(env);
  assert.equal(second.wrote, false, "an index that says what the installation holds is not rewritten");
  assert.deepEqual([indexFile, sealedFile].map(digest), written);
  assert.deepEqual(untouched.map(digest), before, "neither a bare value nor the installation's key was touched");
  assert.equal(readCredential(sealedFile, { aad: credentialAad("homebase", "LINEAR_HOMEBASE_API_KEY"), tenant: fx.tenant(), env }), value, "the value is what it was");
});
