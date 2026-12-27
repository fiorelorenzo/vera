import { test } from "node:test";
import assert from "node:assert/strict";
import { COMPOSE_HINDSIGHT_URL, EMBEDDINGS, EMBEDDING_KEYS, HF_HOME, HINDSIGHT_IMAGE, HINDSIGHT_NETWORK, HINDSIGHT_RELAY_SERVICE, OBSERVATIONS_MISSION, embeddingOf, extractionTarget, hindsightEnv, hindsightUrlFor, memoryBedrock, memoryPlan, runsHindsight } from "./hindsight-compose.mjs";

const provider = (over) => ({ id: "p", kind: "anthropic", label: "P", models: [{ id: "m1", label: "m1" }], ...over });
const tenant = (providerOver = {}, over = {}) => ({
  id: "t",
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
  assert.throws(() => extractionTarget(tenant({ kind: "bedrock", region: "eu-west-1" })), /bedrock provider "p".*Anthropic Messages, which Bedrock takes only for its Anthropic models/s);
  assert.throws(() => extractionTarget(BEDROCK("amazon.nova-lite-v1:0")), /Anthropic Messages, which Bedrock takes only for its Anthropic models/);
  assert.throws(() => extractionTarget(tenant({ kind: "vertex", project: "p1", location: "europe-west1" })), /vertex provider "p".*cannot sign a vertex request/s);
  assert.throws(() => extractionTarget(tenant({ kind: "subscription", service: "claude" })), /subscription provider "p".*features\.subscriptionProxy\) is off/s);
  const gone = tenant();
  gone.models.routing.memoryAgent = "nobody/m1";
  assert.throws(() => extractionTarget(gone), /names no model of a provider/);
});

test("hindsight.env: its own key and the provider's, no control plane, and a start that does not wait on the model", () => {
  const env = linesOf(hindsightEnv(tenant(), { read }));
  assert.equal(env.HINDSIGHT_API_TENANT_EXTENSION, "hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension", "authentication is on: upstream's default is none");
  assert.equal(env.HINDSIGHT_API_TENANT_API_KEY, "hs-key-0123");
  assert.equal(env.HINDSIGHT_API_LLM_PROVIDER, "anthropic");
  assert.equal(env.HINDSIGHT_API_LLM_MODEL, "m1");
  assert.equal(env.HINDSIGHT_API_LLM_API_KEY, "sk-ant-x");
  assert.equal(env.HINDSIGHT_API_LLM_BASE_URL, undefined);
  assert.equal(env.HINDSIGHT_API_SKIP_LLM_VERIFICATION, "true");
  assert.equal(env.HINDSIGHT_ENABLE_CP, "false");
  assert.equal(env.HINDSIGHT_API_WORKER_ID, "hindsight");
  assert.equal(env.PYTHONHASHSEED, "0", "unpinned, every restart changes the order of equal scores and a recall answers differently over the same memories");
  assert.equal(env.HINDSIGHT_API_LLM_MAX_CONCURRENT, "2");
  assert.equal(env.HINDSIGHT_API_CONSOLIDATION_DEDUP_THRESHOLD, "0.95", "e5 scores every pair higher than bge-small: 0.9 would put 31% of observations to the model where it was 1%, 0.95 puts 0.9%");
  assert.match(env.HINDSIGHT_API_OBSERVATIONS_MISSION, /^'Keep one observation per subject: .*another language.*a lesson\.'$/, "the mission reaches Hindsight whole, quoted");
  assert.ok(!OBSERVATIONS_MISSION.includes("'"), "a quote would end the quoted value early");
});

