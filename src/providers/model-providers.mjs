// The provider registry: `models.providers[]` in `tenant.yaml` names every provider LibreChat speaks to,
// with the models each one serves. A model is always addressed as `<provider id>/<model id>` (a reference), whether
// it is a voice's model, a routing entry or the title model. This module is the one place that knows what each
// provider kind needs (the LibreChat provider name an agent carries, the credential's default name, whether a
// `baseURL` or a `region` is required), so the schema, the renderers and `sync-agents` never restate it.
// Pure: no I/O.

export const PROVIDER_KINDS = ["anthropic", "openai", "google", "bedrock", "vertex", "openai-compatible", "subscription"];

/** The provider kinds a person may bring their own API key for (`services/settings/own-keys.mjs`): those a key is pasted for and that one call can try. */
export const OWN_KEY_KINDS = Object.freeze(["anthropic", "openai", "google", "openai-compatible"]);

/** The subscriptions a `subscription` provider can spend (`service`): a Claude plan (a custom endpoint that speaks Anthropic Messages) or a ChatGPT plan (an OpenAI-compatible custom endpoint). */
export const SUBSCRIPTION_SERVICES = ["claude", "codex"];

/**
 * Per kind:
 *   endpoint    LibreChat's own endpoint key (the `provider` of an agent) for a built-in one; `null` for a kind rendered as an
 *               `endpoints.custom[]` entry, whose provider name is then the provider's own `id`. A `subscription` provider, whatever its
 *               `service`, is one of those.
 *   credential  the credential name a provider of this kind uses when it names none (also the environment variable LibreChat
 *               reads, so the secret reaches it with no alias); `null` for a kind with no credential at all.
 *   needsCredential  true when a provider of this kind must name one (no default).
 *   optionalCredential  true when a provider of this kind may name one although it has no default and needs none (`bedrock`).
 *   needsService     true when a provider of this kind names a `service` (and no other kind may).
 *   baseURL     "required", "optional" (an Anthropic-compatible endpoint in front of the provider: `anthropic`) or "refused".
 *   region      "required" or "refused".
 */
export const KIND_SPEC = {
  anthropic: { endpoint: "anthropic", credential: "ANTHROPIC_API_KEY", baseURL: "optional", region: "refused" },
  openai: { endpoint: "openAI", credential: "OPENAI_API_KEY", baseURL: "refused", region: "refused" },
  google: { endpoint: "google", credential: "GOOGLE_KEY", baseURL: "refused", region: "refused" },
  // No default credential name: the instance role is the credential. A provider may name one of an `aws` secret (`aws-secret.mjs`) for a host with no instance role; it never reaches the head as a key (`src/secrets/bedrock-credentials.mjs`).
  bedrock: { endpoint: "bedrock", credential: null, optionalCredential: true, baseURL: "refused", region: "required" },
  // The Anthropic provider identity routed through Google Cloud Vertex AI (an env switch, `ANTHROPIC_USE_VERTEX`).
  vertex: { endpoint: "anthropic", credential: "GOOGLE_SERVICE_KEY_FILE", baseURL: "refused", region: "required" },
  "openai-compatible": { endpoint: null, credential: null, needsCredential: true, baseURL: "required", region: "refused" },
  // A plan, Claude or ChatGPT, renders an `endpoints.custom[]` entry named by its provider's id (a Claude plan's carries `provider: anthropic`, so
  // the head speaks Anthropic Messages to it); both reach the subscription proxy (`subscription-proxy.mjs`) with its client key, so the provider
  // names no credential, no address and no region.
  subscription: { endpoint: null, credential: null, needsService: true, baseURL: "refused", region: "refused" },
};

/** The LibreChat built-in endpoint `provider` renders, or `null` for an `endpoints.custom[]` entry (named by the provider's id). */
export const endpointOf = (provider) => KIND_SPEC[provider.kind].endpoint;

