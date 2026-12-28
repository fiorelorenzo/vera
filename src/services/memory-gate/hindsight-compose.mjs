// Hindsight as a service of the compose install: where the memory gate reaches it, and the environment file that configures it.
//
// Hindsight is a service of the install itself (`deploy/compose/compose.yml`, service `hindsight`, profile `hindsight`): the full image (its own Postgres), embedding and ranking
// in its own process (a small multilingual ONNX model, `EMBEDDINGS` below, and no cross-encoder), so the only outside calls are the extraction model and, once, the download of that
// embedding model, which then lives in the data volume. Its data is the named volume `hindsight-data`, no published port. It sits on a bridge of its own at a fixed address;
// the gate and the head, which share the host's network namespace, reach it there, and nothing outside the host does.
//
// The extraction model is not a second setting: it is the tenant's memory model (`models.routing.memoryAgent`), a model of one of the tenant's own
// providers, and Hindsight is given that provider's credential the way any service is, read through the vault on the administrator's side at render
// time (`hindsightEnv`) and written to a 0600 file only the container's `env_file` reads. A plan and a Bedrock model are the exceptions: Hindsight holds no account, no key of the proxy's and
// no AWS variable, it calls the relay of `model-relay.mjs`, which spends the accounts given to the memory role or signs the call for Bedrock with the broker's short-lived credentials, at the
// address of the `hindsight-relay` service on its bridge (a forwarder to the relay's Unix socket: no packet leaves the bridge for the host's own address, which a host firewall would drop).
import { splitModelRef, providerOfRef, credentialOf } from "../../providers/model-providers.mjs";
import { isAnthropicBedrockModel } from "../../providers/bedrock-invoke.mjs";
import { HINDSIGHT_RELAY } from "../../shared/sockets.mjs";
import { DATABASE_ENV, DATABASE_POOL_MAX, SYSTEM_CA, databaseRefOf, parseDatabaseUrl } from "./hindsight-database.mjs";

/** The image, by tag and digest. A tag only says what was meant; the digest is what runs (the same string as `services.hindsight.image` in compose.yml, which a test keeps equal). */
export const HINDSIGHT_IMAGE = "ghcr.io/vectorize-io/hindsight:1.2.1@sha256:d2bc230a714e933affd63753e181a0579328fdcbbc021800a76e0bc7b6e76b31";

/** The bridge the service sits on: fixed, so the gate and the head name an address and not a container (host networking has no compose DNS). */
export const HINDSIGHT_NETWORK = { name: "vera-memory", subnet: "172.30.6.0/24", gateway: "172.30.6.1", address: "172.30.6.10" };
export const HINDSIGHT_PORT = 8888;

/**
 * Where Hindsight reaches a plan. The subscription proxy answers on the host's loopback, which Hindsight's bridge does not have, so the memory gate's process (host
 * network) listens on a Unix socket for the model calls of the memory role (`src/services/memory-gate/model-relay.mjs`) and the `hindsight-relay` service, a container on this bridge
 * that is given that socket's directory, answers on `address:port` and forwards to it (`src/install/socket-forward.mjs`). A container that is a neighbour on the bridge is
 * reached by bridge traffic; a packet to the host's own address (the gateway's) is what a host firewall drops, and what this replaced. Hindsight's own container is
 * never touched, so recreating it leaves the path as it was.
 */
export const HINDSIGHT_RELAY_SERVICE = { service: "hindsight-relay", profile: "hindsight-relay", address: "172.30.6.12", port: HINDSIGHT_RELAY.port };

/** Where the compose service listens. */
export const COMPOSE_HINDSIGHT_URL = `http://${HINDSIGHT_NETWORK.address}:${HINDSIGHT_PORT}`;

/** The Hindsight UI's port inside its container, beside the API's. */
export const HINDSIGHT_UI_PORT = 9999;

/**
 * Opt-in (`memory.loopbackPorts` in the tenant file): the install's Hindsight published on the host's loopback for the tools of the same machine that already speak to
 * it directly (a coding agent's own memory server, a browser on the UI). A small service of the install on the memory bridge forwards the two ports; docker publishes them on
 * `127.0.0.1` only, never `0.0.0.0`. The container is the one in `deploy/compose/compose.yml` (`hindsight-loopback`), and this is what the render and the doctor know of it.
 */
export const HINDSIGHT_LOOPBACK = { service: "hindsight-loopback", profile: "hindsight-loopback", address: "172.30.6.11", forwards: { api: HINDSIGHT_PORT, ui: HINDSIGHT_UI_PORT } };