test("hindsight.env: the embeddings are a small multilingual ONNX model pinned by id, file and width, kept in the data volume, and nothing ranks with a cross-encoder", () => {
  const env = linesOf(hindsightEnv(tenant(), { read }));
  assert.equal(env.HINDSIGHT_API_EMBEDDINGS_PROVIDER, "onnx", "the image's `local` provider loads torch and an English-only model");
  assert.equal(env.HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID, "intfloat/multilingual-e5-small");
  assert.equal(env.HINDSIGHT_API_EMBEDDINGS_ONNX_FILE, "onnx/model_qint8_avx512_vnni.onnx", "the int8 build, 118 MB, not the 470 MB float one Hindsight defaults to");
  assert.equal(env.HINDSIGHT_API_EMBEDDINGS_ONNX_DIMENSIONS, "384", "declared, so a model of another width is refused at start instead of written over these vectors");
  assert.equal(env.HF_HOME, HF_HOME);
  assert.ok(HF_HOME.startsWith("/home/hindsight/.pg0/"), "inside the one volume the service mounts, so a recreated container finds the model and a backup carries it");
  assert.equal(env.HINDSIGHT_API_RERANKER_PROVIDER, "rrf");
  const offline = linesOf(hindsightEnv(tenant(), { read, offlineModel: true }));
  assert.equal(offline.HF_HUB_OFFLINE, "1", "without it Hindsight does not start with no network, the model in the volume or not");
  assert.equal(embeddingOf(hindsightEnv(tenant(), { read, offlineModel: true })), embeddingOf(hindsightEnv(tenant(), { read })), "the same model: nothing is re-embedded");
  assert.equal(env.HINDSIGHT_API_RERANKER_MAX_CANDIDATES, undefined, "a cap on what a cross-encoder scores means nothing without one");
  assert.deepEqual(Object.keys(env).filter((k) => /EMBEDDINGS|RERANKER|^HF_/.test(k)).sort(), ["HF_HOME", "HINDSIGHT_API_EMBEDDINGS_ONNX_DIMENSIONS", "HINDSIGHT_API_EMBEDDINGS_ONNX_FILE", "HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID", "HINDSIGHT_API_EMBEDDINGS_PROVIDER", "HINDSIGHT_API_RERANKER_PROVIDER"]);
  assert.equal(EMBEDDINGS.dimension, 384);
  for (const key of ["HINDSIGHT_API_EMBEDDINGS_PROVIDER", "HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID", "HINDSIGHT_API_EMBEDDINGS_ONNX_FILE", "HF_HOME"]) assert.ok(EMBEDDING_KEYS.includes(key), `${key} is one the re-embed hands its container`);
});

test("hindsight.env: an outside database adds its URL and a pool cap after everything else, and without the setting not one line differs", () => {
  const without = hindsightEnv(tenant(), { read });
  const url = "postgresql://app@db.example.test/memory";
  const withOne = hindsightEnv(tenant({}, { memory: { database: { url: "MEMORY_DB" } } }), { read: (ref) => (ref === "MEMORY_DB" ? url : read(ref)) });
  assert.equal(withOne, `${without}HINDSIGHT_API_DATABASE_URL=${url}\nHINDSIGHT_API_DB_POOL_MAX_SIZE=20\n`);
  assert.ok(!/DATABASE|DB_POOL/.test(without), "the bundled database: Hindsight is told nothing about one");
  assert.equal(hindsightEnv(tenant({}, { memory: { loopbackPorts: undefined } }), { read }), without, "a memory block that names no database reads as none");
});

