// LOR-634/635: what the Settings feature does to the schema and the renderers: the flag and the block load with their defaults,
// the key credential is required, the head is told where the service is and given its key, a vault credential is decrypted into
// `secrets.env`, and the unit is rendered only when the feature is on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTenantText } from "./tenant.mjs";
import { ensureSettingsKey, renderEnv, renderSecrets, settingsKeyPath, settingsUrlFor } from "./render-env.mjs";
import { mergeValues } from "./service-values.mjs";
import { credentialAad, writeVaultCredential } from "./vault.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8");
const withSettings = (extra = "") => FIXTURE.replace("features:\n", `features:\n  settings: true\n${extra}`).replace("credentials:\n  HINDSIGHT_API_KEY", "credentials:\n  SETTINGS_API_KEY: settings.token\n  HINDSIGHT_API_KEY");

test("the Settings feature is off by default and its block has defaults", () => {
  const tenant = parseTenantText(FIXTURE);
  assert.equal(tenant.features.settings, false);
  assert.deepEqual(tenant.settings, { port: 8328, rebuild: "queue" });
  assert.equal(settingsUrlFor(tenant), "http://127.0.0.1:8328");
  assert.equal(parseTenantText(withSettings()).features.settings, true);
});

test("the feature needs its key credential, and the block is checked", () => {
  assert.throws(() => parseTenantText(FIXTURE.replace("features:\n", "features:\n  settings: true\n")), /features\.settings requires the credential "SETTINGS_API_KEY"/);
  const custom = parseTenantText(`${withSettings()}\nsettings:\n  port: 9100\n  rebuild: run\n  url: http://settings:9100/\n`);
  assert.equal(settingsUrlFor(custom), "http://settings:9100");
  assert.throws(() => parseTenantText(`${withSettings()}\nsettings:\n  rebuild: sometimes\n`), /rebuild/);
  assert.throws(() => parseTenantText(`${withSettings()}\nsettings:\n  url: https://user:pass@settings.example.com\n`), /no credentials/);
  assert.throws(() => parseTenantText(`${withSettings()}\nsettings:\n  port: 80\n`), /port/);
});

test("a tenant file that still has the removed admin panel flag is told what to do", () => {
  assert.throws(() => parseTenantText(FIXTURE.replace("features:\n", "features:\n  adminPanel: false\n")), /features\.adminPanel: the LibreChat admin panel was removed.*delete the line and the ADMIN_PANEL_SESSION_SECRET credential/);
});

test("a validation failure carries its issues field by field", () => {
  try {
    parseTenantText(FIXTURE.replace(/^  dispatch: true$/m, "  dispatch: sideways"));
    assert.fail("should not load");
  } catch (err) {
    assert.ok(Array.isArray(err.issues));
    assert.deepEqual(err.issues[0].path, ["features", "dispatch"]);
  }
});

test("the head is told where the Settings service is, only when the feature is on", () => {
  const on = renderEnv(parseTenantText(withSettings()));
  assert.match(on, /^TENANT_SETTINGS_URL=http:\/\/127\.0\.0\.1:8328$/m);
  assert.doesNotMatch(renderEnv(parseTenantText(FIXTURE)), /TENANT_SETTINGS/);
});

