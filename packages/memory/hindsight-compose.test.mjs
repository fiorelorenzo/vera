import { test } from "node:test";
import assert from "node:assert/strict";
import { COMPOSE_HINDSIGHT_URL, HINDSIGHT_IMAGE, HINDSIGHT_NETWORK, HINDSIGHT_RELAY_SERVICE, OBSERVATIONS_MISSION, extractionTarget, hindsightEnv, hindsightUrlFor, memoryPlan, runsHindsight } from "./hindsight-compose.mjs";

const provider = (over) => ({ id: "p", kind: "anthropic", label: "P", models: [{ id: "m1", label: "m1" }], ...over });
const tenant = (providerOver = {}, over = {}) => ({
  id: "t",
  deploy: { profile: "compose" },
  features: { memory: true },
  models: { providers: [provider(providerOver)], routing: { chat: "p/m1", memoryAgent: "p/m1" } },
  credentials: { HINDSIGHT_API_KEY: "hindsight.token", ANTHROPIC_API_KEY: "a.secret", OPENAI_API_KEY: "o.secret", GOOGLE_KEY: "k.secret", COMPAT_KEY: "c.secret" },
  ...over,
});
const VALUES = { HINDSIGHT_API_KEY: "hs-key-0123", ANTHROPIC_API_KEY: "sk-ant-x", OPENAI_API_KEY: "sk-openai", GOOGLE_KEY: "g-key", COMPAT_KEY: "c-key" };
const read = (ref) => VALUES[ref];
const linesOf = (text) => Object.fromEntries(text.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

test("the image is pinned by tag and digest, and the address is on the bridge's subnet", () => {
  assert.match(HINDSIGHT_IMAGE, /^ghcr\.io\/vectorize-io\/hindsight:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  assert.equal(COMPOSE_HINDSIGHT_URL, "http://172.30.6.10:8888");
  assert.ok(HINDSIGHT_NETWORK.address.startsWith("172.30.6.") && HINDSIGHT_NETWORK.gateway === "172.30.6.1" && HINDSIGHT_NETWORK.subnet === "172.30.6.0/24");
});

test("the gate's upstream: an explicit address, else the install's own Hindsight; an install runs one when memory is on", () => {
  assert.equal(hindsightUrlFor({}), COMPOSE_HINDSIGHT_URL);
  assert.equal(hindsightUrlFor({ MEMORY_GATE_HINDSIGHT_URL: "http://10.0.0.5:9000" }), "http://10.0.0.5:9000", "an address the install names wins");
  assert.equal(runsHindsight(tenant()), true);
  assert.equal(runsHindsight(tenant({}, { features: { memory: false } })), false);
});

test("the memory model's provider decides how Hindsight reaches it, with the key of that provider", () => {
  assert.deepEqual(extractionTarget(tenant()), { provider: "anthropic", model: "m1", credential: "ANTHROPIC_API_KEY" });
  assert.deepEqual(extractionTarget(tenant({ kind: "openai" })), { provider: "openai", model: "m1", credential: "OPENAI_API_KEY" });
  assert.deepEqual(extractionTarget(tenant({ kind: "google" })), { provider: "gemini", model: "m1", credential: "GOOGLE_KEY" });
  assert.deepEqual(extractionTarget(tenant({ kind: "openai-compatible", baseURL: "https://llm.example.test/v1", credential: "COMPAT_KEY" })), { provider: "openai", model: "m1", credential: "COMPAT_KEY", baseUrl: "https://llm.example.test/v1" });
  assert.deepEqual(extractionTarget(tenant({ baseURL: "https://proxy.example.test" })), { provider: "anthropic", model: "m1", credential: "ANTHROPIC_API_KEY", baseUrl: "https://proxy.example.test" });
});

test("a memory model Hindsight cannot call is refused with the sentence that says what to change, never started on a guess", () => {
  assert.throws(() => extractionTarget(tenant({ kind: "bedrock", region: "eu-west-1" })), /bedrock provider "p".*cannot sign a bedrock request/s);
  assert.throws(() => extractionTarget(tenant({ kind: "vertex", project: "p1", location: "europe-west1" })), /vertex provider "p".*cannot sign a vertex request/s);
  assert.throws(() => extractionTarget(tenant({ kind: "subscription", service: "claude" })), /subscription provider "p".*features\.subscriptionProxy\) is off/s);
  const gone = tenant();
  gone.models.routing.memoryAgent = "nobody/m1";
  assert.throws(() => extractionTarget(gone), /names no model of a provider/);
});

test("hindsight.env: its own key and the provider's, local embeddings, no control plane, a capped reranker, and a start that does not wait on the model", () => {
  const env = linesOf(hindsightEnv(tenant(), { read }));
  assert.equal(env.HINDSIGHT_API_TENANT_EXTENSION, "hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension", "authentication is on: upstream's default is none");
  assert.equal(env.HINDSIGHT_API_TENANT_API_KEY, "hs-key-0123");
  assert.equal(env.HINDSIGHT_API_EMBEDDINGS_PROVIDER, "local");
  assert.equal(env.HINDSIGHT_API_LLM_PROVIDER, "anthropic");
  assert.equal(env.HINDSIGHT_API_LLM_MODEL, "m1");
  assert.equal(env.HINDSIGHT_API_LLM_API_KEY, "sk-ant-x");
  assert.equal(env.HINDSIGHT_API_LLM_BASE_URL, undefined);
  assert.equal(env.HINDSIGHT_API_SKIP_LLM_VERIFICATION, "true");
  assert.equal(env.HINDSIGHT_ENABLE_CP, "false");
  assert.equal(env.HINDSIGHT_API_WORKER_ID, "hindsight");
  assert.equal(env.HINDSIGHT_API_LLM_MAX_CONCURRENT, "2");
  assert.equal(env.HINDSIGHT_API_RERANKER_MAX_CANDIDATES, "100", "the reranker's 300-candidate default made a recall outlast the chat's memory timeout");
  assert.equal(env.HINDSIGHT_API_CONSOLIDATION_DEDUP_THRESHOLD, "0.9", "at 0.97 the observations that repeat each other were never put to the model");
  assert.match(env.HINDSIGHT_API_OBSERVATIONS_MISSION, /^'Keep one observation per subject: .*another language.*a lesson\.'$/, "the mission reaches Hindsight whole, quoted");
  assert.ok(!OBSERVATIONS_MISSION.includes("'"), "a quote would end the quoted value early");
});

test("an anthropic provider with a baseURL is reached there, with the key as the API key", () => {
  const env = linesOf(hindsightEnv(tenant({ baseURL: "https://proxy.example.test" }), { read }));
  assert.equal(env.HINDSIGHT_API_LLM_PROVIDER, "anthropic");
  assert.equal(env.HINDSIGHT_API_LLM_BASE_URL, "https://proxy.example.test");
  assert.equal(env.HINDSIGHT_API_LLM_API_KEY, "sk-ant-x");
  assert.equal(env.HINDSIGHT_API_LLM_DEFAULT_HEADERS, undefined);
});
test("a dollar sign in a key stays one when compose reads the file; a value compose cannot carry is refused", () => {
  const dollar = linesOf(hindsightEnv(tenant(), { read: (ref) => (ref === "ANTHROPIC_API_KEY" ? "ab$cd" : VALUES[ref]) }));
  assert.equal(dollar.HINDSIGHT_API_LLM_API_KEY, "ab$$cd");
  assert.throws(() => hindsightEnv(tenant(), { read: (ref) => (ref === "ANTHROPIC_API_KEY" ? "a\nb" : VALUES[ref]) }), /newline or a quote/);
});

const PLAN = (service, over = {}) => tenant({ kind: "subscription", service }, { features: { memory: true, subscriptionProxy: true }, ...over });

test("a plan memory model on the compose install goes through the relay behind the `hindsight-relay` neighbour on the memory bridge, with Hindsight's own key, never the proxy's key or an account (LOR-816: no packet to the host's own address)", () => {
  const relay = `http://${HINDSIGHT_RELAY_SERVICE.address}:${HINDSIGHT_RELAY_SERVICE.port}`;
  assert.equal(relay, "http://172.30.6.12:8334");
  assert.ok(HINDSIGHT_RELAY_SERVICE.address.startsWith("172.30.6.") && ![HINDSIGHT_NETWORK.gateway, HINDSIGHT_NETWORK.address].includes(HINDSIGHT_RELAY_SERVICE.address), "a neighbour on the bridge, not its gateway (the host) and not Hindsight itself");
  assert.deepEqual(extractionTarget(PLAN("claude")), { provider: "anthropic", model: "m1", credential: "HINDSIGHT_API_KEY", baseUrl: relay, plan: "claude" });
  assert.deepEqual(extractionTarget(PLAN("codex")), { provider: "openai", model: "m1", credential: "HINDSIGHT_API_KEY", baseUrl: `${relay}/v1`, plan: "codex" });
  const env = linesOf(hindsightEnv(PLAN("claude"), { read }));
  assert.equal(env.HINDSIGHT_API_LLM_PROVIDER, "anthropic");
  assert.equal(env.HINDSIGHT_API_LLM_BASE_URL, relay);
  assert.equal(env.HINDSIGHT_API_LLM_API_KEY, "hs-key-0123", "Hindsight presents its own key; the proxy's client key and the accounts stay on the host's side of the relay");
  assert.equal(env.HINDSIGHT_API_LLM_DEFAULT_HEADERS, undefined);
});

test("the relay runs only where the install runs Hindsight and its memory model is on a plan", () => {
  assert.equal(memoryPlan(PLAN("claude")), "claude");
  assert.equal(memoryPlan(PLAN("codex")), "codex");
  assert.equal(memoryPlan(PLAN("claude", { features: { memory: false } })), null, "no Hindsight of the install's own, no relay");
  assert.equal(memoryPlan(tenant()), null);
  assert.equal(memoryPlan(tenant({ kind: "bedrock", region: "eu-west-1" })), null);
});