test("which embedding model a hindsight.env makes Hindsight write vectors with: the old render's default, the new one, and a file that is none", () => {
  const rendered = hindsightEnv(tenant(), { read });
  const legacy = "HINDSIGHT_API_EMBEDDINGS_PROVIDER=local\nHINDSIGHT_API_RERANKER_MAX_CANDIDATES=100\n";
  assert.equal(embeddingOf(rendered), "onnx:intfloat/multilingual-e5-small:onnx/model_qint8_avx512_vnni.onnx");
  assert.equal(embeddingOf(legacy), "local:default");
  assert.equal(embeddingOf("HINDSIGHT_API_LLM_MODEL=m1\n"), "local:default", "a file that names no provider is Hindsight's own default, which is what every installation ran before");
  assert.equal(embeddingOf("HINDSIGHT_API_EMBEDDINGS_PROVIDER='onnx'\nHINDSIGHT_API_EMBEDDINGS_ONNX_FILE=onnx/model.onnx\n"), "onnx:intfloat/multilingual-e5-small:onnx/model.onnx", "the int8 file and the float file make different vectors");
  assert.notEqual(embeddingOf(rendered), embeddingOf("HINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx\nHINDSIGHT_API_EMBEDDINGS_ONNX_FILE=onnx/model.onnx\n"));
  assert.equal(embeddingOf(null), null, "no file: no Hindsight was rendered here");
  assert.equal(embeddingOf(hindsightEnv(tenant({ kind: "openai" }), { read })), embeddingOf(rendered), "the memory model is not what embeds");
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

test("a plan memory model on the compose install goes through the relay behind the `hindsight-relay` neighbour on the memory bridge, with Hindsight's own key, never the proxy's key or an account (no packet to the host's own address)", () => {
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

const BEDROCK_MODEL = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
const BEDROCK = (id = BEDROCK_MODEL, over = {}) => {
  const t = tenant({ kind: "bedrock", region: "eu-west-1", models: [{ id, label: id }] }, over);
  t.models.routing.memoryAgent = `p/${id}`;
  return t;
};

test("a Bedrock memory model is Hindsight's Anthropic provider at the relay, with Hindsight's own key: the container's env carries no AWS variable and no key but its own", () => {
  const relay = `http://${HINDSIGHT_RELAY_SERVICE.address}:${HINDSIGHT_RELAY_SERVICE.port}`;
  assert.deepEqual(extractionTarget(BEDROCK()), { provider: "anthropic", model: BEDROCK_MODEL, credential: "HINDSIGHT_API_KEY", baseUrl: relay, bedrock: true });
  assert.equal(extractionTarget(BEDROCK("anthropic.claude-3-5-haiku-20241022-v1:0")).bedrock, true, "a bare Anthropic id is one too");
  // Every credential the tenant could hand over is asked for by name: Hindsight's own is the only one read, so no AWS key (a `BEDROCK_AWS` secret included) can reach the file.
  const asked = [];
  const t = BEDROCK(BEDROCK_MODEL, { credentials: { HINDSIGHT_API_KEY: "hindsight.token", BEDROCK_AWS: "aws.secret" } });
  t.models.providers[0].credential = "BEDROCK_AWS";
  const text = hindsightEnv(t, { read: (ref) => { asked.push(ref); return ref === "HINDSIGHT_API_KEY" ? "hs-key-0123" : assert.fail(`${ref} was read`); } });
  assert.deepEqual([...new Set(asked)], ["HINDSIGHT_API_KEY"]);
  const env = linesOf(text);
  assert.equal(env.HINDSIGHT_API_LLM_PROVIDER, "anthropic");
  assert.equal(env.HINDSIGHT_API_LLM_MODEL, BEDROCK_MODEL);
  assert.equal(env.HINDSIGHT_API_LLM_BASE_URL, relay);
  assert.equal(env.HINDSIGHT_API_LLM_API_KEY, "hs-key-0123");
  assert.equal(env.HINDSIGHT_API_TENANT_API_KEY, "hs-key-0123");
  const withoutComments = text.split("\n").filter((line) => line && !line.startsWith("#"));
  assert.deepEqual(withoutComments.filter((line) => /AWS|BEDROCK|SESSION_TOKEN|ACCESS_KEY|SECRET/i.test(line.slice(0, line.indexOf("=")))), [], "no variable of AWS's, a long key's or a session's name");
  assert.ok(!text.includes("aws.secret") && !/ASIA|AKIA/.test(text));
  assert.ok(!Object.hasOwn(env, "AWS_REGION") && !Object.hasOwn(env, "AWS_REGION_NAME") && !Object.hasOwn(env, "AWS_BEARER_TOKEN_BEDROCK"));
});

test("the installation's model is on Bedrock only where the install runs Hindsight", () => {
  const bedrock = BEDROCK();
  assert.deepEqual(memoryBedrock(bedrock), { provider: bedrock.models.providers[0], modelId: BEDROCK_MODEL });
  assert.equal(memoryBedrock(BEDROCK(BEDROCK_MODEL, { features: { memory: false } })), null);
  assert.equal(memoryBedrock(tenant()), null);
  assert.equal(memoryBedrock(PLAN("claude")), null);
});
