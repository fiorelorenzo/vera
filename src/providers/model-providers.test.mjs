// The provider registry end to end. The fixture case here is the homebase fixture re-pointed at an OpenAI provider and an
// OpenAI-compatible one (and subscription ones), loaded through the real loader, then rendered: librechat.yaml's endpoints,
// librechat.env's model lists and TENANT_MODEL_PROVIDERS, secrets.env, and the agent each voice gets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "../tenant/tenant.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";
import { renderEnv, renderSecrets } from "../render/render-env.mjs";
import { agentModelFields, agentToolKeys, effortParameters, modelChoices, supportsEffort, modelProviderMap, offeredToolKeys, splitModelRef, webSearchToolOffered } from "./model-providers.mjs";
import { subscriptionProxyPort } from "../tenant/install.mjs";
import { DEFAULT_SUBSCRIPTION_PROXY_PORT, readApiKey } from "./subscription-proxy.mjs";

// The identity key is created under the config home: a scratch one, never the real one.
process.env.VERA_CONFIG_HOME = mkdtempSync(join(tmpdir(), "model-providers-config-home-"));

const HERE = dirname(fileURLToPath(import.meta.url));

/** The homebase fixture with its models block, its voices' models and its credentials replaced, loaded through the real loader. */
function providersTenant({ providers, routing, titles, voiceModels, credentials = {} }) {
  const doc = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
  delete doc.credentials.ANTHROPIC_API_KEY;
  Object.assign(doc.credentials, credentials);
  // `titles` here is `{ model, language }`: the model is the title service's (`models.services`), the language the title block's.
  // `research` rides in `routing` for the callers that name it and is the research service's model.
  const { research, ...chatRouting } = routing;
  doc.models = {
    ...doc.models,
    providers,
    routing: chatRouting,
    titles: { language: titles.language },
    services: { titles: { model: titles.model }, ...(research ? { research: { model: research } } : {}) },
  };
  // A `subscription` provider is served by the subscription proxy, which the tenant loader requires the flag for.
  if (providers.some((provider) => provider.kind === "subscription")) doc.features = { ...doc.features, subscriptionProxy: true };
  // The agents' environment names the fixture's own key, which the registry under test may not have.
  delete doc.containerHarness;
  doc.voices.forEach((voice, index) => { voice.model = voiceModels[index % voiceModels.length]; });
  const dir = mkdtempSync(join(tmpdir(), "model-providers-test-"));
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(doc));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const OPENAI = { id: "openai", kind: "openai", label: "OpenAI", models: [{ id: "gpt-5", label: "GPT-5" }, { id: "gpt-5-mini", label: "GPT-5 mini" }] };
const COMPAT = {
  id: "local",
  kind: "openai-compatible",
  label: "Local models",
  credential: "LOCAL_LLM_KEY",
  baseURL: "https://llm.example.test/v1",
  models: [{ id: "llama-4", label: "Llama 4", price: { input: 0.2, output: 0.6, cacheRead: 0.02 } }, { id: "qwen-3", label: "Qwen 3" }],
};
const CLAUDE_PLAN = { id: "claude-plan", kind: "subscription", service: "claude", label: "Claude plan", models: [{ id: "claude-sonnet-4-6", label: "Sonnet 4.6" }] };
const PLAN = { id: "plan", kind: "subscription", service: "codex", label: "ChatGPT plan", models: [{ id: "gpt-5-codex", label: "GPT-5 Codex" }] };

/** OpenAI + an OpenAI-compatible provider: the case the card names. */
const openaiAndCompatible = () =>
  providersTenant({
    providers: [OPENAI, COMPAT],
    routing: { chat: "openai/gpt-5", memoryAgent: "local/llama-4" },
    titles: { model: "openai/gpt-5-mini", language: "conversation" },
    voiceModels: ["openai/gpt-5", "local/qwen-3"],
    credentials: { OPENAI_API_KEY: "openai.key", LOCAL_LLM_KEY: "local-llm.key" },
  });

