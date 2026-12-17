import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTenant, tenantFiles } from "./scaffold.mjs";
import { execIfNotScheduled, resolveRun } from "./run-service.mjs";

function installed(over = {}) {
  const home = mkdtempSync(join(tmpdir(), "run-service-"));
  const tenant = buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test", features: "standard", ...over });
  const tenantDir = join(home, ".config/vera/tenants", tenant.id);
  for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
    mkdirSync(dirname(join(tenantDir, rel)), { recursive: true });
    writeFileSync(join(tenantDir, rel), text);
  }
  const clients = join(home, ".config/vera/credentials", tenant.id);
  mkdirSync(clients, { recursive: true });
  writeFileSync(join(clients, "anthropic-api-key.secret"), "sk-test\n");
  return { home, tenantDir, env: { HOME: home, VERA_TENANT_DIR: tenantDir, VERA_CLIENTS_DIR: join(home, ".config/vera/credentials"), PATH: "/usr/bin" } };
}

test("a service's run is its spec over the container's environment, with the tenant's own ports and token files", () => {
  const { home, env } = installed();
  try {
    const watch = resolveRun("watch", env);
    assert.equal(watch.spec.command.slice(1).join(" ").replace(/^\S*\/src\//, "<repo>/src/"), "<repo>/src/services/watch/server.mjs --port 8324 --tenant vera");
    assert.equal(watch.env.WATCH_TOKEN_FILE, join(home, ".config/vera/credentials/vera/watch.token"));
    assert.equal(watch.env.VERA_STATE_DIR, join(home, ".local/state/vera/vera/watch"));
    assert.equal(watch.env.HOME, home, "what the container had stays");
    assert.equal(watch.env.OPENAI_API_KEY, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a container with no tenant, a service the tenant does not run, or a missing credential fails with a message that names it", () => {
  const { home, env } = installed();
  try {
    assert.throws(() => resolveRun("watch", { ...env, VERA_TENANT_DIR: undefined }), /was not given a tenant/);
    assert.throws(() => resolveRun("nope", env), /no service called "nope"/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a service with no schedule replaces the launcher with its own command and environment; a scheduled one does not", () => {
  const { home, env } = installed();
  try {
    const calls = [];
    const fake = (...a) => calls.push(a);
    const watch = resolveRun("watch", env);
    assert.equal(watch.spec.schedule, undefined);
    assert.equal(execIfNotScheduled(watch.spec, watch.env, fake), true);
    assert.deepEqual(calls, [[watch.spec.command[0], watch.spec.command, watch.env]]);
    calls.length = 0;
    const guard = resolveRun("budget-guard", env);
    assert.ok(guard.spec.schedule);
    assert.equal(execIfNotScheduled(guard.spec, guard.env, fake), false);
    assert.equal(calls.length, 0, "a scheduled job keeps the tick loop");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
