import { test } from "node:test";
import assert from "node:assert/strict";
import { OMP_DEFAULT_SETTINGS, OMP_MODEL_ROLES, OMP_RECALL_TIMEOUT_MS, installationRulesSection, ompConfigOf } from "./omp-config.mjs";

const model = (selector, provider, plan = null) => ({ selector, provider, plan });
/** Settings as a run is given them: the defaults with `over` on top. */
const settingsWith = (over = {}) => ({ ...OMP_DEFAULT_SETTINGS, ...over });
const MEMORY = { url: "http://127.0.0.1:8333", token: "run-token", bank: "homebase-u-alice" };

test("two different settings build two different config files, and each holds only what the settings and the run say", () => {
  const a = ompConfigOf(settingsWith({ models: { default: model("anthropic/claude-sonnet-5", "anthropic"), plan: model("anthropic/claude-opus-5", "anthropic") }, thinking: "low", skills: { enabled: true, ignored: ["hallmark", "brainstorming"] } }), { memory: MEMORY });
  const b = ompConfigOf(settingsWith({ models: { default: model("anthropic/claude-opus-5", "anthropic"), commit: model("anthropic/claude-haiku-4-5-20251001", "anthropic") }, thinking: "xhigh", memory: { enabled: true, autoRetain: false, recallBudget: "low", recallTimeoutMs: 45_000 }, skills: { enabled: false, ignored: [] } }), { memory: MEMORY });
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
  const off = ompConfigOf(settingsWith({ memory: { enabled: false, recallTimeoutMs: OMP_RECALL_TIMEOUT_MS } }), { memory: MEMORY });
  assert.equal("memory" in off, false);
  assert.equal("hindsight" in off, false);
});

test("a role whose model the run cannot spend is left out, a ChatGPT-only person is given the plan's model as the default, and a run on keys keeps its key's models", () => {
  const settings = { ...OMP_DEFAULT_SETTINGS, models: { default: model("anthropic/claude-opus-5", "anthropic", "claude"), smol: model("pool-chatgpt/gpt-5-mini", "pool-chatgpt", "codex"), plan: model("anthropic/claude-sonnet-5", "anthropic", null), vision: model("openai/gpt-5", "openai", null) } };
  assert.deepEqual(ompConfigOf(settings, { relay: { services: ["codex"], chatgptModels: ["gpt-5", "gpt-5-mini"] } }).modelRoles, { smol: "pool-chatgpt/gpt-5-mini", default: "pool-chatgpt/gpt-5" }, "no Claude plan: the Claude roles and the Anthropic key's model are out of reach; the plan's first model leads");
  assert.deepEqual(ompConfigOf(settings, { relay: { services: ["claude", "codex"], chatgptModels: ["gpt-5"] } }).modelRoles, { default: "anthropic/claude-opus-5", smol: "pool-chatgpt/gpt-5-mini", plan: "anthropic/claude-sonnet-5" }, "both plans: the Anthropic key's model goes through the Claude plan; an OpenAI key is not on the pool");
  assert.deepEqual(ompConfigOf(settings, { relay: null }).modelRoles, { plan: "anthropic/claude-sonnet-5", vision: "openai/gpt-5" }, "a run on the installation's keys cannot spend a plan");
});

test("the installation's standing instructions are a section of the brief, and nothing when there are none", () => {
  assert.equal(installationRulesSection(""), "");
  assert.match(installationRulesSection("Never touch the lockfile."), /## Standing instructions of this installation[\s\S]*Never touch the lockfile\./);
});