/** `{ api, ui }` host ports when this install publishes its Hindsight on loopback (memory on, the setting present), else `null`. */
export const loopbackPortsOf = (tenant) => (tenant.features?.memory === true && tenant.memory?.loopbackPorts ? tenant.memory.loopbackPorts : null);

/** The file `veractl render` writes under the state directory, the container's `env_file`. */
export const HINDSIGHT_ENV_FILE = "hindsight.env";
/** The map service's `env_file`, written only for an outside database: its URL and nothing else of Hindsight's settings. */
export const MEMORY_MAP_ENV_FILE = "memory-map.env";

/**
 * The embedding model, in Hindsight's own settings: the ONNX backend and the int8 build of `intfloat/multilingual-e5-small` (118 MB, 384 dimensions, 100 languages, MIT), which
 * measured 1.0 GB of memory after a start against 1.5 GB for the image's own `local` provider (English-only `bge-small-en-v1.5` and a cross-encoder), and reads Italian. The id and the
 * file are pinned here and the dimension is declared, so a different model never starts silently over vectors of this one: Hindsight refuses a model whose output is not 384 wide.
 * Hindsight cannot pin a revision of the Hugging Face repository; the files were read from the revision `614241f6`.
 *
 * The vectors in a database belong to one model: changing anything here changes what a vector means, and an update that does so runs the re-embed (`src/install/update/reembed.mjs`)
 * with Hindsight stopped before the new settings reach a running one.
 */
export const EMBEDDINGS = Object.freeze({ provider: "onnx", modelId: "intfloat/multilingual-e5-small", file: "onnx/model_qint8_avx512_vnni.onnx", dimension: 384 });

/** The host Hindsight downloads the embedding model from, once, on its first start (the model has no other source in this install): the installer's preflight asks whether it is reachable. */
export const EMBEDDING_MODEL_HOST = "huggingface.co";

/** Where Hindsight keeps the Hugging Face cache the embedding model is downloaded into: inside the data volume, so a recreated container does not download it again and a backup carries it. */
export const HF_HOME = "/home/hindsight/.pg0/huggingface";

/**
 * The reranker. `rrf` keeps the order the vector, keyword, graph and recency searches fuse into and loads no cross-encoder: the image's `local` one (251 MB, scoring up to 300 candidates
 * on the CPU) was nearly all of a recall's time (12 to 15 s on a quiet box, 79 s on a busy one) and a third of its memory. What the cross-encoder was worth in precision is what
 * `tools/memory-recall-compare.mjs` measures on the owner's own queries.
 */
export const RERANKER_PROVIDER = "rrf";

/** What Hindsight is told about its embeddings, by name: the keys the re-embed needs and a render writes. */
export const embeddingSettings = () => ({
  HINDSIGHT_API_EMBEDDINGS_PROVIDER: EMBEDDINGS.provider,
  HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID: EMBEDDINGS.modelId,
  HINDSIGHT_API_EMBEDDINGS_ONNX_FILE: EMBEDDINGS.file,
  HINDSIGHT_API_EMBEDDINGS_ONNX_DIMENSIONS: String(EMBEDDINGS.dimension),
  HF_HOME,
});

/** The names `embeddingSettings` holds, and the one the identity below reads besides them (`local`'s model). */
export const EMBEDDING_KEYS = Object.freeze([...Object.keys(embeddingSettings()), "HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL"]);

/**
 * Which embedding model the text of a rendered `hindsight.env` makes Hindsight write vectors with, as one comparable string, or null for a text that is not one (no file: no Hindsight
 * was rendered). A file that names no provider is Hindsight's own default, `local` with the image's own model, which is what every installation ran before `EMBEDDINGS`.
 * @param {string | null | undefined} text
 */
export function embeddingOf(text) {
  if (typeof text !== "string") return null;
  const env = Object.fromEntries(
    text.split("\n").filter((l) => l && !l.startsWith("#") && l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^'(.*)'$/s, "$1")]),
  );
  const provider = env.HINDSIGHT_API_EMBEDDINGS_PROVIDER || "local";
  if (provider === "onnx") return `onnx:${env.HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID || "intfloat/multilingual-e5-small"}:${env.HINDSIGHT_API_EMBEDDINGS_ONNX_FILE || "onnx/model.onnx"}`;
  if (provider === "local") return `local:${env.HINDSIGHT_API_EMBEDDINGS_LOCAL_MODEL || "default"}`;
  return provider;
}