/**
 * Whether `provider` renders LibreChat's one built-in `anthropic` endpoint: a direct key or Vertex. At most one provider
 * does (the endpoint is one and the env switches that route it are the tenant's). A Claude plan does not: it is a custom endpoint.
 */
export const rendersBuiltInAnthropic = (provider) => endpointOf(provider) === "anthropic";

/**
 * Whether the head's client for `provider` speaks Anthropic Messages: the built-in `anthropic` endpoint's providers and a Claude plan (a custom
 * endpoint with `provider: anthropic`). What decides the Anthropic-only parameters (thinking, prompt caching, effort, topK, the `web_search`
 * server tool). `src/providers/model-providers.mjs` here and `parametersFor` in the fork's `tenantModel.js` state the same rule.
 */
export const speaksAnthropic = (provider) => rendersBuiltInAnthropic(provider) || (provider.kind === "subscription" && provider.service === "claude");

/** A provider id: it is the left side of every model reference and, for a custom endpoint, its name. */
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

/** The endpoint names LibreChat keeps for its own: a custom endpoint (and so a provider of a custom kind, a plan of either service included) cannot take one. */
export const RESERVED_ENDPOINT_NAMES = ["agents", "anthropic", "assistants", "azureassistants", "azureopenai", "bedrock", "custom", "google", "openai"];

/** `"claude/claude-opus-5"` -> `{ providerId: "claude", modelId: "claude-opus-5" }`; `null` when it is not a reference. */
export function splitModelRef(ref) {
  const at = typeof ref === "string" ? ref.indexOf("/") : -1;
  if (at < 1 || at === ref.length - 1) return null;
  return { providerId: ref.slice(0, at), modelId: ref.slice(at + 1) };
}

/** The provider named by `ref`, or `undefined`. */
export function providerOfRef(tenant, ref) {
  const parts = splitModelRef(ref);
  return parts ? tenant.models.providers.find((provider) => provider.id === parts.providerId) : undefined;
}

/** The model of `provider` that `ref` names, or `undefined` when the provider does not serve it. */
export function modelOfRef(tenant, ref) {
  const parts = splitModelRef(ref);
  return parts ? providerOfRef(tenant, ref)?.models.find((model) => model.id === parts.modelId) : undefined;
}

/** The credential name `provider` uses: its own, else its kind's default; `null` for a kind with none. */
export function credentialOf(provider) {
  return provider.credential ?? KIND_SPEC[provider.kind].credential;
}

/** The name LibreChat gives the provider: the built-in endpoint's key, or (a custom endpoint) the provider's own id. */
export function libreChatProviderName(provider) {
  return endpointOf(provider) ?? provider.id;
}

/** The `subscription` providers of a tenant, in provider order. */
export const subscriptionProviders = (tenant) => tenant.models.providers.filter((provider) => provider.kind === "subscription");

/** The one provider of a tenant whose kind is `kind`, or `undefined`. */
export const providerOfKind = (tenant, kind) => tenant.models.providers.find((provider) => provider.kind === kind);

/**
 * The jobs beside the voices and memory that call a model of their own, `models.services.<id>.model` (a `<provider id>/<model id>` reference):
 * `skills` (the learner's reflection and review), `research` (the websearch service's search model), `titles` (conversation titles, rendered into
 * the head), `quickPrompts` (each person's suggested first messages, written by a job of the head), `summaries` (what a long conversation's older turns are condensed into) and
 * `writing` (the text that leaves in a person's name, written inside their turn, docs/develop/head/approvals.md, "Text in your name") and
 * `secondRead` (the model that re-reads a payment or a deletion while its question waits) and `agentDraft` (the sheet of an agent of a
 * person's own prepared from one sentence, docs/develop/head/new-chat.md, "From one sentence"). What each runs on when the file names none is
 * `model-jobs.mjs`'s.
 */
export const SERVICE_IDS = ["skills", "research", "titles", "quickPrompts", "summaries", "writing", "secondRead", "initiative", "agentDraft"];

