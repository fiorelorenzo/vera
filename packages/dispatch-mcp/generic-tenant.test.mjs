// LOR-650: the dispatch path names no person. A second tenant (the acme fixture, Italian, no
// `dispatch:` block at all) resolves its tenant directory, port and token file from its own file,
// and none of the removed personal defaults is left in the code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { chatStrings } from "@assistant/core/chat-strings.mjs";
import { DEFAULTS } from "@assistant/harness-local/worker-runner.mjs";
import { tenantDir } from "./tenant-dir.mjs";
import { dispatchPort, dispatchTokenFile } from "./channel.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "generic-tenant-"));
writeFileSync(join(dir, "tenant.yaml"), readFileSync(join(HERE, "..", "core", "tenant.acme.fixture.yaml"), "utf8"));
const tenant = loadTenant(dir);
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

test("a tenant with no dispatch block gets the neutral defaults: no commit identity, no Linear constants", () => {
  assert.equal(tenant.dispatch.port, DEFAULTS.port);
  for (const key of ["commitEmail", "linearInitiative", "linearRepoLabel", "linearTeamId", "linearTokenFile"]) assert.equal(tenant.dispatch[key], undefined, key);
});

test("the tenant directory is named by the environment, never defaulted to a tenant", () => {
  assert.throws(() => tenantDir({}), /no tenant configured/);
  assert.equal(tenantDir({ ASSISTANT_TENANT_DIR: "/x/y" }), "/x/y");
  assert.match(tenantDir({ ASSISTANT_TENANT: "acme" }), /tenants[\\/]acme$/);
});

test("port and token file come from the tenant, not from a constant", () => {
  assert.equal(dispatchPort(tenant.dispatch), 8319);
  assert.equal(dispatchPort({ port: 9100 }), 9100);
  assert.equal(dispatchTokenFile(tenant, "/clients"), join("/clients", tenant.id, "dispatch.token"));
  assert.equal(dispatchTokenFile({ id: "t", credentials: { DISPATCH_API_KEY: { path: "shared/d.token" } } }, "/clients"), "/clients/shared/d.token");
});

test("the worker's permission question is worded in the tenant's language", () => {
  const it = chatStrings(tenant.locale.default).escalation;
  assert.equal(it.workerGateAllow, "Sì, consenti");
  assert.equal(chatStrings("en").escalation.workerGateAllow, "Yes, allow");
});

test("no personal or box-layout default is left in the dispatch path", () => {
  for (const pkg of [HERE, join(HERE, "..", "harness-local")]) {
    for (const f of readdirSync(pkg).filter((n) => /\.(mjs|md)$/.test(n) && !/\.test\.mjs$/.test(n))) {
      assert.doesNotMatch(readFileSync(join(pkg, f), "utf8"), /agents-mcp|clients\/personal|lorenzo/i, f);
    }
  }
});

test("the closing project update step names a command only when the installation provides one", async () => {
  const { projectUpdateStep } = await import("./dispatch.mjs");
  const saved = process.env.ASSISTANT_PROJECT_UPDATE_COMMAND;
  try {
    delete process.env.ASSISTANT_PROJECT_UPDATE_COMMAND;
    assert.match(projectUpdateStep(), /no project-update command/);
    process.env.ASSISTANT_PROJECT_UPDATE_COMMAND = "/opt/tools/project-update";
    assert.match(projectUpdateStep(), /Run\n\s+`\/opt\/tools\/project-update <client> "<project name>" --open-cards`/);
  } finally {
    if (saved === undefined) delete process.env.ASSISTANT_PROJECT_UPDATE_COMMAND;
    else process.env.ASSISTANT_PROJECT_UPDATE_COMMAND = saved;
  }
});

test("the answers to the question about agent configuration a push would publish are worded in both languages", () => {
  assert.deepEqual([chatStrings("en").escalation.workerConfigPushAnyway, chatStrings("en").escalation.workerConfigDrop], ["Push it anyway", "Drop those changes"]);
  assert.deepEqual([chatStrings(tenant.locale.default).escalation.workerConfigPushAnyway, chatStrings(tenant.locale.default).escalation.workerConfigDrop], ["Pubblica comunque", "Togli quelle modifiche"]);
});