/**
 * How similar a new observation must be to an existing one of the same scope before Hindsight asks its model whether they state the same thing (its default is 0.97). The model
 * still decides; this only decides when it is asked. It was 0.9 for the image's former `bge-small` embedder (2026-11-18): the observations that do repeat each other measured 0.85
 * to 0.96 with it, and at 0.97 almost none was ever put to the model. The e5 family scores every pair higher, and a sample of 5,000 of the owner's observations measured it
 * (2026-12-17, nearest neighbour of each observation within its own tags): the share of observations whose nearest neighbour reaches the threshold was 1.0% at 0.9 with `bge-small`
 * and 31% at 0.9 with e5, thirty times the model calls for nothing; e5 reaches the 1.0% at 0.947 (0.9% at 0.95). So 0.95 asks the model as often as 0.9 did, about one new
 * observation in a hundred (docs/develop/servers/hindsight.md).
 */
export const CONSOLIDATION_DEDUP_THRESHOLD = 0.95;

/**
 * What the consolidation is for, for every bank that sets no mission of its own: one observation per subject, across languages, with no narration of past sessions.
 * Without it Hindsight tracks "anything notable" and created one observation per fact: 84% of the owner's observations rested on a single fact. No apostrophe: the env file
 * quotes the value with single quotes.
 */
export const OBSERVATIONS_MISSION = [
  "Keep one observation per subject: a project, a system, a decision, a person, a preference or a standing instruction.",
  "When new facts are about a subject an existing observation already covers, update that observation instead of creating a sibling, also when the facts are written in another language;",
  "write a merged observation in the language most of its facts use.",
  "Keep every detail that matters: names, numbers, dates, versions, reasons and conditions.",
  "Do not create an observation from facts that only narrate what an assistant or an agent did in a past session (steps, progress, tool calls, status) unless they record a decision, a constraint or a lesson.",
].join(" ");

/**
 * Hindsight's request extension, the file of this directory the install mounts into its container (compose.yml, `HINDSIGHT_API_LLM_REQUEST_EXTENSION`): it sends each model
 * call of a person's archive through the relay, on what that person may use (docs/develop/servers/hindsight.md, "Who pays for memory work").
 */
export const MEMORY_PAYER_SOURCE = new URL("./vera_memory_payer.py", import.meta.url);
/** Where the render puts it under the state directory, mounted read-only at `/opt/vera-payer`. */
export const MEMORY_PAYER_DIR = "hindsight-payer";
export const MEMORY_PAYER_FILE = "vera_memory_payer.py";

/** Whether this tenant's Hindsight is the install's own service: memory on. */
export const runsHindsight = (tenant) => tenant.features?.memory === true;

/** The plan (`claude` or `codex`) the memory model is spent on when it sits on a `subscription` provider of an install that runs Hindsight itself, else `null`. */
export function memoryPlan(tenant) {
  if (!runsHindsight(tenant)) return null;
  const provider = providerOfRef(tenant, tenant.models.routing.memoryAgent);
  return provider?.kind === "subscription" ? provider.service : null;
}

/** The `bedrock` provider and the model id the memory model is on, when it sits on one of an install that runs Hindsight itself, else `null`: the relay's second case. */
export function memoryBedrock(tenant) {
  if (!runsHindsight(tenant)) return null;
  const ref = tenant.models.routing.memoryAgent;
  const provider = providerOfRef(tenant, ref);
  return provider?.kind === "bedrock" ? { provider, modelId: splitModelRef(ref).modelId } : null;
}

/**
 * The address the memory gate forwards to, and the head's memory page reads: `MEMORY_GATE_HINDSIGHT_URL` when the install sets it, else the
 * compose service's address.
 */
export function hindsightUrlFor(env = process.env) {
  return env.MEMORY_GATE_HINDSIGHT_URL ?? COMPOSE_HINDSIGHT_URL;
}

