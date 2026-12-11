// LOR-700, LOR-721: what the schema refuses about the research model and the retired `websearch` block, and what it leaves alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ANTHROPIC, CLAUDE_PLAN, COMPAT, OPENAI, serviceTenant } from "./tenant-service-models.fixture.mjs";

test("a tenant with no research model loads as it always did", () => {
  const live = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  assert.equal(live.websearch, undefined);
  assert.equal(live.models.services.research, undefined, "unset: no voice is offered the tool, the service answers that no research model is set");
  assert.equal(live.models.services.skills, undefined, "unset: the learner does not run");
  assert.equal(serviceTenant({ providers: [COMPAT], model: "local/qwen-3" }).models.routing.chat, "local/qwen-3", "a chat model that cannot search is not refused: the voice simply is not given the tool");
});

test("the websearch block is gone: omp is no longer a backend and deep_research no longer exists, so a tenant file naming either is refused", () => {
  const anthropic = { providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" };
  for (const block of [{ backend: "omp" }, { backend: "provider" }, { deepResearch: { maxSteps: 3 } }, {}]) {
    assert.throws(() => serviceTenant({ ...anthropic, extra: { websearch: block } }), /websearch/, JSON.stringify(block));
  }
});

test("a written research model must sit where the service can search with the provider's own tool", () => {
  assert.throws(() => serviceTenant({ providers: [COMPAT], model: "local/qwen-3", research: "local/qwen-3" }), /services\.research needs a model on a provider with a native search tool.*"local" is openai-compatible/);
  assert.equal(serviceTenant({ providers: [COMPAT, OPENAI], model: "local/qwen-3", research: "openai/gpt-5" }).models.services.research.model, "openai/gpt-5");
  assert.equal(serviceTenant({ providers: [COMPAT, CLAUDE_PLAN], model: "local/qwen-3", research: "claude-plan/claude-sonnet-4-6" }).models.services.research.model, "claude-plan/claude-sonnet-4-6", "a plan searches through the proxy");
});

test("the translation, skills and research services are model references the providers list", () => {
  const base = { providers: [ANTHROPIC, OPENAI], model: "anthropic/claude-sonnet-5" };
  assert.equal(serviceTenant({ ...base, translation: "openai/gpt-5" }).models.services.translation.model, "openai/gpt-5");
  assert.equal(serviceTenant({ ...base, skills: "anthropic/claude-sonnet-5" }).models.services.skills.model, "anthropic/claude-sonnet-5");
  assert.throws(() => serviceTenant({ ...base, translation: "openai/gpt-9" }), /services\.translation\.model "openai\/gpt-9" names model "gpt-9"/);
  assert.throws(() => serviceTenant({ ...base, research: "gpt-5" }), /services\.research\.model "gpt-5" is not a model reference/);
});