test("openai + openai-compatible: librechat.yaml renders openAI and one custom endpoint, with no anthropic endpoint and no gateway header", () => {
  const rendered = parseYaml(renderLibrechat(openaiAndCompatible()));
  assert.ok(!("anthropic" in rendered.endpoints));
  assert.equal(rendered.endpoints.openAI.titleConvo, true);
  assert.equal(rendered.endpoints.openAI.titleModel, "gpt-5-mini");
  assert.match(rendered.endpoints.openAI.titlePrompt, /\{convo\}/);
  assert.equal(rendered.endpoints.custom.length, 1);
  const [custom] = rendered.endpoints.custom;
  assert.equal(custom.name, "local");
  assert.equal(custom.apiKey, "${LOCAL_LLM_KEY}", "the key is the credential's variable, never its value");
  assert.equal(custom.baseURL, "https://llm.example.test/v1");
  assert.deepEqual(custom.models, { default: ["llama-4", "qwen-3"], fetch: false });
  assert.equal(custom.modelDisplayLabel, "Local models");
  assert.ok(!("titleModel" in custom), "the title model is OpenAI's: the custom endpoint titles with the conversation's own model");
  assert.equal(custom.titleConvo, true);
  // Without it a streamed turn reports no token counts, and one with a tool call writes no ledger row.
  assert.deepEqual(custom.addParams, { streamUsage: true });
  // The price override reaches LibreChat's own per-million-token table, with the tenant's window; a model with no price adds nothing.
  assert.deepEqual(custom.tokenConfig, { "llama-4": { prompt: 0.2, completion: 0.6, context: 200000, cacheRead: 0.02 } });
});

test("a transactions block is always rendered; balance stays opt-in", () => {
  const tenant = openaiAndCompatible();
  const rendered = parseYaml(renderLibrechat(tenant));
  assert.deepEqual(rendered.transactions, { enabled: true });
  assert.ok(!("balance" in rendered));
  const withSpend = structuredClone(tenant);
  withSpend.spend = { perUser: { start: 5, refill: 5, interval: { value: 1, unit: "days" } } };
  const spend = parseYaml(renderLibrechat(withSpend));
  assert.deepEqual(spend.transactions, { enabled: true });
  assert.equal(spend.balance.enabled, true);
});

test("memory follows the memory model's provider: native agent on its own provider's name, where Hindsight is not the memory", () => {
  const tenant = openaiAndCompatible();
  tenant.features.memory = false;
  assert.deepEqual(parseYaml(renderLibrechat(tenant)).memory, { disabled: false, agent: { enabled: true, provider: "local", model: "llama-4" } });
  const openaiMemory = structuredClone(tenant);
  openaiMemory.models.routing.memoryAgent = "openai/gpt-5-mini";
  assert.equal(parseYaml(renderLibrechat(openaiMemory)).memory.agent.provider, "openAI");
});

test("memory agent is off wherever Hindsight is the memory, whatever provider the memory model sits on", () => {
  const tenant = openaiAndCompatible();
  tenant.features.memory = true;
  assert.deepEqual(parseYaml(renderLibrechat(tenant)).memory, { disabled: true });
});

test("a ChatGPT subscription is a custom endpoint at the loopback proxy on the install's port, keyed by the proxy's client key variable and no credential of its own", () => {
  const tenant = providersTenant({
    providers: [PLAN],
    routing: { chat: "plan/gpt-5-codex", memoryAgent: "plan/gpt-5-codex" },
    titles: { model: "plan/gpt-5-codex", language: "conversation" },
    voiceModels: ["plan/gpt-5-codex"],
  });
  const [custom] = parseYaml(renderLibrechat(tenant)).endpoints.custom;
  assert.equal(custom.name, "plan");
  assert.equal(custom.baseURL, `http://127.0.0.1:${DEFAULT_SUBSCRIPTION_PROXY_PORT}/v1`);
  assert.equal(custom.apiKey, "${SUBSCRIPTION_PROXY_API_KEY}");
  assert.equal(custom.titleModel, "gpt-5-codex");
  assert.deepEqual(custom.addParams, { streamUsage: true });
  const moved = parseYaml(renderLibrechat(tenant, { subscriptionProxyPort: 9123 })).endpoints.custom[0];
  assert.equal(moved.baseURL, "http://127.0.0.1:9123/v1");
  assert.ok(!JSON.stringify(parseYaml(renderLibrechat(tenant))).includes("sk-"), "no credential value anywhere");
  assert.doesNotMatch(renderEnv(tenant), /ANTHROPIC_REVERSE_PROXY|unused-see-subscription-proxy/, "a ChatGPT plan adds no anthropic line");
  assert.match(renderEnv(tenant), /^TENANT_SUBSCRIPTION_PROXY_URL=http:\/\/127\.0\.0\.1:8331$/m);
  assert.deepEqual(modelProviderMap(tenant).plan["gpt-5-codex"], { providerId: "plan", providerKind: "subscription", service: "codex" });
  assert.equal(modelChoices(tenant)[0].service, "codex");
});

