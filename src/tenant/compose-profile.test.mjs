import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, cpSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { loadTenant } from "./tenant.mjs";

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

test("deploy.ingress is read as set; an unknown kind is refused", () => {
  assert.equal(load((d) => { composeOn(d); d.deploy.ingress = { kind: "internal" }; }).deploy.ingress.kind, "internal");
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "carrier-pigeon" }; }));
});

test("a tunnel names the credential that holds its token, and only a tunnel does", () => {
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "tunnel" }; }), /needs tunnelTokenRef/);
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "tunnel", tunnelTokenRef: "NOPE" }; }), /undefined credential "NOPE"/);
  const ok = load((d) => { composeOn(d); d.credentials.TUNNEL_TOKEN = "tunnel.secret"; d.deploy.ingress = { kind: "tunnel", tunnelTokenRef: "TUNNEL_TOKEN" }; });
  assert.equal(ok.deploy.ingress.tunnelTokenRef, "TUNNEL_TOKEN");
  assert.throws(() => load((d) => { composeOn(d); d.credentials.TUNNEL_TOKEN = "t"; d.deploy.ingress = { kind: "acme", tunnelTokenRef: "TUNNEL_TOKEN" }; }), /only used with kind "tunnel"/);
});

test("a tunnel is remotely managed (a token) or locally managed (a credentials file and the tunnel's id), never both, never half of the second", () => {
  const ID = "2f6c1d0e-8b3a-4c57-9e41-0a7d5b6c3f18";
  const tunnel = (ingress) => (d) => { composeOn(d); Object.assign(d.credentials, { TUNNEL_TOKEN: "tunnel.secret", TUNNEL_CREDENTIALS: "tunnel.json" }); d.deploy.ingress = { kind: "tunnel", ...ingress }; };
  const ok = load(tunnel({ tunnelCredentialsRef: "TUNNEL_CREDENTIALS", tunnelId: ID }));
  assert.deepEqual([ok.deploy.ingress.tunnelCredentialsRef, ok.deploy.ingress.tunnelId], ["TUNNEL_CREDENTIALS", ID]);
  assert.throws(() => load(tunnel({ tunnelCredentialsRef: "TUNNEL_CREDENTIALS" })), /needs tunnelId/);
  assert.throws(() => load(tunnel({ tunnelId: ID })), /needs tunnelCredentialsRef/);
  assert.throws(() => load(tunnel({ tunnelCredentialsRef: "NOPE", tunnelId: ID })), /undefined credential "NOPE"/);
  assert.throws(() => load(tunnel({ tunnelCredentialsRef: "TUNNEL_CREDENTIALS", tunnelId: "not-a-uuid" })), /tunnel's UUID/);
  assert.throws(() => load(tunnel({ tunnelTokenRef: "TUNNEL_TOKEN", tunnelCredentialsRef: "TUNNEL_CREDENTIALS", tunnelId: ID })), /name one/);
  assert.throws(() => load((d) => { composeOn(d); Object.assign(d.credentials, { TUNNEL_CREDENTIALS: "tunnel.json" }); d.deploy.ingress = { kind: "internal", tunnelCredentialsRef: "TUNNEL_CREDENTIALS", tunnelId: ID }; }), /only used with kind "tunnel"/);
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
