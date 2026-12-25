import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveModel } from "./provider-gateway.mjs";
import { ANTHROPIC, OPENAI, serviceTenant } from "../tenant/tenant-service-models.fixture.mjs";

test("a model is found by its reference, on the provider that lists it, and a bare id is not guessed", () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC, OPENAI], model: "anthropic/claude-sonnet-5" });
  assert.deepEqual(resolveModel(tenant, "openai/gpt-5"), { provider: tenant.models.providers[1], modelId: "gpt-5" });
  assert.equal(resolveModel(tenant, "gpt-5"), null);
  assert.equal(resolveModel(tenant, "openai/gpt-9"), null);
});
