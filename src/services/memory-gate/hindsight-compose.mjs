// Hindsight as a service of the compose install (LOR-763): where the memory gate reaches it, and the environment file that configures it.
//
// Hindsight is a service of the install itself (`deploy/compose/compose.yml`, service `hindsight`, profile `hindsight`): the full image (its own Postgres and local
// embedders, so the only outside call is the extraction model), its data in the named volume `hindsight-data`, no published port. It sits on a bridge of its own at a fixed address;
// the gate and the head, which share the host's network namespace, reach it there, and nothing outside the host does.
//
// The extraction model is not a second setting: it is the tenant's memory model (`models.routing.memoryAgent`), a model of one of the tenant's own
// providers, and Hindsight is given that provider's credential the way any service is, read through the vault on the administrator's side at render
// time (`hindsightEnv`) and written to a 0600 file only the container's `env_file` reads. A plan is the exception: Hindsight holds no account and no key of the proxy's,
// it calls the relay of `model-relay.mjs`, which spends the accounts given to the memory role, at the address of the `hindsight-relay` service on its bridge (a forwarder to
// the relay's Unix socket: no packet leaves the bridge for the host's own address, which a host firewall would drop, LOR-816).
import { splitModelRef, providerOfRef, credentialOf } from "../../providers/model-providers.mjs";
import { HINDSIGHT_RELAY } from "../../shared/agent-sockets.mjs";

/** The image, by tag and digest. A tag only says what was meant; the digest is what runs (the same string as `services.hindsight.image` in compose.yml, which a test keeps equal). */
export const HINDSIGHT_IMAGE = "ghcr.io/vectorize-io/hindsight:1.2.1@sha256:d2bc230a714e933affd63753e181a0579328fdcbbc021800a76e0bc7b6e76b31";

/** The bridge the service sits on: fixed, so the gate and the head name an address and not a container (host networking has no compose DNS). */
export const HINDSIGHT_NETWORK = { name: "assistant-memory", subnet: "172.30.6.0/24", gateway: "172.30.6.1", address: "172.30.6.10" };
export const HINDSIGHT_PORT = 8888;

/**
 * Where Hindsight reaches a plan (LOR-792). The subscription proxy answers on the host's loopback, which Hindsight's bridge does not have, so the memory gate's process (host
 * network) listens on a Unix socket for the model calls of the memory role (`src/services/memory-gate/model-relay.mjs`) and the `hindsight-relay` service, a container on this bridge
 * that is given that socket's directory, answers on `address:port` and forwards to it (`src/install/socket-forward.mjs`). A container that is a neighbour on the bridge is
 * reached by bridge traffic; a packet to the host's own address (the gateway's) is what a host firewall drops, and what this replaced (LOR-816). Hindsight's own container is
 * never touched, so recreating it leaves the path as it was.
 */
export const HINDSIGHT_RELAY_SERVICE = { service: "hindsight-relay", profile: "hindsight-relay", address: "172.30.6.12", port: HINDSIGHT_RELAY.port };

/** Where the compose service listens. */
export const COMPOSE_HINDSIGHT_URL = `http://${HINDSIGHT_NETWORK.address}:${HINDSIGHT_PORT}`;

/** The Hindsight UI's port inside its container, beside the API's. */
export const HINDSIGHT_UI_PORT = 9999;

/**
 * LOR-768, opt-in (`memory.loopbackPorts` in the tenant file): the install's Hindsight published on the host's loopback for the tools of the same machine that already speak to
 * it directly (a coding agent's own memory server, a browser on the UI). A small service of the install on the memory bridge forwards the two ports; docker publishes them on
 * `127.0.0.1` only, never `0.0.0.0`. The container is the one in `deploy/compose/compose.yml` (`hindsight-loopback`), and this is what the render and the doctor know of it.
 */
export const HINDSIGHT_LOOPBACK = { service: "hindsight-loopback", profile: "hindsight-loopback", address: "172.30.6.11", forwards: { api: HINDSIGHT_PORT, ui: HINDSIGHT_UI_PORT } };

/** `{ api, ui }` host ports when this install publishes its Hindsight on loopback (memory on, the setting present), else `null`. */
export const loopbackPortsOf = (tenant) => (tenant.features?.memory === true && tenant.memory?.loopbackPorts ? tenant.memory.loopbackPorts : null);

/** The file `assistant render` writes under the state directory, the container's `env_file`. */
export const HINDSIGHT_ENV_FILE = "hindsight.env";

/** How many recall candidates Hindsight's local cross-encoder reranks (its default is 300, whatever the budget): the one setting that decides how long a recall takes on a CPU. */
export const RERANKER_MAX_CANDIDATES = 100;

/**
 * How similar a new observation must be to an existing one of the same scope before Hindsight asks its model whether they state the same thing (its default is 0.97). The
 * model still decides; this only decides when it is asked. In the owner's archive the observations that do repeat each other measured 0.85 to 0.96 with Hindsight's local
 * embedder, so at 0.97 almost none was ever put to the model (LOR-887, 2026-11-18).
 */
export const CONSOLIDATION_DEDUP_THRESHOLD = 0.9;

