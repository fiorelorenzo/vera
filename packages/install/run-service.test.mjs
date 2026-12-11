import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTenant, tenantFiles } from "./scaffold.mjs";
import { resolveRun } from "./run-service.mjs";

function installed(over = {}) {
  const home = mkdtempSync(join(tmpdir(), "run-service-"));
  const tenant = buildTenant({ domain: "assistant.example.test", adminEmail: "admin@assistant.example.test", features: "standard", ...over });
  const tenantDir = join(home, ".config/assistant/tenants", tenant.id);
  for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
    mkdirSync(dirname(join(tenantDir, rel)), { recursive: true });
    writeFileSync(join(tenantDir, rel), text);
  }
  const clients = join(home, ".config/assistant/credentials", tenant.id);
  mkdirSync(clients, { recursive: true });
  writeFileSync(join(clients, "anthropic-api-key.secret"), "sk-test\n");
  return { home, tenantDir, env: { HOME: home, ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: join(home, ".config/assistant/credentials"), PATH: "/usr/bin" } };
}

test("a service's run is its spec over the container's environment, with the tenant's own ports and token files", () => {
  const { home, env } = installed();
  try {
    const watch = resolveRun("watch", env);
    assert.equal(watch.spec.command.slice(1).join(" ").replace(/^\S*\/packages/, "<repo>/packages"), "<repo>/packages/watch-mcp/server.mjs --port 8324 --tenant assistant");
    assert.equal(watch.env.WATCH_TOKEN_FILE, join(home, ".config/assistant/credentials/assistant/watch.token"));
    assert.equal(watch.env.ASSISTANT_STATE_DIR, join(home, ".local/state/assistant/assistant/watch"));
    assert.equal(watch.env.HOME, home, "what the container had stays");
    assert.equal(watch.env.OPENAI_API_KEY, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("only the services that run omp are given the agents' credentials, read from their files", () => {
  const { home, env } = installed();
  try {
    assert.equal(resolveRun("budget-guard", env).env.ANTHROPIC_API_KEY, "sk-test");
    assert.equal(resolveRun("websearch", env).env.ANTHROPIC_API_KEY, undefined, "the websearch service runs no omp (LOR-721): a provider key reaches it as a mounted credential file, never as an agent's environment");
    assert.equal(resolveRun("watch", env).env.ANTHROPIC_API_KEY, undefined, "a service that runs no agent never sees the key");
    assert.equal(resolveRun("escalation", env).env.ANTHROPIC_API_KEY, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a container with no tenant, a service the tenant does not run, or a missing credential fails with a message that names it", () => {
  const { home, env } = installed();
  try {
    assert.throws(() => resolveRun("watch", { ...env, ASSISTANT_TENANT_DIR: undefined }), /was not given a tenant/);
    assert.throws(() => resolveRun("nope", env), /no service called "nope"/);
    rmSync(join(home, ".config/assistant/credentials/assistant/anthropic-api-key.secret"));
    assert.throws(() => resolveRun("budget-guard", env), /ANTHROPIC_API_KEY of tenant assistant cannot be read/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