test("the head's key reaches secrets.env under the name its route reads, created once and never printed", () => {
  const clients = mkdtempSync(join(tmpdir(), "settings-clients-"));
  const out = mkdtempSync(join(tmpdir(), "settings-out-"));
  const vault = join(clients, "vault.key");
  const tenant = parseTenantText(withSettings());
  for (const [ref, file] of Object.entries(tenant.credentials)) {
    if (ref === "SETTINGS_API_KEY") continue;
    mkdirSync(join(clients, "homebase"), { recursive: true });
    writeFileSync(join(clients, "homebase", file), `value-of-${ref}\n`);
  }
  assert.equal(ensureSettingsKey(tenant, clients), true);
  assert.equal(ensureSettingsKey(tenant, clients), false, "never replaced");
  const keyFile = settingsKeyPath(tenant, clients);
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  const key = readFileSync(keyFile, "utf8").trim();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(ensureSettingsKey(parseTenantText(FIXTURE), clients), false, "nothing to create with the feature off");

  // A credential typed in the head is a vault file; the renderer decrypts it, a hand-made one is read as before.
  process.env.ASSISTANT_VAULT_KEY_FILE = vault;
  try {
    writeVaultCredential(join(clients, "homebase", "linear-studio.pat"), "typed-in-the-head", { aad: credentialAad("homebase", "LINEAR_STUDIO_API_KEY") });
    renderSecrets(tenant, { clientsDir: clients, outDir: out });
  } finally {
    delete process.env.ASSISTANT_VAULT_KEY_FILE;
  }
  const secrets = readFileSync(join(out, "secrets.env"), "utf8");
  assert.match(secrets, new RegExp(`^TENANT_SETTINGS_API_KEY=${key}$`, "m"));
  assert.match(secrets, /^LINEAR_STUDIO_API_KEY=typed-in-the-head$/m);
  assert.match(secrets, /^LINEAR_ACME_API_KEY=value-of-LINEAR_ACME_API_KEY$/m);
  assert.doesNotMatch(secrets, /assistant-vault/);
  rmSync(clients, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
});

test("a vault credential whose key is gone names the problem and the ref, not a missing file", () => {
  const clients = mkdtempSync(join(tmpdir(), "settings-clients-"));
  const out = mkdtempSync(join(tmpdir(), "settings-out-"));
  const tenant = parseTenantText(withSettings());
  mkdirSync(join(clients, "homebase"), { recursive: true });
  for (const file of Object.values(tenant.credentials)) writeFileSync(join(clients, "homebase", file), "v\n");
  process.env.ASSISTANT_VAULT_KEY_FILE = join(clients, "vault.key");
  try {
    writeVaultCredential(join(clients, "homebase", "linear-studio.pat"), "x-secret", { aad: credentialAad("homebase", "LINEAR_STUDIO_API_KEY") });
    rmSync(join(clients, "vault.key"));
    assert.throws(() => renderSecrets(tenant, { clientsDir: clients, outDir: out }), (err) => /LINEAR_STUDIO_API_KEY/.test(err.message) && /no key file/.test(err.message) && !err.message.includes("x-secret"));
  } finally {
    delete process.env.ASSISTANT_VAULT_KEY_FILE;
  }
});

test("the Settings service runs on the tenant's port, only when the feature is on", () => {
  const values = (text) => mergeValues({}, parseTenantText(text));
  const on = values(`${withSettings()}\nsettings:\n  port: 9100\n`);
  assert.equal(on.features.settings, true);
  assert.equal(on.ports.settings, 9100);
  assert.equal(values(FIXTURE).features.settings, false);
});

test("a value with a line break never reaches the environment file, whoever wrote it", () => {
  const tenant = (replacement) => parseTenantText(FIXTURE.replace(/^footer: .*$/m, replacement));
  assert.match(renderEnv(tenant('footer: "fine"')), /^CUSTOM_FOOTER=fine$/m);
  assert.throws(() => renderEnv(tenant('footer: "x\\nTENANT_ACCESS=PWNED"')), /CUSTOM_FOOTER|footer|line break/);
  for (const [field, text] of [["helpUrl", 'helpUrl: "https://x.example.com/\\nJWT_SECRET=1"'], ["footer", 'footer: "a\\u0000b"']]) {
    const t = parseTenantText(FIXTURE.replace(/^footer: .*$/m, field === "footer" ? text : "footer: ok") + (field === "helpUrl" ? `\n${text}\n` : ""));
    assert.throws(() => renderEnv(t), /line break or a NUL/);
  }
});

test("a credential value with a line break, or a name that is not an environment variable, stops the render", () => {
  const clients = mkdtempSync(join(tmpdir(), "settings-clients-"));
  const out = mkdtempSync(join(tmpdir(), "settings-out-"));
  const tenant = parseTenantText(withSettings());
  mkdirSync(join(clients, "homebase"), { recursive: true });
  for (const file of Object.values(tenant.credentials)) writeFileSync(join(clients, "homebase", file), "v\n");
  writeFileSync(join(clients, "homebase", "linear-studio.pat"), "abc\nTENANT_ACCESS=PWNED\n");
  assert.throws(() => renderSecrets(tenant, { clientsDir: clients, outDir: out }), (err) => /LINEAR_STUDIO_API_KEY/.test(err.message) && /one line/.test(err.message) && !err.message.includes("PWNED"));
  writeFileSync(join(clients, "homebase", "linear-studio.pat"), "ok\n");
  const bad = parseTenantText(withSettings().replace("credentials:\n", "credentials:\n  BAD-NAME: bad.token\n"));
  writeFileSync(join(clients, "homebase", "bad.token"), "v\n");
  assert.throws(() => renderSecrets(bad, { clientsDir: clients, outDir: out }), /not a valid environment variable name/);
});
