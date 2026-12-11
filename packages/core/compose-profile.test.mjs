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
const composeOn = (doc) => { doc.deploy = { profile: "compose" }; };
/** A compose tenant that runs agents (`features.dispatch`), which is what a `containerHarness` block is for. */
const agentsOn = (doc) => { composeOn(doc); doc.features.dispatch = true; };

test("a tenant on the compose profile loads, and ingress defaults to nothing set (the renderers read it as acme)", () => {
  const tenant = load(composeOn);
  assert.equal(tenant.deploy.profile, "compose");
  assert.equal(tenant.deploy.ingress, undefined);
});

test("deploy.ingress is read as set; an unknown kind is refused", () => {
  assert.equal(load((d) => { composeOn(d); d.deploy.ingress = { kind: "internal" }; }).deploy.ingress.kind, "internal");
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "carrier-pigeon" }; }));
});

test("the host profiles are gone: tunnel and ec2-nginx fail to load and say to use compose, and so does the host credential root (LOR-1126)", () => {
  for (const profile of ["tunnel", "ec2-nginx", "devbox-tunnel"]) {
    assert.throws(() => load((d) => { d.deploy = { profile }; }), new RegExp(`deploy\\.profile "${profile}" was removed \\(LOR-1126\\): Vera runs only as a compose installation. Set deploy\\.profile to "compose"`));
  }
  assert.throws(() => load((d) => { composeOn(d); d.deploy.credentialRoot = "/srv/assistant/x/secrets"; }), /deploy\.credentialRoot was removed \(LOR-1126\).*Delete the key deploy\.credentialRoot from tenant\.yaml/);
  assert.equal(load((d) => { delete d.deploy; }).deploy.profile, "compose", "no deploy block is the compose profile");
});

test("a tunnel names the credential that holds its token, and only a tunnel does", () => {
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "tunnel" }; }), /needs tunnelTokenRef/);
  assert.throws(() => load((d) => { composeOn(d); d.deploy.ingress = { kind: "tunnel", tunnelTokenRef: "NOPE" }; }), /undefined credential "NOPE"/);
  const ok = load((d) => { composeOn(d); d.credentials.TUNNEL_TOKEN = "tunnel.secret"; d.deploy.ingress = { kind: "tunnel", tunnelTokenRef: "TUNNEL_TOKEN" }; });
  assert.equal(ok.deploy.ingress.tunnelTokenRef, "TUNNEL_TOKEN");
  assert.throws(() => load((d) => { composeOn(d); d.credentials.TUNNEL_TOKEN = "t"; d.deploy.ingress = { kind: "acme", tunnelTokenRef: "TUNNEL_TOKEN" }; }), /only used with kind "tunnel"/);
});

test("a tunnel is remotely managed (a token) or locally managed (a credentials file and the tunnel's id), never both, never half of the second (LOR-768)", () => {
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

test("containerHarness (the agents' environment) is for a tenant that runs agents", () => {
  assert.throws(() => load((d) => { d.features.dispatch = false; d.containerHarness = { workerEnv: {} }; }), /containerHarness. block \(the agents' environment\) is set but features.dispatch is off/);
  assert.deepEqual(load((d) => { agentsOn(d); d.containerHarness = { workerEnv: {} }; }).containerHarness.workerEnv, {});
});

test("the agents' environment names credentials that exist, and never a variable that changes what the process is", () => {
  const withEnv = (workerEnv) => (d) => { agentsOn(d); d.containerHarness = { workerEnv }; };
  assert.deepEqual(load((d) => { withEnv({ OPENAI_API_KEY: "CRM_ACME_CLIENT_ID" })(d); }).containerHarness.workerEnv, { OPENAI_API_KEY: "CRM_ACME_CLIENT_ID" });
  assert.throws(() => load(withEnv({ OPENAI_API_KEY: "NOPE" })), /names undefined credential "NOPE"/);
  for (const name of ["PATH", "HOME", "LD_PRELOAD", "NODE_OPTIONS", "GIT_SSH_COMMAND", "ASSISTANT_TENANT_DIR", "DOCKER_HOST", "NPM_CONFIG_REGISTRY"]) {
    assert.throws(() => load(withEnv({ [name]: "CRM_ACME_CLIENT_ID" })), /cannot be set for a coding agent/, name);
  }
  assert.throws(() => load(withEnv({ "lower-case": "CRM_ACME_CLIENT_ID" })), /an environment variable name/);
});

test("a coding agent is never given a browser's bearer, whatever the variable is called", () => {
  const withBearer = (file, ref = "BROWSER_ACME_TOKEN") => (d) => { agentsOn(d); d.credentials[ref] = file; d.containerHarness = { workerEnv: { OPENAI_API_KEY: ref } }; };
  assert.throws(() => load(withBearer("browser-acme.token")), /a browser's bearer \(or the secret one is derived from\): a coding agent must never hold it/);
  assert.throws(() => load(withBearer("browser-studio-shop.token", "SHOP_KEY")), /a coding agent must never hold it/);
  assert.ok(load(withBearer("openai-key.secret", "OPENAI_KEY")).containerHarness.workerEnv, "an ordinary credential still is");
});

test("the browser block is required only when the tenant has a browser (features.browser)", () => {
  assert.equal(load(composeOn).containerBrowser, undefined);
  assert.throws(() => load((d) => { composeOn(d); d.features.browser = true; }), /requires a `containerBrowser` block/);
});