/**
 * The services that hold subscription accounts like a person does (`service:<id>` in an account's holders). Every job done for one person
 * spends that person's own accounts (`person-jobs.mjs`), so only shared work has a holder: `memory`, which is not a `SERVICE_IDS` row, its
 * model being the memory role's (`models.routing.memoryAgent`), which Hindsight extracts with through the install's relay
 * (`src/services/memory-gate/model-relay.mjs`).
 */
export const ACCOUNT_SERVICE_IDS = ["memory"];

/** Holders an earlier release wrote on an account or a key and no service answers to any more: read as not there, so the next save drops them. */
export const RETIRED_HOLDERS = Object.freeze(["service:translation", "service:skills", "service:research"]);

/** The holder string of a service in an account's holders list (next to people's emails). */
export const SERVICE_HOLDER_PREFIX = "service:";
export const serviceHolder = (id) => `${SERVICE_HOLDER_PREFIX}${id}`;
/** The service id a holder string names, or `null` when it is a person's email (or names no service that can hold an account). */
export const serviceOfHolder = (holder) => {
  const id = typeof holder === "string" && holder.startsWith(SERVICE_HOLDER_PREFIX) ? holder.slice(SERVICE_HOLDER_PREFIX.length) : null;
  return ACCOUNT_SERVICE_IDS.includes(id) ? id : null;
};

/** The model reference of service `id`, or `undefined` when the tenant sets none. */
export const serviceModelRef = (tenant, id) => tenant.models.services?.[id]?.model;

/**
 * The kinds a provider's OWN web search can be called from by the websearch service, with the tenant's key (or, for a plan, the
 * accounts given to the service) and no head in between: Anthropic `web_search`, OpenAI Responses `web_search`, Google `googleSearch`,
 * and a plan through the subscription proxy (a Claude plan sends Anthropic's server tool to `/v1/messages`, answered 2026-10-23; a
 * ChatGPT plan `{ type: "web_search" }` to `/v1/responses`, answered 2026-10-26, `docs/operate/subscription-proxy.md`). What
 * `models.services.research` must sit on for the `web_search` tool to exist at all (`webSearchToolOffered`).
 */
export const NATIVE_SEARCH_KINDS = ["anthropic", "openai", "google", "subscription"];

/**
 * Whether the head asks the model of `provider` to search the web itself (`model_parameters.web_search: true` on the voice's agent,
 * which LibreChat turns into the provider's own tool, with no MCP call in between). Measured or documented per kind:
 *   anthropic     Anthropic's `web_search_20250305` server tool; documented by the API.
 *   openai        the Responses API's `web_search`, which LibreChat switches the turn to; documented by the API.
 *   subscription  `claude`: the same server tool through the subscription proxy, answered 2026-10-23; `codex`: `POST /v1/responses`
 *                 with `{ type: "web_search" }` answered 2026-10-26 with a search and `url_citation` annotations.
 * Not asked of the rest, and the reason is in each: `vertex`, `bedrock`, `google` and `openai-compatible`
 * have not been measured with the voices' own function tools next to the search tool, and a wrong guess fails every message too.
 */
export const hasNativeWebSearch = (provider) => provider.kind === "anthropic" || provider.kind === "openai" || provider.kind === "subscription";

/** The model the websearch service researches with: `models.services.research`; `undefined` when none is set (no voice is offered `web_search`). */
export const researchModelRef = (tenant) => serviceModelRef(tenant, "research");

/**
 * Whether the websearch service can answer a `web_search` call for this tenant: its research model sits on a provider whose search
 * tool the service can call (`NATIVE_SEARCH_KINDS`).
 */
export const researchCanSearch = (tenant) => NATIVE_SEARCH_KINDS.includes(providerOfRef(tenant, researchModelRef(tenant))?.kind);

/**
 * Whether a voice is offered the websearch server's `web_search` tool: only a voice whose own model cannot search the web
 * (`hasNativeWebSearch`), and only where the service has a research model that can. A voice that searches natively is never offered a
 * second, slower search through MCP, and a voice is never offered a tool that can only answer an error.
 */