/**
 * What the consolidation is for, for every bank that sets no mission of its own: one observation per subject, across languages, with no narration of past sessions (LOR-887).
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

/** Whether this tenant's Hindsight is the install's own service: memory on. */
export const runsHindsight = (tenant) => tenant.features?.memory === true;

/** The plan (`claude` or `codex`) the memory model is spent on when it sits on a `subscription` provider of an install that runs Hindsight itself, else `null`: the one case the relay runs. */
export function memoryPlan(tenant) {
  if (!runsHindsight(tenant)) return null;
  const provider = providerOfRef(tenant, tenant.models.routing.memoryAgent);
  return provider?.kind === "subscription" ? provider.service : null;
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
 * bearer (`model-relay.mjs`: the relay holds the proxy's key and spends the accounts given to the memory role). `bedrock` and `vertex` sign their requests with cloud
 * credentials Hindsight's env does not carry: each is refused with the sentence that says what to change.
 *
 * @param {import("../../tenant/tenant.mjs").Tenant} tenant
 * @returns {{ provider: "anthropic"|"openai"|"gemini", model: string, credential: string, baseUrl?: string, plan?: "claude"|"codex" }}
 */
export function extractionTarget(tenant) {
  const ref = tenant.models.routing.memoryAgent;
  const parts = splitModelRef(ref);
  const provider = providerOfRef(tenant, ref);
  if (!parts || !provider) throw new Error(`memory: models.routing.memoryAgent "${ref}" names no model of a provider this tenant declares, and Hindsight needs one to extract memories with`);
  const fail = (why) => new Error(`memory: Hindsight extracts memories with the memory model (models.routing.memoryAgent: "${ref}"), which is on the ${provider.kind} provider "${provider.id}": ${why}. Choose a memory model on an anthropic, openai, google, openai-compatible, or plan (subscription) provider`);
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

/**
 * The text of `hindsight.env`.
 *
 * @param {import("../../tenant/tenant.mjs").Tenant} tenant
 * @param {{ read: (ref: string) => string }} secrets - the value of a tenant credential by name (the vault is opened by the caller).
 */
export function hindsightEnv(tenant, { read }) {
  const target = extractionTarget(tenant);
  const key = read(target.credential);
  const lines = [
    "# Written by `assistant render` (src/services/memory-gate/hindsight-compose.mjs); never edit, the next render replaces it. 0600: it holds two keys.",
    // Without this Hindsight runs with no authentication at all (upstream's default). The gate holds the same value (`HINDSIGHT_API_KEY`).
    envLine("HINDSIGHT_API_TENANT_EXTENSION", "hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension"),
    envLine("HINDSIGHT_API_TENANT_API_KEY", read("HINDSIGHT_API_KEY")),
    // Embeddings and the reranker run inside the image: no key, no per-token cost, and the model the tenant chose is the only outside call.
    envLine("HINDSIGHT_API_EMBEDDINGS_PROVIDER", "local"),
    envLine("HINDSIGHT_API_LLM_PROVIDER", target.provider),
    envLine("HINDSIGHT_API_LLM_MODEL", target.model),
  ];
  if (target.baseUrl) lines.push(envLine("HINDSIGHT_API_LLM_BASE_URL", target.baseUrl));
  lines.push(
    envLine("HINDSIGHT_API_LLM_API_KEY", key),
    // Two calls at a time: each is a process of the container, under a 3 GB ceiling, on a machine that also runs the head and the agents.
    envLine("HINDSIGHT_API_LLM_MAX_CONCURRENT", 2),
    envLine("HINDSIGHT_API_RETAIN_LLM_MAX_CONCURRENT", 2),
    // The local cross-encoder reranks 300 candidates by default whatever the recall's budget, and that is nearly all of a recall's time on this CPU: 12 to 15 s on a quiet
    // box and 79 s on a busy one, past the 60 s the chat gives a memory call (measured 2026-11-17, LOR-872). 100 costs a third of that.
    envLine("HINDSIGHT_API_RERANKER_MAX_CANDIDATES", RERANKER_MAX_CANDIDATES),
    // A key still to be given in Settings (or a provider that is briefly down) must not keep the memory service from starting: it answers, and a retain says why it failed.
    envLine("HINDSIGHT_API_SKIP_LLM_VERIFICATION", "true"),
    // Merge related observations instead of keeping one per fact (LOR-887): what the consolidation is for, and when the model is asked whether two observations are one.
    envLine("HINDSIGHT_API_OBSERVATIONS_MISSION", OBSERVATIONS_MISSION),
    envLine("HINDSIGHT_API_CONSOLIDATION_DEDUP_THRESHOLD", CONSOLIDATION_DEDUP_THRESHOLD),
    // The worker id defaults to the hostname, which changes on every recreate; a task left `processing` under the old one is never recovered (the devbox's note).
    envLine("HINDSIGHT_API_WORKER_ID", "hindsight"),
    // The control plane (a web UI on 9999) is the devbox owner's; here the head's memory page is the person's view and nothing else listens, unless the tenant publishes Hindsight on the
    // machine's loopback (`memory.loopbackPorts`, LOR-768): then the UI is what those tools and their owner open, and it runs.
    envLine("HINDSIGHT_ENABLE_CP", loopbackPortsOf(tenant) ? "true" : "false"),
  );
  return `${lines.join("\n")}\n`;
}
