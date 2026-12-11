// The example tenant that ships in `examples/tenants/example` is what the docs
// tell an operator to start from, and CI renders it on every pull
// request: it has to keep loading, rendering its prompts and resolving through a tenants root.
import "./scratch-home.fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { renderPrompt } from "@assistant/core/render-prompt.mjs";
import { renderLibrechat } from "@assistant/core/render-librechat.mjs";
import { resolveTenant } from "./lib/tenant-resolve.mjs";

const TENANTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "examples", "tenants");
const EXAMPLE = join(TENANTS, "example");

test("the example tenant loads and renders every voice's prompt", () => {
  const tenant = loadTenant(EXAMPLE);
  assert.equal(tenant.id, "example");
  for (const voice of tenant.voices) {
    const prompt = renderPrompt(tenant, voice.id, { tenantDir: EXAMPLE });
    const name = voice.softDefault ? tenant.persona.name : voice.label;
    assert.match(prompt, new RegExp(`^You are ${name}: `));
  }
});

test("the example tenant renders its LibreChat config", () => {
  assert.match(renderLibrechat(loadTenant(EXAMPLE)), /mcpServers:/);
});

test("the example tenant resolves through ASSISTANT_TENANTS_ROOT", () => {
  const saved = { root: process.env.ASSISTANT_TENANTS_ROOT, dir: process.env.ASSISTANT_TENANT_DIR };
  delete process.env.ASSISTANT_TENANT_DIR;
  process.env.ASSISTANT_TENANTS_ROOT = TENANTS;
  try {
    const { tenant, tenantDir } = resolveTenant("example");
    assert.equal(tenant.id, "example");
    assert.equal(tenantDir, EXAMPLE);
  } finally {
    for (const [key, value] of [["ASSISTANT_TENANTS_ROOT", saved.root], ["ASSISTANT_TENANT_DIR", saved.dir]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