export const webSearchToolOffered = (tenant, voice) => !hasNativeWebSearch(providerOfRef(tenant, voice.model)) && researchCanSearch(tenant);

/** The head's own tool a voice with `pictures: true` holds (`picture-routes.mjs` says where its pictures are made). */
export const PICTURE_TOOL_KEY = "generate_picture";

/** The agent tool key of the websearch server's `web_search` tool (`<tool>_mcp_<server>`). */
export const WEB_SEARCH_TOOL_KEY = "web_search_mcp_websearch";
/** The agent tool key of the websearch server's `web_research` tool. */
export const WEB_RESEARCH_TOOL_KEY = "web_research_mcp_websearch";
/** The agent tool key of the code reader's `repo_research` tool: the same research job as `web_research`, on a project's code. */
export const REPO_RESEARCH_TOOL_KEY = "repo_research_mcp_code-reader";

/**
 * The tools an agent is created with: the mounted ones, `ask_user_question` for a voice that may ask and show cards (`voices[].asks`, resolved against
 * the ceiling), which is what equips it with `present` too, and the picture tool for a voice that makes pictures (`voices[].pictures`).
 */
export const agentToolKeys = (voice, mounted) => {
  const own = [...(voice.asks ? ["ask_user_question"] : []), ...(voice.pictures ? [PICTURE_TOOL_KEY] : [])];
  return own.length > 0 ? [...mounted, ...own] : mounted;
};

/**
 * `keys`, the tool keys a voice mounts, without the websearch `web_search` tool where the voice is not offered it (`webSearchToolOffered`), and without `web_research`
 * where the tenant has no research model that can search (every voice that mounts the server is otherwise offered it, whatever its own model: the run uses the research model).
 * The code reader's `repo_research` runs as the same job, so it goes with it.
 */
export const offeredToolKeys = (tenant, voice, keys) =>
  keys.filter((key) => (key === WEB_SEARCH_TOOL_KEY ? webSearchToolOffered(tenant, voice) : key === WEB_RESEARCH_TOOL_KEY || key === REPO_RESEARCH_TOOL_KEY ? researchCanSearch(tenant) : true));

/** The built-in LibreChat endpoints the tenant's providers render, in provider order, each once. */
export function nativeEndpoints(tenant) {
  return [...new Set(tenant.models.providers.map(endpointOf).filter(Boolean))];
}

/**
 * `{ "<LibreChat endpoint>": { "<model id>": { providerId, providerKind, service? } } }`: what the head's ledger reads to tell which
 * provider a turn spent on. The endpoint is the name LibreChat gives the agent's provider (`libreChatProviderName`). The
 * schema refuses two providers on one endpoint serving one model id, so the map is never ambiguous.
 */
export function modelProviderMap(tenant) {
  const map = {};
  for (const provider of tenant.models.providers) {
    const models = (map[libreChatProviderName(provider)] ??= {});
    for (const model of provider.models) models[model.id] = { providerId: provider.id, providerKind: provider.kind, ...(provider.service ? { service: provider.service } : {}) };
  }
  return map;
}

/**
 * `[{ id, label, kind, endpoint, models: [{ id, label }] }]`, one entry per provider in provider order: what the head's model
 * picker shows a person, with the names the person reads. `endpoint` is the LibreChat name of the provider
 * (`libreChatProviderName`), the key `modelProviderMap` files its models under, so a reference `<id>/<model id>` and an agent's
 * `provider` and `model` meet at the same model. The head cuts the list down to what a person's role allows.
 */
export function modelChoices(tenant) {
  return tenant.models.providers.map((provider) => ({
    id: provider.id,
    label: provider.label,
    kind: provider.kind,
    ...(provider.service ? { service: provider.service } : {}),
    endpoint: libreChatProviderName(provider),
    models: provider.models.map((model) => ({ id: model.id, label: model.label })),
  }));
}

/** How long a model thinks for a job: `normal` is the model's own default, and nothing is sent for it. */
export const EFFORT_LEVELS = ["quick", "normal", "deep"];

