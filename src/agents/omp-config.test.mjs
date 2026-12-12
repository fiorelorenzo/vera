import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseTenantText } from "../tenant/tenant.mjs";
import { OMP_DEFAULT_SETTINGS, OMP_MODEL_ROLES, OMP_RECALL_TIMEOUT_MS, installationRulesSection, ompConfigOf, ompModelOf, ompModelProblem, ompProviderOf, ompSettingsOf } from "./omp-config.mjs";

const FIXTURE = readFileSync(new URL("../tenant/tenant.homebase.fixture.yaml", import.meta.url), "utf8");
/** The fixture tenant (one provider, `claude`, with five models) with `agent` written under `dispatch.agent`. */
const tenantWith = (agent = {}) => parseTenantText(`${FIXTURE}\ndispatch:\n  agent: ${JSON.stringify(agent)}\n`);
const MEMORY = { url: "http://127.0.0.1:8333", token: "run-token", bank: "homebase-u-alice" };

test("a model is the installation's `<provider id>/<model id>`, and becomes omp's own selector for the provider omp reaches it by", () => {
  const tenant = tenantWith();
  assert.deepEqual(ompModelOf(tenant, "claude/claude-sonnet-5"), { selector: "anthropic/claude-sonnet-5", provider: "anthropic", plan: null });
  for (const [kind, service, expected] of [["anthropic", undefined, ["anthropic", null]], ["openai", undefined, ["openai", null]], ["google", undefined, ["google", null]], ["subscription", "claude", ["anthropic", "claude"]], ["subscription", "codex", ["pool-chatgpt", "codex"]]]) {
    assert.deepEqual(ompProviderOf({ kind, service }), { id: expected[0], plan: expected[1] }, `${kind} ${service ?? ""}`);
  }
  for (const kind of ["bedrock", "vertex", "openai-compatible"]) assert.equal(ompProviderOf({ kind }), null, `${kind}: the agent has no way in`);
});

test("a role's model that the installation does not offer, or the agent cannot reach, is refused with the reason", () => {
  const tenant = tenantWith();
  assert.equal(ompModelProblem(tenant, "claude/claude-opus-5"), null);
  assert.match(ompModelProblem(tenant, "claude/claude-nonexistent"), /does not offer the model "claude-nonexistent"/);
  assert.match(ompModelProblem(tenant, "other/claude-opus-5"), /provider this installation does not have/);
  assert.match(ompModelProblem(tenant, "no-slash"), /not a model reference/);
  const bedrock = { ...tenant, models: { ...tenant.models, providers: [{ id: "aws", kind: "bedrock", label: "AWS", region: "eu", models: [{ id: "m", label: "m" }] }] } };
  assert.match(ompModelProblem(bedrock, "aws/m"), /cannot reach the provider "aws" \(bedrock\)/);
  // The file does not load with such a role: Settings' save is refused with the path of the role.
  assert.throws(() => tenantWith({ models: { smol: "claude/claude-nonexistent" } }), (err) => err.issues.some((i) => i.path.join(".") === "dispatch.agent.models.smol" && /does not offer the model/.test(i.message)));
  assert.throws(() => tenantWith({ models: { clever: "claude/claude-opus-5" } }), /dispatch/, "a role omp has no setting for");
  assert.throws(() => tenantWith({ thinking: "extreme" }), /thinking/);
});

test("the settings resolve from the tenant as it is, and a tenant with no block gives the defaults", () => {
  const settings = ompSettingsOf(tenantWith({ models: { default: "claude/claude-opus-5", smol: "claude/claude-haiku-4-5-20251001" }, thinking: "low", rules: "  Be brief.  ", skills: { ignored: ["hallmark"] }, memory: { recallBudget: "high" } }));
  assert.deepEqual(Object.fromEntries(Object.entries(settings.models).map(([role, m]) => [role, m.selector])), { default: "anthropic/claude-opus-5", smol: "anthropic/claude-haiku-4-5-20251001" });
  assert.equal(settings.thinking, "low");
  assert.equal(settings.rules, "Be brief.");
  assert.deepEqual(settings.skills, { enabled: true, ignored: ["hallmark"] });
  assert.deepEqual(settings.memory, { enabled: true, recallTimeoutMs: OMP_RECALL_TIMEOUT_MS, recallBudget: "high" });
  assert.equal(ompSettingsOf(null), OMP_DEFAULT_SETTINGS);
  assert.equal(ompSettingsOf({ dispatch: {} }), OMP_DEFAULT_SETTINGS);
  assert.deepEqual(OMP_MODEL_ROLES.slice(0, 3), ["default", "smol", "slow"]);
});

