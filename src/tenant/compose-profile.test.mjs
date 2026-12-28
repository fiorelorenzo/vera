import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, cpSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { loadTenant } from "./tenant.mjs";
import { composeTenant } from "../install/fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "tenant.acme.fixture.yaml");

/** The acme fixture, edited by `edit(object)`, loaded through the real schema. */
function load(edit) {
  const doc = parse(readFileSync(FIXTURE, "utf8"));
  edit(doc);
  const dir = mkdtempSync(join(tmpdir(), "compose-profile-"));
  try {
    writeFileSync(join(dir, "tenant.yaml"), stringify(doc));
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const composeOn = (doc) => { doc.deploy = {}; };

test("a tenant with no ingress set loads, and the renderers read it as acme", () => {
  const tenant = load(composeOn);
  assert.equal(tenant.deploy.ingress, undefined);
});

test("memory.database needs the memory on and names a credential the tenant declares", () => {
  const named = (t) => { t.memory = { database: { url: "MEMORY_DB_URL" } }; };
  const declared = (t) => { named(t); t.credentials.MEMORY_DB_URL = "memory-db.secret"; };
  assert.equal(composeTenant({ features: "standard" }, declared).memory.database.url, "MEMORY_DB_URL");
  assert.throws(() => composeTenant({ features: "standard" }, named), /memory\.database\.url names "MEMORY_DB_URL", which is not in credentials/);
  assert.throws(() => composeTenant({ features: "minimal" }, declared), /memory\.database is where the install's own Hindsight keeps the memory/);
});

test("deploy.ingress is read as set; an unknown kind is refused", () => {
  assert.equal(load((d) => { composeOn(d); d.deploy.ingress = { kind: "internal" }; }).deploy.ingress.kind, "internal");
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "carrier-pigeon" }; }));
});

test("a tenant still on the Cloudflare tunnel does not load, saying to use acme and what to delete, one sentence per field", () => {
  const tunnel = { kind: "tunnel", tunnelCredentialsRef: "TUNNEL_CREDENTIALS", tunnelId: "2f6c1d0e-8b3a-4c57-9e41-0a7d5b6c3f18" };
  assert.throws(
    () => load((d) => { composeOn(d); d.deploy.ingress = tunnel; }),
    (err) => err.issues.map((i) => i.path.join(".")).join() === "deploy.ingress.kind,deploy.ingress.tunnelCredentialsRef,deploy.ingress.tunnelId" && err.issues.every((i) => /Cloudflare tunnel was removed: use deploy\.ingress\.kind acme/.test(i.message)),
  );
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "acme", tunnelTokenRef: "TUNNEL_TOKEN" }; }), /deploy\.ingress\.tunnelTokenRef: the Cloudflare tunnel was removed/);
});

test("a certificate contact is an email and only for acme", () => {
  assert.equal(load((d) => { composeOn(d); d.deploy.ingress = { kind: "acme", email: "ops@example.test" }; }).deploy.ingress.email, "ops@example.test");
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "acme", email: "nope" }; }));
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "internal", email: "ops@example.test" }; }), /only used with kind "acme"/);
});

test("the browser block is required only when the tenant has a browser (features.browser)", () => {
  assert.equal(load(composeOn).containerBrowser, undefined);
  assert.throws(() => load((d) => { composeOn(d); d.features.browser = true; }), /requires a `containerBrowser` block/);
});

test("kind private needs a private address and the proxy's ranges, and no other kind takes them", () => {
  const ingress = (over) => (d) => { composeOn(d); d.deploy.ingress = { kind: "private", address: "10.0.1.5", trustedProxies: ["10.0.0.0/24"], ...over }; };
  assert.equal(load(ingress({})).deploy.ingress.address, "10.0.1.5");
  assert.equal(load(ingress({ address: "fd12:3456::1", trustedProxies: ["fd12:3456::/32"] })).deploy.ingress.kind, "private");
  for (const address of ["0.0.0.0", "203.0.113.7", "127.0.0.1", "vera.example.com", "::"]) assert.throws(() => load(ingress({ address })), /not a private address/, address);
  for (const range of ["0.0.0.0/0", "::/0", "10.0.0.1", "10.0.0.0/33"]) assert.throws(() => load(ingress({ trustedProxies: [range] })), /not a range/, range);
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "private" }; }), /needs address[\s\S]*needs trustedProxies/);
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "internal", address: "10.0.1.5" }; }), /only used with kind "acme" or "private"/);
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "acme", trustedProxies: ["10.0.0.0/24"] }; }), /only used with kind "private"/);
});

test("storage.files kind azure-blob takes an account or a connection string, and no field of another store", () => {
  const files = (value) => (d) => { composeOn(d); d.credentials.AZURE = "azure.secret"; d.storage = { files: value }; };
  assert.equal(load(files({ kind: "azure-blob", account: "acmefiles" })).storage.files.kind, "azure-blob");
  assert.equal(load(files({ kind: "azure-blob", connectionString: "AZURE" })).storage.files.connectionString, "AZURE");
  assert.throws(() => load(files({ kind: "azure-blob" })), /needs account .* or connectionString/);
  assert.throws(() => load(files({ kind: "azure-blob", account: "acmefiles", bucket: "x-y-z" })), /bucket does not go with kind: azure-blob/);
  assert.throws(() => load(files({ kind: "azure-blob", connectionString: "NOPE" })), /not in credentials/);
  assert.throws(() => load(files({ kind: "azure-blob", account: "acmefiles", types: { image: "s3" } })), /local or azure-blob/);
});