test("a Claude subscription is a custom endpoint speaking Anthropic at the proxy: the client key as the key, the proxy's address without /v1, and no anthropic env at all", () => {
  const tenant = providersTenant({
    providers: [CLAUDE_PLAN],
    routing: { chat: "claude-plan/claude-sonnet-4-6", memoryAgent: "claude-plan/claude-sonnet-4-6" },
    titles: { model: "claude-plan/claude-sonnet-4-6", language: "conversation" },
    voiceModels: ["claude-plan/claude-sonnet-4-6"],
  });
  const librechat = parseYaml(renderLibrechat(tenant));
  assert.equal(librechat.endpoints.anthropic, undefined, "a plan alone renders no built-in anthropic endpoint");
  assert.equal(librechat.endpoints.custom.length, 1);
  const [custom] = librechat.endpoints.custom;
  assert.equal(custom.name, "claude-plan");
  assert.equal(custom.provider, "anthropic");
  assert.equal(custom.addParams, undefined, "the Anthropic client reports usage without being asked");
  assert.equal(custom.baseURL, `http://127.0.0.1:${DEFAULT_SUBSCRIPTION_PROXY_PORT}`, "the Anthropic client appends /v1/messages itself");
  assert.equal(custom.apiKey, "${SUBSCRIPTION_PROXY_API_KEY}");
  assert.equal(parseYaml(renderLibrechat(tenant, { subscriptionProxyPort: 9123 })).endpoints.custom[0].baseURL, "http://127.0.0.1:9123");
  const env = renderEnv(tenant);
  assert.doesNotMatch(env, /^ANTHROPIC_/m, "no anthropic variable: the endpoint is not the built-in one");
  assert.match(env, /^ENDPOINTS=agents$/m);
  assert.match(env, /^TENANT_SUBSCRIPTION_PROXY_URL=/m);
  assert.deepEqual(modelProviderMap(tenant)["claude-plan"]["claude-sonnet-4-6"], { providerId: "claude-plan", providerKind: "subscription", service: "claude" });
  assert.deepEqual(parseYaml(renderLibrechat(tenant)).memory, { disabled: true }, "Hindsight is the memory: LibreChat's agent stays off on a subscription endpoint too");
  tenant.features.memory = false;
  assert.equal(parseYaml(renderLibrechat(tenant)).memory.agent.provider, "claude-plan", "the memory agent names the custom endpoint");
});

// A Claude plan and an Anthropic key on one installation, the same model id on both.
test("a Claude plan beside an Anthropic key: the key is the built-in anthropic endpoint, the plan a custom one, and the ledger map tells the same model id apart", () => {
  const sameModel = { ...CLAUDE_PLAN, models: [{ id: "claude-sonnet-5", label: "Sonnet 5 (plan)" }] };
  const tenant = providersTenant({
    providers: [sameModel, { ...ANTHROPIC_KEY }],
    routing: { chat: "claude-plan/claude-sonnet-5", memoryAgent: "anthropic/claude-sonnet-5" },
    titles: { model: "anthropic/claude-sonnet-5", language: "conversation" },
    voiceModels: ["claude-plan/claude-sonnet-5", "anthropic/claude-sonnet-5"],
    credentials: { ANTHROPIC_API_KEY: "anthropic.key" },
  });
  const librechat = parseYaml(renderLibrechat(tenant));
  assert.equal(librechat.endpoints.anthropic.titleConvo, true);
  assert.equal(librechat.endpoints.anthropic.headers, undefined, "the key's endpoint carries no proxy header");
  assert.deepEqual(librechat.endpoints.custom.map((entry) => [entry.name, entry.provider]), [["claude-plan", "anthropic"]]);
  const env = renderEnv(tenant);
  assert.match(env, /^ENDPOINTS=agents,anthropic$/m);
  assert.doesNotMatch(env, /^ANTHROPIC_REVERSE_PROXY=/m, "the key goes to Anthropic itself, never to the proxy");
  assert.match(env, /^ANTHROPIC_MODELS=claude-sonnet-5$/m);
  assert.deepEqual(modelProviderMap(tenant), {
    "claude-plan": { "claude-sonnet-5": { providerId: "claude-plan", providerKind: "subscription", service: "claude" } },
    anthropic: { "claude-sonnet-5": { providerId: "anthropic", providerKind: "anthropic" } },
  });
  assert.deepEqual(tenant.voices.slice(0, 2).map((voice) => agentModelFields(tenant, voice, { maxContextTokens: 1, maxOutputTokens: 1 }).provider), ["claude-plan", "anthropic"]);
});

