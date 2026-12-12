// The install settings (LOR-640): where the box's tenants, credentials and `install.env` live, with
// neutral defaults and one environment variable each. `install.env` is read by the CLI and by the
// services of the compose project.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientsDir, configHome, expandHome, loadInstallEnv, tenantDirFor, tenantsRoot } from "./install.mjs";

test("defaults sit under the XDG config home; each has one environment override", () => {
  const home = "/home/user";
  assert.equal(configHome({}, home), "/home/user/.config/assistant");
  assert.equal(configHome({ XDG_CONFIG_HOME: "/cfg" }, home), "/cfg/assistant");
  assert.equal(tenantsRoot({}, home), "/home/user/.config/assistant/tenants");
  assert.equal(clientsDir({}, home), "/home/user/.config/assistant/credentials");
  assert.equal(tenantsRoot({ ASSISTANT_TENANTS_ROOT: "/srv/tenants" }, home), "/srv/tenants");
  assert.equal(tenantDirFor("acme", { ASSISTANT_TENANTS_ROOT: "/srv/tenants" }, home), "/srv/tenants/acme");
  assert.equal(tenantDirFor("acme", { ASSISTANT_TENANT_DIR: "/one/tenant", ASSISTANT_TENANTS_ROOT: "/srv/tenants" }, home), "/one/tenant");
});

test("expandHome expands a leading ~ or $HOME and nothing else", () => {
  assert.equal(expandHome("~", "/h"), "/h");
  assert.equal(expandHome("~/x/y", "/h"), "/h/x/y");
  assert.equal(expandHome("$HOME/x", "/h"), "/h/x");
  assert.equal(expandHome("${HOME}", "/h"), "/h");
  assert.equal(expandHome("/abs/~x", "/h"), "/abs/~x");
  assert.equal(expandHome("http://192.0.2.1:4000", "/h"), "http://192.0.2.1:4000");
});

function withInstallEnv(text, fn) {
  const home = mkdtempSync(join(tmpdir(), "install-env-"));
  try {
    mkdirSync(join(home, ".config/assistant"), { recursive: true });
    writeFileSync(join(home, ".config/assistant/install.env"), text);
    return fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("loadInstallEnv reads KEY=value lines, expands a leading ~, never overwrites what is set", () => {
  withInstallEnv('# comment\nexport ASSISTANT_CLIENTS_DIR=~/creds\nASSISTANT_DATA="/srv/data"\nOMP_AUTH_GATEWAY_URL=http://192.0.2.1:4000\nALREADY=file\nnot a line\n', (home) => {
    const env = { ALREADY: "env" };
    const set = loadInstallEnv(env, home);
    assert.deepEqual(set.sort(), ["ASSISTANT_CLIENTS_DIR", "ASSISTANT_DATA", "OMP_AUTH_GATEWAY_URL"]);
    assert.equal(env.ASSISTANT_CLIENTS_DIR, `${home}/creds`);
    assert.equal(env.ASSISTANT_DATA, "/srv/data");
    assert.equal(env.ALREADY, "env");
  });
  assert.deepEqual(loadInstallEnv({}, "/nonexistent-home"), []);
});