/** A Claude id's family version, `claude-opus-4-6` as 4.6; a date suffix is not a minor version. */
function claudeVersion(modelId) {
  const match = modelId.match(/(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?!\d)/);
  return match ? { family: match[1], version: Number(match[2]) + Number(match[3] ?? 0) / 10 } : null;
}
const isAlwaysThinking = (modelId) => /claude-(fable|mythos)/.test(modelId);

/**
 * What `effort` sends to a model of `provider`: the model parameters, or `null` where the model has no such setting. Claude models with adaptive thinking take
 * `effort` (the head's `supportsAdaptiveThinking`; `xhigh` from 4.7, `max` before), OpenAI reasoning models `reasoning_effort`, Gemini 3 `thinkingLevel`.
 */
function effortSetting(provider, modelId) {
  const kind = provider.kind === "subscription" ? (provider.service === "claude" ? "anthropic" : "openai") : provider.kind;
  if (kind === "anthropic" || kind === "vertex" || kind === "bedrock") {
    const claude = claudeVersion(modelId);
    const adaptive = isAlwaysThinking(modelId) || (claude !== null && claude.version >= (claude.family === "haiku" ? 5.5 : 4.6));
    if (!adaptive) return null;
    return { quick: { effort: "low" }, deep: { effort: claude === null || claude.version >= 4.7 ? "xhigh" : "max" } };
  }
  if (kind === "openai") return /^(gpt-5|o\d)/.test(modelId) ? { quick: { reasoning_effort: "low" }, deep: { reasoning_effort: "high" } } : null;
  if (kind === "google") return /^gemini-([3-9])/.test(modelId) ? { quick: { thinkingLevel: "low" }, deep: { thinkingLevel: "high" } } : null;
  return null;
}

/** Whether a job on `modelId` of `provider` has an effort to choose. */
export const supportsEffort = (provider, modelId) => effortSetting(provider, modelId) !== null;

/** The model parameters of `effort` on a model of `provider`; none for `normal`, for no effort, and for a model that has no such setting. */
export const effortParameters = (provider, modelId, effort) => effortSetting(provider, modelId)?.[effort] ?? {};

/**
 * The model-dependent fields of a voice's LibreChat agent: the provider LibreChat expects, the model id (the reference's
 * right side), and the parameters. Every Anthropic-only parameter goes only to an agent whose client speaks Anthropic (`speaksAnthropic`: the built-in `anthropic` endpoint or a Claude plan):
 * another provider's client would send an unknown parameter to its API.
 *
 * On the `agents` endpoint the window is read from the agent, not from the spec's preset: the preset value reaches the client
 * but the server resolves the budget from `model_parameters`. Setting it only in `librechat.yaml` looks right and changes
 * nothing.
 *
 * `web_search` is the model's own search: `true` where the provider answers it (`hasNativeWebSearch`), so the model searches
 * and cites with no MCP call. Where it does not (a Vertex provider, which the built-in `anthropic` endpoint routes), an agent still gets `false` written explicitly:
 * a voice there is offered the websearch server's `web_search` tool instead (`webSearchToolOffered`). A model on a provider that is neither (`google`, `openai-compatible`)
 * carries no `web_search` at all.
 */
export function agentModelFields(tenant, voice, { maxContextTokens, maxOutputTokens }) {
  const provider = providerOfRef(tenant, voice.model);
  const { modelId } = splitModelRef(voice.model);
  const name = libreChatProviderName(provider);
  // A browser helper has its browser's tools and nothing else.
  const native = !voice.helperOf && hasNativeWebSearch(provider);
  return {
    provider: name,
    model: modelId,
    // The effort is the voice's, the same on every turn: changing it between turns would drop the prompt cache's messages.
    model_parameters: { maxContextTokens, maxOutputTokens, ...(native ? { web_search: true } : speaksAnthropic(provider) ? { web_search: false } : {}), ...effortParameters(provider, modelId, voice.effort) },
  };
}