test("two different settings build two different config files, and each holds only what the settings and the run say", () => {
  const a = ompConfigOf(ompSettingsOf(tenantWith({ models: { default: "claude/claude-sonnet-5", plan: "claude/claude-opus-5" }, thinking: "low", skills: { ignored: ["hallmark", "brainstorming"] } })), { memory: MEMORY });
  const b = ompConfigOf(ompSettingsOf(tenantWith({ models: { default: "claude/claude-opus-5", commit: "claude/claude-haiku-4-5-20251001" }, thinking: "xhigh", memory: { autoRetain: false, recallBudget: "low", recallTimeoutMs: 45_000 }, skills: { enabled: false } })), { memory: MEMORY });
  assert.deepEqual(a, {
    modelRoles: { default: "anthropic/claude-sonnet-5", plan: "anthropic/claude-opus-5" },
    defaultThinkingLevel: "low",
    memory: { backend: "hindsight" },
    hindsight: { apiUrl: MEMORY.url, apiToken: MEMORY.token, bankId: MEMORY.bank, scoping: "global", recallTimeoutMs: OMP_RECALL_TIMEOUT_MS },
    skills: { ignoredSkills: ["hallmark", "brainstorming"] },
  });
  assert.deepEqual(b, {
    modelRoles: { default: "anthropic/claude-opus-5", commit: "anthropic/claude-haiku-4-5-20251001" },
    defaultThinkingLevel: "xhigh",
    memory: { backend: "hindsight" },
    hindsight: { apiUrl: MEMORY.url, apiToken: MEMORY.token, bankId: MEMORY.bank, scoping: "global", recallTimeoutMs: 45_000, autoRetain: false, recallBudget: "low" },
    skills: { enabled: false },
  });
  // Nothing set and no memory: nothing to write.
  assert.deepEqual(ompConfigOf(OMP_DEFAULT_SETTINGS), {});
});

test("memory switched off in Settings gives the run no memory block even when it is bound to a bank", () => {
  const off = ompConfigOf(ompSettingsOf(tenantWith({ memory: { enabled: false } })), { memory: MEMORY });
  assert.equal("memory" in off, false);
  assert.equal("hindsight" in off, false);
});

test("a role whose model the run cannot spend is left out, a ChatGPT-only person is given the plan's model as the default, and a run on keys keeps its key's models", () => {
  const model = (selector, provider, plan) => ({ selector, provider, plan });
  const settings = { ...OMP_DEFAULT_SETTINGS, models: { default: model("anthropic/claude-opus-5", "anthropic", "claude"), smol: model("pool-chatgpt/gpt-5-mini", "pool-chatgpt", "codex"), plan: model("anthropic/claude-sonnet-5", "anthropic", null), vision: model("openai/gpt-5", "openai", null) } };
  assert.deepEqual(ompConfigOf(settings, { relay: { services: ["codex"], chatgptModels: ["gpt-5", "gpt-5-mini"] } }).modelRoles, { smol: "pool-chatgpt/gpt-5-mini", default: "pool-chatgpt/gpt-5" }, "no Claude plan: the Claude roles and the Anthropic key's model are out of reach; the plan's first model leads");
  assert.deepEqual(ompConfigOf(settings, { relay: { services: ["claude", "codex"], chatgptModels: ["gpt-5"] } }).modelRoles, { default: "anthropic/claude-opus-5", smol: "pool-chatgpt/gpt-5-mini", plan: "anthropic/claude-sonnet-5" }, "both plans: the Anthropic key's model goes through the Claude plan; an OpenAI key is not on the pool");
  assert.deepEqual(ompConfigOf(settings, { relay: null }).modelRoles, { plan: "anthropic/claude-sonnet-5", vision: "openai/gpt-5" }, "a run on the installation's keys cannot spend a plan");
});

test("the installation's standing instructions are a section of the brief, and nothing when there are none", () => {
  assert.equal(installationRulesSection(""), "");
  assert.match(installationRulesSection("Never touch the lockfile."), /## Standing instructions of this installation[\s\S]*Never touch the lockfile\./);
});
