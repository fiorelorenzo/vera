// What the Settings area is told about a credential whose value is a file in another folder of the clients directory
// (`credentials: { REF: { path: other/file.pat } }`). The head only ever learns whether the file is there and has bytes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCredentials } from "./credentials.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";

// Invented per run; the value must never appear in anything the service answers.
const VALUE = `value-${Math.random().toString(36).slice(2)}-never-shown`;

function scratch(t) {
  const clients = mkdtempSync(join(tmpdir(), "credentials-test-"));
  t.after(() => rmSync(clients, { recursive: true, force: true }));
  mkdirSync(join(clients, "homebase"), { recursive: true });
  mkdirSync(join(clients, "acme"), { recursive: true });
  const tenant = {
    id: "homebase",
    servers: [{ name: "crm", transport: { kind: "streamable-http", url: "https://crm.example.com/mcp" }, auth: { kind: "header", header: "Authorization", ref: "CRM_API_KEY", scheme: "Bearer" } }],
    credentials: {
      CRM_API_KEY: { path: "acme/crm.pat" },
      OWN_KEY: "own.token",
      MISSING: { path: "acme/not-there.pat" },
      EMPTY: { path: "acme/empty.pat" },
      OUTSIDE: { path: "../../etc/passwd" },
    },
  };
  const credentials = createCredentials({ env: { ...process.env, VERA_CLIENTS_DIR: clients } });
  return { clients, tenant, credentials, row: (ref) => credentials.list(tenant).find((r) => r.ref === ref) };
}

test("a credential that is a file of another folder reads as set, with its time, and as the installation's", (t) => {
  const s = scratch(t);
  writeFileSync(join(s.clients, "acme", "crm.pat"), `${VALUE}\n`);
  const when = new Date("2026-09-01T10:00:00Z");
  utimesSync(join(s.clients, "acme", "crm.pat"), when, when);
  const row = s.row("CRM_API_KEY");
  assert.equal(row.set, true);
  assert.equal(row.updatedAt, when.toISOString());
  assert.equal(row.source, "file");
  assert.equal(row.shared, true);
  assert.equal(row.editable, false);
  assert.match(row.reason, /another folder/);
  assert.deepEqual(row.usedBy, ["server crm"]);
  assert.ok(!JSON.stringify(s.credentials.list(s.tenant)).includes(VALUE), "the list holds no value");
});

test("a file that is missing, empty or outside the clients directory is not set", (t) => {
  const s = scratch(t);
  writeFileSync(join(s.clients, "acme", "empty.pat"), "");
  for (const ref of ["MISSING", "EMPTY", "OUTSIDE"]) {
    const row = s.row(ref);
    assert.equal(row.set, false, ref);
    if (ref !== "EMPTY") assert.equal(row.updatedAt, null, ref);
    assert.equal(row.shared, true, ref);
    assert.equal(row.editable, false, ref);
  }
});

test("a plain credential keeps its own state: not shared, set by size, vault or file", (t) => {
  const s = scratch(t);
  assert.equal(s.row("OWN_KEY").set, false);
  writeFileSync(join(s.clients, "homebase", "own.token"), "something");
  const row = s.row("OWN_KEY");
  assert.equal(row.set, true);
  assert.equal(row.shared, false);
  assert.equal(row.source, "file");
});

test("the head never writes or removes a credential that is a file of another folder", (t) => {
  const s = scratch(t);
  writeFileSync(join(s.clients, "acme", "crm.pat"), VALUE);
  assert.match(s.credentials.check(s.tenant, "CRM_API_KEY"), /another folder/);
  assert.throws(() => s.credentials.set(s.tenant, "CRM_API_KEY", "a-new-value-abcdefghijklmnop"), /another folder/);
  assert.throws(() => s.credentials.remove(s.tenant, "CRM_API_KEY"), /another folder/);
});

test("the value of a credential is read for the connector test only, from either kind of entry, and never from outside the folder", (t) => {
  const s = scratch(t);
  writeFileSync(join(s.clients, "acme", "crm.pat"), `${VALUE}\n`);
  writeFileSync(join(s.clients, "homebase", "own.token"), "own-value");
  assert.equal(s.credentials.readValue(s.tenant, "CRM_API_KEY"), VALUE);
  assert.equal(s.credentials.readValue(s.tenant, "OWN_KEY"), "own-value");
  assert.equal(s.credentials.readValue(s.tenant, "MISSING"), null);
  assert.equal(s.credentials.readValue(s.tenant, "OUTSIDE"), null);
  assert.equal(s.credentials.readValue(s.tenant, "NOT_LISTED"), null);
});

test("the skills push token is typed in Settings as a CONN_ credential, listed as used by the skills push, and read back by the skills service's own reader", (t) => {
  const clients = mkdtempSync(join(tmpdir(), "credentials-test-"));
  t.after(() => rmSync(clients, { recursive: true, force: true }));
  const env = { ...process.env, VERA_CLIENTS_DIR: clients, VERA_VAULT_KEY_FILE: join(clients, "vault.key") };
  const tenant = { id: "homebase", servers: [], credentials: { CONN_SKILLS_PUSH: "skills-push.token" }, skills: { repo: "acme/skills", tokenRef: "CONN_SKILLS_PUSH" } };
  mkdirSync(join(clients, "homebase"), { recursive: true });
  const credentials = createCredentials({ env });
  const before = credentials.list(tenant, tenant).find((r) => r.ref === "CONN_SKILLS_PUSH");
  assert.equal(before.set, false);
  assert.equal(before.editable, true, "the head may type it");
  assert.deepEqual(before.usedBy, ["skills repository push"]);
  credentials.set(tenant, "CONN_SKILLS_PUSH", `${VALUE}\n`);
  assert.equal(credentials.list(tenant, tenant).find((r) => r.ref === "CONN_SKILLS_PUSH").source, "vault");
  assert.equal(credentialReader(tenant, env)("CONN_SKILLS_PUSH"), VALUE);
});