/**
 * How Hindsight reaches the tenant's memory model: the provider it speaks (Hindsight's own name for it), the model id, and where the key goes.
 * The kinds a container with a bridge of its own can call with a key: an API key's provider (`anthropic` at its `baseURL` when it has one), an OpenAI-compatible endpoint. A plan (`subscription`) is the install's own proxy, reached through the relay behind the `hindsight-relay` service on this bridge with Hindsight's own key as the
 * bearer (`model-relay.mjs`: the relay holds the proxy's key and spends the accounts given to the memory role). A Bedrock model is reached through the same relay: Hindsight speaks Anthropic Messages to it with its own key as
 * for a Claude plan, and the relay signs the call for Bedrock (`bedrock-invoke.mjs`), so the container's env carries no AWS variable; only an Anthropic model, which is what InvokeModel takes a Messages body for.
 * `vertex` signs its requests with cloud credentials Hindsight's env does not carry: it is refused with the sentence that says what to change.
 *
 * @param {import("../../tenant/tenant.mjs").Tenant} tenant
 * @returns {{ provider: "anthropic"|"openai"|"gemini", model: string, credential: string, baseUrl?: string, plan?: "claude"|"codex", bedrock?: true }}
 */
export function extractionTarget(tenant) {
  const ref = tenant.models.routing.memoryAgent;
  const parts = splitModelRef(ref);
  const provider = providerOfRef(tenant, ref);
  if (ref === undefined) throw new Error("memory: no listed model can extract memories (Hindsight cannot call vertex, and speaks to Anthropic models only on bedrock). Add a model Hindsight can use to models.providers, or turn features.memory off");
  if (!parts || !provider) throw new Error(`memory: models.routing.memoryAgent "${ref}" names no model of a provider this tenant declares, and Hindsight needs one to extract memories with`);
  const fail = (why) => new Error(`memory: Hindsight extracts memories with the memory model (models.routing.memoryAgent: "${ref}"), which is on the ${provider.kind} provider "${provider.id}": ${why}. Choose a memory model on an anthropic, openai, google, openai-compatible, bedrock, or plan (subscription) provider`);
  switch (provider.kind) {
    case "anthropic": return { provider: "anthropic", model: parts.modelId, credential: credentialOf(provider), ...(provider.baseURL ? { baseUrl: provider.baseURL } : {}) };
    case "openai": return { provider: "openai", model: parts.modelId, credential: credentialOf(provider) };
    case "google": return { provider: "gemini", model: parts.modelId, credential: credentialOf(provider) };
    case "openai-compatible": return { provider: "openai", model: parts.modelId, credential: credentialOf(provider), baseUrl: provider.baseURL };
    case "subscription": {
      if (!tenant.features?.subscriptionProxy) throw fail("the subscription proxy (features.subscriptionProxy) is off, and a plan is served only by it");
      const relay = `http://${HINDSIGHT_RELAY_SERVICE.address}:${HINDSIGHT_RELAY_SERVICE.port}`;
      // Hindsight's own key is the bearer the relay checks; the account that pays is the one given to the memory role (Settings), never named here.
      if (provider.service === "claude") return { provider: "anthropic", model: parts.modelId, credential: "HINDSIGHT_API_KEY", baseUrl: relay, plan: "claude" };
      return { provider: "openai", model: parts.modelId, credential: "HINDSIGHT_API_KEY", baseUrl: `${relay}/v1`, plan: "codex" };
    }
    case "bedrock": {
      if (!isAnthropicBedrockModel(parts.modelId)) throw fail("Hindsight speaks Anthropic Messages, which Bedrock takes only for its Anthropic models (an id such as eu.anthropic.claude-haiku-4-5-20251001-v1:0)");
      // Hindsight's own key is the bearer the relay checks; the model it is asked for is the memory role's, and the credentials the call is signed with are the broker's, never named here.
      return { provider: "anthropic", model: parts.modelId, credential: "HINDSIGHT_API_KEY", baseUrl: `http://${HINDSIGHT_RELAY_SERVICE.address}:${HINDSIGHT_RELAY_SERVICE.port}`, bedrock: true };
    }
    default: throw fail(`Hindsight cannot sign a ${provider.kind} request`);
  }
}

/**
 * One `KEY=value` line of an `env_file`. Compose interpolates an unquoted value (`$` is doubled to stay a dollar); a single-quoted one is taken as it is,
 * which is what a value with a space, a double quote or a `#` needs. A value with a newline or a single quote has no form the file can carry.
 */