test("a Claude plan sits beside either of anthropic or vertex, and the two together are still refused", () => {
  for (const identity of [ANTHROPIC_KEY, VERTEX]) {
    const modelId = identity.models[0].id;
    assert.doesNotThrow(() => searchTenant([CLAUDE_PLAN, identity], [`${identity.id}/${modelId}`]), identity.kind);
  }
  assert.throws(() => searchTenant([ANTHROPIC_KEY, VERTEX], ["anthropic/claude-sonnet-5"]), /both render LibreChat's one anthropic endpoint/);
  assert.throws(() => searchTenant([{ ...CLAUDE_PLAN, id: "anthropic" }], ["anthropic/claude-sonnet-4-6"]), /cannot be called "anthropic"/, "a plan is a custom endpoint now, so it cannot take the built-in name");
});

// The proxy cloaks a Claude plan's requests as Claude Code, so a `completion` title (instruction and conversation as one user
// message, no system prompt of ours) was answered as a chat turn ("I should clarify that I'm Claude, not Claude Code ...", 200 characters,
// saved as the title). Measured against the live proxy: `completion` answered in prose on the "search the web for what Claude Code is"
// question; a forced tool call (`structured`) gave a five-word title every time. Only the Claude plan's endpoint carries it.
test("a Claude subscription titles with a forced tool call (titleMethod structured), and no other endpoint opts in", () => {
  const claudePlan = providersTenant({
    providers: [CLAUDE_PLAN],
    routing: { chat: "claude-plan/claude-sonnet-4-6", memoryAgent: "claude-plan/claude-sonnet-4-6" },
    titles: { model: "claude-plan/claude-sonnet-4-6", language: "conversation" },
    voiceModels: ["claude-plan/claude-sonnet-4-6"],
  });
  const [anthropic] = parseYaml(renderLibrechat(claudePlan)).endpoints.custom;
  assert.equal(anthropic.titleMethod, "structured");
  assert.equal(anthropic.titleConvo, true);
  assert.equal(anthropic.titleModel, "claude-sonnet-4-6");
  assert.match(anthropic.titlePrompt, /\{convo\}/, "the structured chain fills the same {convo} placeholder");

  const chatgptPlan = providersTenant({
    providers: [PLAN],
    routing: { chat: "plan/gpt-5-codex", memoryAgent: "plan/gpt-5-codex" },
    titles: { model: "plan/gpt-5-codex", language: "conversation" },
    voiceModels: ["plan/gpt-5-codex"],
  });
  assert.ok(!("titleMethod" in parseYaml(renderLibrechat(chatgptPlan)).endpoints.custom[0]), "a ChatGPT plan keeps the default completion title");

  const direct = parseYaml(renderLibrechat(openaiAndCompatible())).endpoints;
  assert.ok(!("titleMethod" in direct.openAI) && !("titleMethod" in direct.custom[0]), "a direct key keeps the default completion title");
});

test("secrets.env carries the proxy's client key for a subscription provider (made once, never rotated), and no other file does", () => {
  const clientsDir = mkdtempSync(join(tmpdir(), "model-providers-clients-"));
  const outDir = mkdtempSync(join(tmpdir(), "model-providers-out-"));
  const tenant = providersTenant({
    providers: [PLAN],
    routing: { chat: "plan/gpt-5-codex", memoryAgent: "plan/gpt-5-codex" },
    titles: { model: "plan/gpt-5-codex", language: "conversation" },
    voiceModels: ["plan/gpt-5-codex"],
  });
  tenant.credentials = {};
  tenant.inbox = undefined;
  try {
    const first = readFileSync(renderSecrets(tenant, { clientsDir, outDir }).path, "utf8");
    const key = readApiKey(join(clientsDir, tenant.id));
    assert.ok(key && key.length >= 32);
    assert.match(first, new RegExp(`^SUBSCRIPTION_PROXY_API_KEY=${key}$`, "m"));
    assert.ok(!renderEnv(tenant).includes(key));
    assert.equal(readFileSync(renderSecrets(tenant, { clientsDir, outDir }).path, "utf8").includes(key), true);
    assert.equal(readApiKey(join(clientsDir, tenant.id)), key);
    const none = openaiAndCompatible();
    none.credentials = { OPENAI_API_KEY: "o.key", LOCAL_LLM_KEY: "l.key" };
    none.inbox = undefined;
    writeFileSync(join(clientsDir, tenant.id, "o.key"), "x\n");
    writeFileSync(join(clientsDir, tenant.id, "l.key"), "y\n");
    assert.doesNotMatch(readFileSync(renderSecrets(none, { clientsDir, outDir }).path, "utf8"), /SUBSCRIPTION_PROXY_API_KEY/);
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("the subscription proxy port is an install setting with a neutral default, and a bad one is refused", () => {
  assert.equal(subscriptionProxyPort({}), DEFAULT_SUBSCRIPTION_PROXY_PORT);
  assert.equal(subscriptionProxyPort({ VERA_SUBSCRIPTION_PROXY_PORT: "9123" }), 9123);
  assert.throws(() => subscriptionProxyPort({ VERA_SUBSCRIPTION_PROXY_PORT: "http" }), /not a port number/);
  assert.throws(() => subscriptionProxyPort({ VERA_SUBSCRIPTION_PROXY_PORT: "70000" }), /not a port number/);
});

test("openai + openai-compatible: librechat.env carries OPENAI_MODELS, the endpoint order and TENANT_MODEL_PROVIDERS, and no anthropic or gateway line", () => {
  const tenant = openaiAndCompatible();
  const text = renderEnv(tenant);
  assert.doesNotMatch(text, /\{\{(?!VERA_USER_BANK)/);
  assert.match(text, /^OPENAI_MODELS=gpt-5,gpt-5-mini$/m);
  assert.match(text, /^ENDPOINTS=agents,openAI$/m);
  assert.doesNotMatch(text, /^ANTHROPIC_/m);
  assert.doesNotMatch(text, /^BEDROCK_AWS_/m);
  const value = text.split("\n").find((l) => l.startsWith("TENANT_MODEL_PROVIDERS=")).slice("TENANT_MODEL_PROVIDERS=".length);
  assert.ok(value.startsWith("'") && value.endsWith("'"), "single quotes: compose reads the JSON literally");
  assert.deepEqual(JSON.parse(value.slice(1, -1)), {
    openAI: {
      "gpt-5": { providerId: "openai", providerKind: "openai" },
      "gpt-5-mini": { providerId: "openai", providerKind: "openai" },
    },
    local: {
      "llama-4": { providerId: "local", providerKind: "openai-compatible" },
      "qwen-3": { providerId: "local", providerKind: "openai-compatible" },
    },
  });
  assert.deepEqual(modelProviderMap(tenant).local["llama-4"], { providerId: "local", providerKind: "openai-compatible" });
});

test("TENANT_MODEL_CHOICES names every provider and model for the picker, on the endpoint modelProviderMap files it under", () => {
  const tenant = openaiAndCompatible();
  const text = renderEnv(tenant);
  const value = text.split("\n").find((l) => l.startsWith("TENANT_MODEL_CHOICES=")).slice("TENANT_MODEL_CHOICES=".length);
  assert.ok(value.startsWith("'") && value.endsWith("'"), "single quotes: compose reads the JSON literally");
  const choices = JSON.parse(value.slice(1, -1));
  assert.deepEqual(choices, modelChoices(tenant));
  assert.deepEqual(choices.map((c) => [c.id, c.label, c.kind, c.endpoint]), [
    ["openai", "OpenAI", "openai", "openAI"],
    ["local", "Local models", "openai-compatible", "local"],
  ]);
  assert.deepEqual(choices[1].models, [{ id: "llama-4", label: "Llama 4" }, { id: "qwen-3", label: "Qwen 3" }]);
  // every listed model is in the map the head resolves a reference through
  const map = modelProviderMap(tenant);
  for (const provider of choices) for (const model of provider.models) assert.equal(map[provider.endpoint][model.id].providerId, provider.id);
});

test("TENANT_MODEL_PROVIDERS is rendered for the fixture tenant too", () => {
  const text = renderEnv(parseTenantWithGateway());
  assert.match(text, /^TENANT_MODEL_PROVIDERS='\{.*"claude-opus-5":\{"providerId":"claude","providerKind":"anthropic"\}.*\}'$/m);
});

function parseTenantWithGateway() {
  const dir = mkdtempSync(join(tmpdir(), "model-providers-gw-"));
  writeFileSync(join(dir, "tenant.yaml"), readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("renderSecrets writes only the credentials' values to secrets.env, and a native key under the variable LibreChat reads", () => {
  const clientsDir = mkdtempSync(join(tmpdir(), "model-providers-clients-"));
  const outDir = mkdtempSync(join(tmpdir(), "model-providers-out-"));
  const tenant = openaiAndCompatible();
  tenant.models.providers[0].credential = "WORK_OPENAI_KEY";
  tenant.credentials = { WORK_OPENAI_KEY: "work-openai.key", LOCAL_LLM_KEY: "local-llm.key" };
  tenant.inbox = undefined;
  mkdirSync(join(clientsDir, tenant.id), { recursive: true });
  writeFileSync(join(clientsDir, tenant.id, "work-openai.key"), "sk-openai-value\n");
  writeFileSync(join(clientsDir, tenant.id, "local-llm.key"), "local-value\n");
  try {
    const { path, refs } = renderSecrets(tenant, { clientsDir, outDir });
    const written = readFileSync(path, "utf8");
    assert.match(written, /^LOCAL_LLM_KEY=local-value$/m, "the custom endpoint's ${LOCAL_LLM_KEY}");
    assert.match(written, /^OPENAI_API_KEY=sk-openai-value$/m, "the native variable LibreChat reads");
    assert.ok(refs.includes("OPENAI_API_KEY"));
    for (const rendered of [renderLibrechat(tenant), renderEnv(tenant)]) assert.ok(!rendered.includes("sk-openai-value") && !rendered.includes("local-value"), "a credential value reaches secrets.env only");
  } finally {
    rmSync(clientsDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("each voice's agent carries its provider's LibreChat name and model id; web_search is on where the provider searches, false only on an Anthropic agent that cannot (Vertex)", () => {
  const tenant = openaiAndCompatible();
  const window = { maxContextTokens: 200000, maxOutputTokens: 32000 };
  const [first, second] = tenant.voices;
  assert.deepEqual(agentModelFields(tenant, first, window), { provider: "openAI", model: "gpt-5", model_parameters: { ...window, web_search: true } });
  assert.deepEqual(agentModelFields(tenant, second, window), { provider: "local", model: "qwen-3", model_parameters: window });
  const direct = parseTenantWithGateway();
  assert.deepEqual(agentModelFields(direct, direct.voices[0], window), { provider: "anthropic", model: "claude-opus-5", model_parameters: { ...window, web_search: true } });
  const vertex = searchTenant([VERTEX], ["vertex/claude-sonnet-5"]);
  assert.deepEqual(agentModelFields(vertex, vertex.voices[0], window), { provider: "anthropic", model: "claude-sonnet-5", model_parameters: { ...window, web_search: false } });
});

test("a model id holding a slash keeps the whole id after the first slash", () => {
  assert.deepEqual(splitModelRef("router/meta/llama-4"), { providerId: "router", modelId: "meta/llama-4" });
  assert.equal(splitModelRef("no-slash"), null);
  assert.equal(splitModelRef("/model"), null);
  assert.equal(splitModelRef("provider/"), null);
});

test("two kinds of one built-in endpoint cannot sit together, and openai next to an anthropic endpoint at its own address renders both endpoints", () => {
  assert.throws(() => providersTenant({
    providers: [OPENAI, { ...OPENAI, id: "openai-2", models: [{ id: "gpt-6", label: "GPT-6" }] }],
    routing: { chat: "openai/gpt-5", memoryAgent: "openai/gpt-5" },
    titles: { model: "openai/gpt-5", language: "conversation" },
    voiceModels: ["openai/gpt-5"],
    credentials: { OPENAI_API_KEY: "openai.key" },
  }), /more than one provider renders LibreChat's one openAI endpoint/);
  const mixed = providersTenant({
    providers: [{ id: "claude", kind: "anthropic", baseURL: "http://172.24.0.1:4000", label: "Claude", models: [{ id: "claude-opus-5", label: "Opus" }] }, OPENAI],
    routing: { chat: "claude/claude-opus-5", memoryAgent: "claude/claude-opus-5" },
    titles: { model: "claude/claude-opus-5", language: "conversation" },
    voiceModels: ["claude/claude-opus-5", "openai/gpt-5"],
    credentials: { ANTHROPIC_API_KEY: "anthropic.key", OPENAI_API_KEY: "openai.key" },
  });
  const rendered = parseYaml(renderLibrechat(mixed));
  assert.equal(rendered.endpoints.anthropic.titleModel, "claude-opus-5");
  assert.equal(rendered.endpoints.openAI.titleConvo, true);
  assert.ok(!("titleModel" in rendered.endpoints.openAI));
  const env = renderEnv(mixed);
  assert.match(env, /^ENDPOINTS=agents,anthropic,openAI$/m);
  assert.match(env, /^ANTHROPIC_REVERSE_PROXY=http:\/\/172\.24\.0\.1:4000$/m);
  assert.match(env, /^OPENAI_MODELS=gpt-5,gpt-5-mini$/m);
});

test("the same model id under an OpenAI provider and a ChatGPT plan is told apart by endpoint", () => {
  const tenant = providersTenant({
    providers: [OPENAI, { ...PLAN, models: [{ id: "gpt-5", label: "GPT-5 (plan)" }] }],
    routing: { chat: "openai/gpt-5", memoryAgent: "plan/gpt-5" },
    titles: { model: "openai/gpt-5-mini", language: "conversation" },
    voiceModels: ["openai/gpt-5", "plan/gpt-5"],
    credentials: { OPENAI_API_KEY: "openai.key" },
  });
  assert.deepEqual(modelProviderMap(tenant), {
    openAI: { "gpt-5": { providerId: "openai", providerKind: "openai" }, "gpt-5-mini": { providerId: "openai", providerKind: "openai" } },
    plan: { "gpt-5": { providerId: "plan", providerKind: "subscription", service: "codex" } },
  });
});

// ---- the model's own web search ------------------------------------------------------------------------------------

const ANTHROPIC_KEY = { id: "anthropic", kind: "anthropic", label: "Anthropic", models: [{ id: "claude-sonnet-5", label: "Sonnet 5" }] };
const VERTEX = { id: "vertex", kind: "vertex", label: "Vertex", region: "eu", models: [{ id: "claude-sonnet-5", label: "Sonnet 5 (Vertex)" }] };
const WINDOW = { maxContextTokens: 200000, maxOutputTokens: 32000 };

/** One voice per model reference, on a tenant whose providers are the ones those references name. */
function searchTenant(providers, voiceModels, { research, chat = voiceModels[0] } = {}) {
  return providersTenant({
    providers,
    routing: { chat, memoryAgent: chat, ...(research ? { research } : {}) },
    titles: { model: chat, language: "conversation" },
    voiceModels,
    credentials: { ANTHROPIC_API_KEY: "anthropic.key", OPENAI_API_KEY: "openai.key", LOCAL_LLM_KEY: "local-llm.key", GOOGLE_SERVICE_KEY_FILE: "gcp.json" },
  });
}

const webSearchOf = (tenant) => tenant.voices.map((voice) => agentModelFields(tenant, voice, WINDOW).model_parameters.web_search);

test("a voice on a Claude plan, one on an Anthropic key, one on a ChatGPT plan and one on an OpenAI key are agents that search the web themselves", () => {
  const plans = searchTenant([CLAUDE_PLAN, PLAN, OPENAI], ["claude-plan/claude-sonnet-4-6", "plan/gpt-5-codex", "openai/gpt-5"]);
  assert.deepEqual(plans.voices.slice(0, 3).map((voice) => agentModelFields(plans, voice, WINDOW)).map((f) => [f.provider, f.model_parameters.web_search]), [["claude-plan", true], ["plan", true], ["openAI", true]]);
  const both = searchTenant([CLAUDE_PLAN, ANTHROPIC_KEY], ["claude-plan/claude-sonnet-4-6", "anthropic/claude-sonnet-5"]);
  assert.deepEqual(both.voices.slice(0, 2).map((voice) => agentModelFields(both, voice, WINDOW).model_parameters.web_search), [true, true], "a Claude plan beside a key");
  const key = searchTenant([ANTHROPIC_KEY, COMPAT], ["anthropic/claude-sonnet-5", "local/qwen-3"]);
  assert.deepEqual(agentModelFields(key, key.voices[0], WINDOW), { provider: "anthropic", model: "claude-sonnet-5", model_parameters: { ...WINDOW, web_search: true } });
  for (const tenant of [plans, key]) assert.equal(webSearchToolOffered(tenant, tenant.voices[0]), false, "a voice that searches itself is never offered a second search through MCP");
});

test("a provider with no native search is not asked for it: Vertex writes false (a server tool fails every message), an OpenAI-compatible agent carries none", () => {
  assert.equal(webSearchOf(searchTenant([VERTEX], ["vertex/claude-sonnet-5"]))[0], false);
  const compat = searchTenant([COMPAT], ["local/qwen-3"]);
  assert.ok(!("web_search" in agentModelFields(compat, compat.voices[0], WINDOW).model_parameters));
});

test("the websearch server's web_search tool goes only to a voice that cannot search, and only where the research model can: nobody is offered a tool that can only fail", () => {
  const keys = ["web_fetch_mcp_websearch", "web_search_mcp_websearch", "list_runs_mcp_dispatch"];
  const withResearch = searchTenant([COMPAT, OPENAI, CLAUDE_PLAN], ["local/qwen-3", "openai/gpt-5", "claude-plan/claude-sonnet-4-6"], { research: "openai/gpt-5" });
  const [local, openai, plan] = withResearch.voices;
  assert.deepEqual(offeredToolKeys(withResearch, local, keys), keys, "an OpenAI-compatible voice has the tool, answered by the research model");
  assert.deepEqual(offeredToolKeys(withResearch, openai, keys), ["web_fetch_mcp_websearch", "list_runs_mcp_dispatch"]);
  assert.deepEqual(offeredToolKeys(withResearch, plan, keys), ["web_fetch_mcp_websearch", "list_runs_mcp_dispatch"], "web_fetch stays for every voice: it reads a page, which native search does not");
  // No research model that can search: the chat model is on the compatible endpoint, so the tool could only answer an error.
  const without = searchTenant([COMPAT, CLAUDE_PLAN], ["local/qwen-3", "claude-plan/claude-sonnet-4-6"]);
  assert.deepEqual(offeredToolKeys(without, without.voices[0], keys), ["web_fetch_mcp_websearch", "list_runs_mcp_dispatch"]);
  // `web_research` is the research model's own multi-round tool: every voice that mounts the server is offered it, whatever its model can do, wherever the tenant has such a model.
  const both = [...keys, "web_research_mcp_websearch"];
  for (const voice of withResearch.voices.slice(0, 3)) assert.ok(offeredToolKeys(withResearch, voice, both).includes("web_research_mcp_websearch"), voice.model);
  assert.ok(!offeredToolKeys(without, without.voices[0], both).includes("web_research_mcp_websearch"), "no research model that can search: a tool that could only answer an error is not offered");
  // The code reader's `repo_research` is the same research job: offered and withheld with it.
  const reading = ["repo_tree_mcp_code-reader", "repo_research_mcp_code-reader"];
  assert.deepEqual(offeredToolKeys(withResearch, local, reading), reading);
  assert.deepEqual(offeredToolKeys(without, without.voices[0], reading), ["repo_tree_mcp_code-reader"]);
  // A research model on a plan is a research model for a service call: a Claude plan sends Anthropic's search tool through the proxy.
  const onPlan = searchTenant([COMPAT, CLAUDE_PLAN], ["local/qwen-3"], { research: "claude-plan/claude-sonnet-4-6" });
  assert.deepEqual(offeredToolKeys(onPlan, onPlan.voices[0], keys), keys);
  // ...and a kind with no native search tool is refused at load.
  assert.throws(() => searchTenant([COMPAT, CLAUDE_PLAN], ["local/qwen-3"], { research: "local/qwen-3" }), /services\.research needs a model on a provider with a native search tool/);
});

test("interface.webSearch is not rendered: the role sync owns WEB_SEARCH.USE, and a head start would give it back to a member role without the connector", () => {
  const rendered = parseYaml(renderLibrechat(searchTenant([CLAUDE_PLAN], ["claude-plan/claude-sonnet-4-6"])));
  assert.equal("webSearch" in rendered.interface, false);
});

test("no endpoint of a subscription provider fetches its own model list: each is a custom endpoint rendered with fetch off, and its models come from the tenant file", () => {
  const tenant = providersTenant({
    providers: [CLAUDE_PLAN, PLAN],
    routing: { chat: "claude-plan/claude-sonnet-4-6", memoryAgent: "claude-plan/claude-sonnet-4-6" },
    titles: { model: "claude-plan/claude-sonnet-4-6", language: "conversation" },
    voiceModels: ["claude-plan/claude-sonnet-4-6"],
  });
  const librechat = parseYaml(renderLibrechat(tenant));
  const plan = librechat.endpoints.custom.find((entry) => entry.name === "plan");
  assert.deepEqual(plan.models, { default: ["gpt-5-codex"], fetch: false }, "a fetch would reach the proxy with the client key and list every person's models, outside the prefix and the assignment");
  const claude = librechat.endpoints.custom.find((entry) => entry.name === "claude-plan");
  assert.deepEqual(claude.models, { default: ["claude-sonnet-4-6"], fetch: false });
  assert.equal(librechat.endpoints.anthropic, undefined);
  assert.doesNotMatch(JSON.stringify(librechat), /"fetch":true/);
});

test("a voice that may ask and show cards is created with ask_user_question, which equips it with present; any other voice gets its mounted tools alone", () => {
  const mounted = ["create_note_mcp_double"];
  assert.deepEqual(agentToolKeys({ asks: true }, mounted), ["create_note_mcp_double", "ask_user_question"]);
  assert.deepEqual(agentToolKeys({ asks: false }, mounted), mounted);
  assert.deepEqual(agentToolKeys({}, mounted), mounted);
});

test("effort is sent only where the model has the setting, and never for normal", () => {
  const claude = { id: "a", kind: "anthropic" };
  assert.deepEqual(effortParameters(claude, "claude-opus-5-5", "quick"), { effort: "low" });
  assert.deepEqual(effortParameters(claude, "claude-opus-4-6", "deep"), { effort: "max" });
  assert.deepEqual(effortParameters(claude, "claude-opus-5-5", "deep"), { effort: "xhigh" });
  assert.deepEqual(effortParameters(claude, "claude-opus-5-5", "normal"), {});
  assert.deepEqual(effortParameters(claude, "claude-haiku-4-5-20251001", "deep"), {});
  assert.equal(supportsEffort(claude, "claude-sonnet-4-20250514"), false);
  assert.deepEqual(effortParameters({ id: "p", kind: "subscription", service: "codex" }, "gpt-5.5", "deep"), { reasoning_effort: "high" });
  assert.deepEqual(effortParameters({ id: "g", kind: "google" }, "gemini-3-pro", "quick"), { thinkingLevel: "low" });
  assert.equal(supportsEffort({ id: "l", kind: "openai-compatible" }, "qwen-3"), false);
});