function envLine(key, value) {
  const text = String(value);
  if (/[\r\n]/.test(text) || (text.includes("'") && /[\s"'#$]/.test(text))) throw new Error(`memory: the value of ${key} has a newline or a quote the env file cannot carry`);
  if (/[\s"'#]/.test(text)) return `${key}='${text}'`;
  return `${key}=${text.replaceAll("$", "$$$$")}`;
}

/** The text of `memory-map.env`, or null when the database is the bundled one, which the map service signs in to without being told anything. */
export function memoryMapEnv(tenant, { read }) {
  const database = databaseRefOf(tenant);
  return database ? `${envLine(DATABASE_ENV, read(database))}\n` : null;
}

/**
 * The text of `hindsight.env`.
 *
 * @param {import("../../tenant/tenant.mjs").Tenant} tenant
 * @param {{ read: (ref: string) => string, offlineModel?: boolean }} options - `read`: the value of a tenant credential by name (the vault is opened by the caller);
 *   `offlineModel`: the embedding model is in the volume from local files (`embedding-model.mjs`), and Hindsight must not ask huggingface.co for it.
 */
export function hindsightEnv(tenant, { read, offlineModel = false }) {
  const target = extractionTarget(tenant);
  const key = read(target.credential);
  const lines = [
    "# Written by `veractl render` (src/services/memory-gate/hindsight-compose.mjs); never edit, the next render replaces it. 0600: it holds two keys.",
    // Without this Hindsight runs with no authentication at all (upstream's default). The gate holds the same value (`HINDSIGHT_API_KEY`).
    envLine("HINDSIGHT_API_TENANT_EXTENSION", "hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension"),
    envLine("HINDSIGHT_API_TENANT_API_KEY", read("HINDSIGHT_API_KEY")),
    // Embeddings and the reranker run inside the image: no key, no per-token cost, and the model the tenant chose is the only outside call.
    ...Object.entries(embeddingSettings()).map(([key, value]) => envLine(key, value)),
    ...(offlineModel ? [envLine("HF_HUB_OFFLINE", 1)] : []),
    envLine("HINDSIGHT_API_RERANKER_PROVIDER", RERANKER_PROVIDER),
    envLine("HINDSIGHT_API_LLM_PROVIDER", target.provider),
    envLine("HINDSIGHT_API_LLM_MODEL", target.model),
  ];
  if (target.baseUrl) lines.push(envLine("HINDSIGHT_API_LLM_BASE_URL", target.baseUrl));
  lines.push(
    envLine("HINDSIGHT_API_LLM_API_KEY", key),
    // Two calls at a time: each is a process of the container, under a 3 GB ceiling, on a machine that also runs the head and the agents.
    envLine("HINDSIGHT_API_LLM_MAX_CONCURRENT", 2),
    envLine("HINDSIGHT_API_RETAIN_LLM_MAX_CONCURRENT", 2),
    // A key still to be given in Settings (or a provider that is briefly down) must not keep the memory service from starting: it answers, and a retain says why it failed.
    envLine("HINDSIGHT_API_SKIP_LLM_VERIFICATION", "true"),
    // Merge related observations instead of keeping one per fact: what the consolidation is for, and when the model is asked whether two observations are one.
    envLine("HINDSIGHT_API_OBSERVATIONS_MISSION", OBSERVATIONS_MISSION),
    envLine("HINDSIGHT_API_CONSOLIDATION_DEDUP_THRESHOLD", CONSOLIDATION_DEDUP_THRESHOLD),
    // The worker id defaults to the hostname, which changes on every recreate; a task left `processing` under the old one is never recovered (the devbox's note).
    envLine("HINDSIGHT_API_WORKER_ID", "hindsight"),
    // Python orders what it holds in a set by a hash it seeds anew at every start, and equal scores are what such an order decides: unpinned, a restart changed which memories a recall
    // returned and in what order, with the same data (measured, LOR-1929). Any fixed seed does; no key of a request is attacker-chosen at a scale that would matter.
    envLine("PYTHONHASHSEED", 0),
    // The control plane (a web UI on 9999) is the devbox owner's; here the head's memory page is the person's view and nothing else listens, unless the tenant publishes Hindsight on the
    // machine's loopback (`memory.loopbackPorts`): then the UI is what those tools and their owner open, and it runs.
    envLine("HINDSIGHT_ENABLE_CP", loopbackPortsOf(tenant) ? "true" : "false"),
  );
  // A database of the operator's instead of the image's own (`memory.database.url`); with none, not one line of this file differs.
  const database = databaseRefOf(tenant);
  if (database) {
    const url = read(database);
    const { sslmode } = parseDatabaseUrl(url, database);
    lines.push(envLine(DATABASE_ENV, url), envLine("HINDSIGHT_API_DB_POOL_MAX_SIZE", DATABASE_POOL_MAX));
    // Neither of Hindsight's drivers reads an authority unless told where.
    if (sslmode === "verify-full") lines.push(envLine("PGSSLROOTCERT", SYSTEM_CA));
  }
  return `${lines.join("\n")}\n`;
}
