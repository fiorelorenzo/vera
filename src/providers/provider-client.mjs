// A small client for the providers of the registry (`models.providers[]`) that a SERVICE can call with a fetch and a
// key: the head reaches every provider through LibreChat, but the skills learner and the
// websearch service run on the host with no LibreChat in between, and an installation with no omp has no gateway for them.
//
//   kind               request                                                     credential sent as
//   anthropic          POST https://api.anthropic.com/v1/messages                  x-api-key
//   openai             POST https://api.openai.com/v1/responses (Responses API)    Authorization: Bearer
//   google             POST https://generativelanguage.googleapis.com/v1beta/      x-goog-api-key
//                           models/<model>:generateContent
//   openai-compatible  POST <baseURL>/chat/completions (Chat Completions)          Authorization: Bearer
//   bedrock            POST https://bedrock-runtime.<region>.amazonaws.com/        Signature Version 4 (`signV4`) with credentials from the
//                           model/<model id>/converse (Converse API)                the broker's short-lived credentials or the instance role
//   subscription       POST <proxy>/v1/messages (claude) or /v1/chat/completions   x-api-key / Authorization: Bearer, the proxy's client key,
//                           (codex; /v1/responses for a web search), the model     model `<account prefix>/<model id>` (see below)
//                           named `<account prefix>/<model id>`
//
// Any other kind is refused with a `ProviderUnreachableError`: Vertex needs a service-account token. A `subscription`
// provider is reached through the local subscription proxy with the accounts GIVEN TO THE CALLING SERVICE (`service-subscription.mjs`).
// No SDK: a fetch is enough, and an SDK per vendor would be three dependencies for four JSON bodies (Bedrock's signature is `signV4`, the one the secrets broker already uses for STS).
//
// One call, one shape. The request is Anthropic Messages-shaped (what `ModelGateway.complete` and the skills learner already
// speak): `system`, `messages` whose content is a string or blocks (`text`, `tool_use`, `tool_result`), `tools` with an
// `input_schema`. The answer is `{ content, stopReason, usage, sources, searches }`: `content` holds only `text` and `tool_use`
// blocks, `stopReason` is `end_turn`, `tool_use` or `max_tokens`. Each adapter converts to and from its vendor's body, so a caller
// never branches on the kind.
//
// `webSearch` (`{ maxUses }`) turns on the provider's NATIVE search tool (Bedrock has none): Anthropic's `web_search` server tool, the Responses API's
// `web_search`, Google's `googleSearch` grounding. The provider runs the searches; `sources` lists the pages it cites (`{ url,
// title }`, http(s) only, deduplicated) and `searches` how many it ran. A native search tool cannot be combined with function tools
// (Gemini refuses it, and the other two make the loop ambiguous), so a call with both is refused here, not sent.
//
// The credential is read at each call, never at load and never cached, so a rotated key is the next call's key and a tenant whose
// key is not provisioned yet still loads. The key is never put in an error message.

import { bedrockEndpoint, signedBedrockRequest } from "./bedrock-invoke.mjs";
import { AwsCredentialsError, awsCredentialSource } from "./aws-credentials.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOKENS = 8_000;
// A provider that answers `pause_turn` (Anthropic: a server-tool turn that ran long) is asked to continue; bounded so a loop cannot run away.
const MAX_PAUSE_CONTINUATIONS = 3;

export const ANTHROPIC_API_URL = "https://api.anthropic.com";
export const OPENAI_API_URL = "https://api.openai.com";
export const GOOGLE_API_URL = "https://generativelanguage.googleapis.com";

/**
 * The models that answer a forced tool call with a 400, thinking on or off: Opus and Sonnet 5.5 and later, Fable and Mythos 5.1 and later
 * (platform.claude.com, "Define tools", "Forced tool use"). Read off the model id, so a Bedrock id (`eu.anthropic.claude-sonnet-5-5-v1:0`), a gateway's
 * (`anthropic/claude-opus-5.6`) and a dated one count too.
 */
const REFUSES_FORCED_TOOL = /claude-(?:(?:opus|sonnet)-(?:5[-.][5-9]|[6-9])|(?:fable|mythos)-(?:5[-.][1-9]|[6-9]))(?!\d)/;
/** Those models always think, and what they think counts toward the output limit, which a caller sized for the tool's arguments alone. */
const THINKING_HEADROOM = 8_000;

/** `messages` with the request for the tool at the end of the last user turn: a plan's proxy puts its own system prompt in front of ours, so it is not asked there. */
function askingFor(messages, name) {
  const last = messages.findLastIndex((message) => message.role === "user");
  return messages.map((message, at) => (at === last ? { ...message, content: [...asBlocks(message.content), { type: "text", text: `Answer by calling the "${name}" tool, once. Do not answer in text.` }] } : message));
}

/** The provider's kind cannot be called by a service (it has no key-over-HTTP path). */
export class ProviderUnreachableError extends Error {
  constructor(provider) {
    super(`provider "${provider.id}" (${provider.kind}) cannot be called by a service: it is reached through the head (Vertex), or it is a plan and this call has no subscription proxy`);
    this.name = "ProviderUnreachableError";
  }
}

/** The provider answered an error status, or a body this client cannot read. `status` is the HTTP status (0 when there was none). */
export class ProviderCallError extends Error {
  constructor(provider, message, status = 0) {
    super(`provider "${provider.id}" (${provider.kind}): ${message}`);
    this.name = "ProviderCallError";
    this.status = status;
  }
}

/**
 * How a provider refused the key of a failed call: `auth` (unknown, revoked or not allowed), `no_credit` (nothing left to spend), or null for any
 * other failure. Read from the status and the few words providers use; "exceeded your current quota" alone is also said of a per-minute limit.
 */
export function keyRefusalOf(error) {
  if (!(error instanceof ProviderCallError) || !error.status) return null;
  if (error.status === 402 || /credit balance|insufficient[_ ](quota|balance)/i.test(error.message)) return "no_credit";
  if (error.status === 401 || error.status === 403 || /api[ _]key[ _](not[ _]valid|invalid)|invalid[ _]api[ _]key/i.test(error.message)) return "auth";
  return null;
}

const textOf = (content) => (typeof content === "string" ? content : (content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n"));
const resultText = (content) => (typeof content === "string" ? content : (content ?? []).map((b) => (b?.type === "text" ? b.text : JSON.stringify(b))).join("\n"));
const asBlocks = (content) => (typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []));
const safeParse = (text) => {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return {};
  }
};

/** `more` added to `total`, a count at a time. */
function addUsage(total, more) {
  for (const [name, count] of Object.entries(more)) total[name] = (total[name] ?? 0) + count;
  return total;
}

/** A cited page: http(s) only (a source list is shown to people and read by models, never a `javascript:` or `file:` link). */
function addSource(sources, url, title) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url) || sources.some((s) => s.url === url)) return;
  sources.push({ url, title: typeof title === "string" && title.trim() ? title.trim() : url });
}

/** JSON-schema keys Gemini's function declarations refuse. */
function googleSchema(schema) {
  if (Array.isArray(schema)) return schema.map(googleSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" || key === "$schema" || key === "default") continue;
    out[key] = googleSchema(value);
  }
  return out;
}

// ---- anthropic ---------------------------------------------------------------------------------------------------------

const anthropic = {
  request({ provider, key, model, system, messages, tools, toolChoice, maxTokens, webSearch, baseUrl = provider?.baseURL ? provider.baseURL.replace(/\/+$/, "") : ANTHROPIC_API_URL }) {
    const allTools = [...(tools ?? []), ...(webSearch ? [{ type: "web_search_20250305", name: "web_search", max_uses: webSearch.maxUses ?? 5 }] : [])];
    return {
      url: `${baseUrl}/v1/messages`,
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: { model, max_tokens: maxTokens, ...(system ? { system } : {}), messages, ...(allTools.length ? { tools: allTools } : {}), ...(toolChoice ? { tool_choice: { type: "tool", name: toolChoice } } : {}) },
    };
  },
  parse(data) {
    const raw = Array.isArray(data?.content) ? data.content : [];
    const sources = [];
    let searches = 0;
    const content = [];
    for (const block of raw) {
      if (block?.type === "text") {
        content.push({ type: "text", text: block.text ?? "" });
        for (const citation of block.citations ?? []) addSource(sources, citation?.url, citation?.title);
      } else if (block?.type === "tool_use") {
        content.push({ type: "tool_use", id: block.id, name: block.name, input: block.input ?? {} });
      } else if (block?.type === "server_tool_use") {
        searches += 1;
      } else if (block?.type === "web_search_tool_result" && Array.isArray(block.content)) {
        for (const result of block.content) addSource(sources, result?.url, result?.title);
      }
    }
    return {
      content,
      stopReason: data?.stop_reason ?? null,
      // Anthropic counts what the prompt cache read and wrote beside `input_tokens`; the other APIs count it inside their input.
      usage: {
        inputTokens: data?.usage?.input_tokens ?? 0,
        outputTokens: data?.usage?.output_tokens ?? 0,
        ...(data?.usage?.cache_read_input_tokens ? { cacheReadTokens: data.usage.cache_read_input_tokens } : {}),
        ...(data?.usage?.cache_creation_input_tokens ? { cacheWriteTokens: data.usage.cache_creation_input_tokens } : {}),
      },
      sources,
      searches,
      // A paused server-tool turn is continued by sending Vera's own blocks back.
      resume: data?.stop_reason === "pause_turn" ? raw : null,
    };
  },
};

// ---- openai (Responses API) --------------------------------------------------------------------------------------------

function responsesInput(messages) {
  const items = [];
  for (const message of messages) {
    if (typeof message.content === "string") {
      items.push({ role: message.role, content: message.content });
      continue;
    }
    const texts = [];
    const flush = () => {
      if (texts.length) items.push({ role: message.role, content: texts.splice(0).join("\n") });
    };
    for (const block of message.content ?? []) {
      if (block.type === "text") texts.push(block.text);
      else if (block.type === "tool_use") {
        flush();
        items.push({ type: "function_call", call_id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) });
      } else if (block.type === "tool_result") {
        flush();
        items.push({ type: "function_call_output", call_id: block.tool_use_id, output: resultText(block.content) });
      }
    }
    flush();
  }
  return items;
}

const openai = {
  request({ key, model, system, messages, tools, toolChoice, maxTokens, webSearch, baseUrl = OPENAI_API_URL }) {
    const allTools = [
      ...(tools ?? []).map((tool) => ({ type: "function", name: tool.name, description: tool.description ?? "", parameters: tool.input_schema ?? { type: "object", properties: {} } })),
      ...(webSearch ? [{ type: "web_search" }] : []),
    ];
    return {
      url: `${baseUrl}/v1/responses`,
      headers: { authorization: `Bearer ${key}` },
      body: { model, input: responsesInput(messages), ...(system ? { instructions: system } : {}), max_output_tokens: maxTokens, store: false, ...(allTools.length ? { tools: allTools } : {}), ...(toolChoice ? { tool_choice: { type: "function", name: toolChoice } } : {}) },
    };
  },
  parse(data) {
    const content = [];
    const sources = [];
    let searches = 0;
    for (const item of data?.output ?? []) {
      if (item?.type === "message") {
        for (const part of item.content ?? []) {
          if (part?.type !== "output_text") continue;
          content.push({ type: "text", text: part.text ?? "" });
          for (const annotation of part.annotations ?? []) if (annotation?.type === "url_citation") addSource(sources, annotation.url, annotation.title);
        }
      } else if (item?.type === "function_call") {
        content.push({ type: "tool_use", id: item.call_id, name: item.name, input: safeParse(item.arguments) });
      } else if (item?.type === "web_search_call") {
        searches += 1;
      }
    }
    const stopReason = content.some((b) => b.type === "tool_use") ? "tool_use" : data?.status === "incomplete" && data?.incomplete_details?.reason === "max_output_tokens" ? "max_tokens" : "end_turn";
    return { content, stopReason, usage: { inputTokens: data?.usage?.input_tokens ?? 0, outputTokens: data?.usage?.output_tokens ?? 0 }, sources, searches, resume: null };
  },
};

// ---- openai-compatible (Chat Completions) ------------------------------------------------------------------------------

function chatMessages(system, messages) {
  const out = system ? [{ role: "system", content: system }] : [];
  for (const message of messages) {
    if (typeof message.content === "string") {
      out.push({ role: message.role, content: message.content });
      continue;
    }
    const blocks = asBlocks(message.content);
    const toolCalls = blocks.filter((b) => b.type === "tool_use");
    const text = textOf(blocks);
    // Every tool result of a user turn is its own `tool` message, ahead of any text the turn also carries.
    for (const block of blocks) if (block.type === "tool_result") out.push({ role: "tool", tool_call_id: block.tool_use_id, content: resultText(block.content) });
    if (message.role === "assistant") {
      out.push({
        role: "assistant",
        content: text || null,
        ...(toolCalls.length ? { tool_calls: toolCalls.map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } })) } : {}),
      });
    } else if (text) {
      out.push({ role: "user", content: text });
    }
  }
  return out;
}

const openaiCompatible = {
  request({ provider, key, model, system, messages, tools, toolChoice, maxTokens, limitField = "max_tokens" }) {
    return {
      url: `${String(provider.baseURL).replace(/\/+$/, "")}/chat/completions`,
      headers: { authorization: `Bearer ${key}` },
      body: {
        model,
        messages: chatMessages(system, messages),
        [limitField]: maxTokens,
        ...(tools?.length ? { tools: tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description ?? "", parameters: tool.input_schema ?? { type: "object", properties: {} } } })) } : {}),
        ...(toolChoice ? { tool_choice: { type: "function", function: { name: toolChoice } } } : {}),
      },
    };
  },
  parse(data) {
    const choice = data?.choices?.[0];
    const message = choice?.message ?? {};
    const content = [];
    if (typeof message.content === "string" && message.content) content.push({ type: "text", text: message.content });
    for (const call of message.tool_calls ?? []) content.push({ type: "tool_use", id: call.id, name: call.function?.name, input: safeParse(call.function?.arguments) });
    const stopReason = content.some((b) => b.type === "tool_use") ? "tool_use" : choice?.finish_reason === "length" ? "max_tokens" : "end_turn";
    return { content, stopReason, usage: { inputTokens: data?.usage?.prompt_tokens ?? 0, outputTokens: data?.usage?.completion_tokens ?? 0 }, sources: [], searches: 0, resume: null };
  },
};

// ---- google (generateContent) ------------------------------------------------------------------------------------------

function googleContents(messages) {
  // A `functionResponse` names its function; the Messages shape only carries the id of the call, so remember each id's name.
  const names = new Map();
  for (const message of messages) for (const block of asBlocks(message.content)) if (block.type === "tool_use") names.set(block.id, block.name);
  return messages.map((message) => ({
    role: message.role === "assistant" ? "model" : "user",
    parts: asBlocks(message.content).flatMap((block) => {
      if (block.type === "text") return [{ text: block.text }];
      if (block.type === "tool_use") return [{ functionCall: { name: block.name, args: block.input ?? {} } }];
      if (block.type === "tool_result") return [{ functionResponse: { name: names.get(block.tool_use_id) ?? "tool", response: { content: resultText(block.content) } } }];
      return [];
    }),
  }));
}

const google = {
  request({ key, model, system, messages, tools, toolChoice, maxTokens, webSearch }) {
    const allTools = [
      ...(tools?.length ? [{ functionDeclarations: tools.map((tool) => ({ name: tool.name, description: tool.description ?? "", parameters: googleSchema(tool.input_schema ?? { type: "object", properties: {} }) })) }] : []),
      ...(webSearch ? [{ googleSearch: {} }] : []),
    ];
    return {
      url: `${GOOGLE_API_URL}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      headers: { "x-goog-api-key": key },
      body: {
        contents: googleContents(messages),
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        generationConfig: { maxOutputTokens: maxTokens },
        ...(allTools.length ? { tools: allTools } : {}),
        ...(toolChoice ? { toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [toolChoice] } } } : {}),
      },
    };
  },
  parse(data) {
    if (data?.promptFeedback?.blockReason) throw new Error(`the prompt was blocked (${data.promptFeedback.blockReason})`);
    const candidate = data?.candidates?.[0];
    const content = [];
    let calls = 0;
    for (const part of candidate?.content?.parts ?? []) {
      if (part?.thought) continue;
      if (typeof part?.text === "string" && part.text) content.push({ type: "text", text: part.text });
      else if (part?.functionCall) content.push({ type: "tool_use", id: `call_${(calls += 1)}`, name: part.functionCall.name, input: part.functionCall.args ?? {} });
    }
    const sources = [];
    for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) addSource(sources, chunk?.web?.uri, chunk?.web?.title);
    const stopReason = calls ? "tool_use" : candidate?.finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn";
    return {
      content,
      stopReason,
      usage: { inputTokens: data?.usageMetadata?.promptTokenCount ?? 0, outputTokens: data?.usageMetadata?.candidatesTokenCount ?? 0 },
      sources,
      searches: candidate?.groundingMetadata?.webSearchQueries?.length ?? 0,
      resume: null,
    };
  },
};

// ---- bedrock (Converse) ------------------------------------------------------------------------------------------------

// The Converse API is one body for every model Bedrock serves (Claude, Nova, Llama, Mistral), with tools as `toolConfig`, so it is the one mapping here (InvokeModel would be a body per model family). The request is signed
// with Signature Version 4 over the exact text sent (`rawBody`), so the signature is made where the body is. A model id has `:` and, for an inference profile ARN, `/` in it: the wire path holds it percent-encoded once and the
// canonical path of the signature twice, as AWS signs every service but S3.

const IMAGE_FORMATS = { "image/png": "png", "image/jpeg": "jpeg", "image/gif": "gif", "image/webp": "webp" };

function converseBlocks(content) {
  const blocks = asBlocks(content).flatMap((block) => {
    if (block.type === "text") return block.text ? [{ text: block.text }] : [];
    if (block.type === "tool_use") return [{ toolUse: { toolUseId: block.id, name: block.name, input: block.input ?? {} } }];
    if (block.type === "tool_result") return [{ toolResult: { toolUseId: block.tool_use_id, content: [{ text: resultText(block.content) || "(no output)" }], status: block.is_error ? "error" : "success" } }];
    if (block.type === "image" && block.source?.type === "base64" && IMAGE_FORMATS[block.source.media_type]) return [{ image: { format: IMAGE_FORMATS[block.source.media_type], source: { bytes: block.source.data } } }];
    throw new Error(`a "${block.type}" block cannot be sent to Bedrock`);
  });
  return blocks.length ? blocks : [{ text: "(empty)" }];
}

const bedrock = {
  request({ provider, key, model, system, messages, tools, toolChoice, maxTokens }) {
    const endpoint = bedrockEndpoint(provider);
    // The head sends an application inference profile in the model's place (so the tenant's spend has its own line in Cost Explorer); a service does the same.
    const modelId = provider.inferenceProfileArn ?? model;
    const rawBody = JSON.stringify({
      messages: messages.map((message) => ({ role: message.role, content: converseBlocks(message.content) })),
      ...(system ? { system: [{ text: system }] } : {}),
      inferenceConfig: { maxTokens },
      ...(tools?.length
        ? {
            toolConfig: {
              tools: tools.map((tool) => ({ toolSpec: { name: tool.name, ...(tool.description ? { description: tool.description } : {}), inputSchema: { json: tool.input_schema ?? { type: "object", properties: {} } } } })),
              ...(toolChoice ? { toolChoice: { tool: { name: toolChoice } } } : {}),
            },
          }
        : {}),
      ...(provider.guardrail ? { guardrailConfig: { guardrailIdentifier: provider.guardrail.id, guardrailVersion: provider.guardrail.version, trace: provider.guardrail.trace ? "enabled" : "disabled" } } : {}),
    });
    return signedBedrockRequest(endpoint, { modelId, operation: "converse", rawBody, key });
  },
  parse(data) {
    const content = [];
    for (const block of data?.output?.message?.content ?? []) {
      if (typeof block?.text === "string" && block.text) content.push({ type: "text", text: block.text });
      else if (block?.toolUse) content.push({ type: "tool_use", id: block.toolUse.toolUseId, name: block.toolUse.name, input: block.toolUse.input ?? {} });
    }
    const reason = data?.stopReason;
    const stopReason = content.some((b) => b.type === "tool_use") ? "tool_use" : reason === "max_tokens" ? "max_tokens" : reason === "stop_sequence" ? "end_turn" : reason ?? "end_turn";
    return { content, stopReason, usage: { inputTokens: data?.usage?.inputTokens ?? 0, outputTokens: data?.usage?.outputTokens ?? 0 }, sources: [], searches: 0, resume: null };
  },
};

// ---- subscription (a plan, through the local proxy) -----------------------------------------------------------------------

// A plan is reached through the subscription proxy on loopback with its client key, and the model on the wire is `<prefix>/<model id>`,
// the prefix of one account given to the calling service (`service-subscription.mjs`): `force-model-prefix` makes the proxy serve that
// request from that account and no other. A Claude plan speaks Anthropic Messages (`/v1/messages`, `x-api-key`). A ChatGPT plan speaks
// OpenAI Chat Completions (`/v1/chat/completions`, Bearer), except for a call that asks for the native web search, which only the
// Responses API carries (`/v1/responses`, answered with a search and `url_citation` annotations on 2026-10-26).
const subscription = {
  select(provider, webSearch) {
    if (provider.service === "claude") {
      return { request: (args) => anthropic.request({ ...args, baseUrl: args.proxyUrl }), parse: anthropic.parse };
    }
    if (webSearch) return { request: (args) => openai.request({ ...args, baseUrl: args.proxyUrl }), parse: openai.parse };
    return { request: (args) => openaiCompatible.request({ ...args, provider: { baseURL: `${args.proxyUrl}/v1` } }), parse: openaiCompatible.parse };
  },
};

const ADAPTERS = { anthropic, openai, google, "openai-compatible": openaiCompatible, bedrock, subscription };

/** Whether `provider`'s kind is one this client speaks. */
export const isClientKind = (kind) => Object.hasOwn(ADAPTERS, kind);

/** The statuses on which a service tries the next account given to it: a limit, or an account that signed out. */
const NEXT_ACCOUNT_STATUSES = [401, 403, 429];

/**
 * @param {object} deps
 * @param {{ id: string, kind: string, service?: string, baseURL?: string, credential: string | null }} deps.provider - a registry provider with `credential` already resolved to the NAME of its entry in `credentials` (`credentialOf`).
 * @param {(name: string) => string | Promise<string>} deps.readCredential - the value of credential `name`, trimmed; throws a readable error naming the file when it cannot be read.
 * @param {typeof fetch} [deps.fetchImpl] - read off the global at call time when absent, so a test can replace `globalThis.fetch`.
 * @param {{ dir?: string, now?: () => number, cache?: Map<string, object>, imdsUrl?: string }} [deps.aws] - a `bedrock` provider's credentials: with a `provider.credential`, the short-lived ones the secrets broker keeps in `dir`; with none, the instance role. A test gives its own directory, clock, cache and metadata address.
 * @param {{ url: string, apiKey: () => string, prefixes: (plan: string) => Promise<string[]> }} [deps.subscription] - a `subscription` provider's way in (`createServiceSubscription`): the proxy's address and client key and the prefixes of the accounts given to the calling service. Absent, a subscription provider is unreachable.
 */
export function createProviderClient({ provider, readCredential, fetchImpl, subscription: plan, aws: awsOptions }) {
  const adapterOf = (webSearch) => {
    const adapter = ADAPTERS[provider.kind];
    return typeof adapter?.select === "function" ? adapter.select(provider, webSearch) : adapter;
  };
  const doFetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args);
  /** The models that take `max_completion_tokens` in place of `max_tokens`, learnt from their refusal. */
  const completionLimit = new Set();
  const awsSource = provider.kind === "bedrock" ? awsCredentialSource({ credential: provider.credential ?? null, fetchImpl, ...(awsOptions ?? {}) }) : null;

  /** One request thread against one target: `key` is what is sent, `secrets` are scrubbed from an error detail, `proxyUrl` is a plan's address. */
  async function attempt({ model, system, messages, tools, toolChoice, maxTokens, timeoutMs, signal, webSearch, limitField }, { key, secrets, proxyUrl }) {
    const adapter = adapterOf(webSearch);
    const deadline = Date.now() + (timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const total = { content: [], stopReason: null, usage: { inputTokens: 0, outputTokens: 0 }, sources: [], searches: 0 };
    let thread = messages;
    for (let turn = 0; ; turn += 1) {
      let built;
      try {
        built = adapter.request({ provider, key, model, system, messages: thread, tools, toolChoice, maxTokens: maxTokens ?? DEFAULT_MAX_TOKENS, webSearch, proxyUrl, limitField });
      } catch (err) {
        throw new ProviderCallError(provider, err?.message ?? String(err));
      }
      const { url, headers, body, rawBody } = built;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
      let response;
      try {
        response = await doFetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: rawBody ?? JSON.stringify(body), signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal });
      } catch (err) {
        throw new ProviderCallError(provider, signal?.aborted ? "stopped" : err?.name === "AbortError" ? "timed out" : `call failed (${err?.message ?? err})`);
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) {
        let detail = (await response.text().catch(() => "")).slice(0, 300);
        for (const secret of secrets) detail = detail.replaceAll(secret, "[key]");
        throw new ProviderCallError(provider, `answered ${response.status} ${detail}`, response.status);
      }
      let data;
      try {
        data = await response.json();
      } catch {
        throw new ProviderCallError(provider, "answered a body that is not JSON", response.status);
      }
      let parsed;
      try {
        parsed = adapter.parse(data);
      } catch (err) {
        throw new ProviderCallError(provider, err?.message ?? String(err));
      }
      total.content.push(...parsed.content);
      total.stopReason = parsed.stopReason;
      addUsage(total.usage, parsed.usage);
      total.searches += parsed.searches;
      for (const source of parsed.sources) addSource(total.sources, source.url, source.title);
      if (!parsed.resume || turn >= MAX_PAUSE_CONTINUATIONS || Date.now() >= deadline) {
        if (parsed.resume) total.stopReason = "pause_turn";
        return total;
      }
      thread = [...thread, { role: "assistant", content: parsed.resume }];
    }
  }

  /**
   * @param {object} request
   * @param {string} request.model - the provider's own model id (the right side of a reference).
   * @param {string} [request.system]
   * @param {Array<{role: "user" | "assistant", content: string | Array<Record<string, unknown>>}>} request.messages
   * @param {Array<{name: string, description?: string, input_schema?: object}>} [request.tools]
   * @param {string} [request.toolChoice] - the name of one of `tools` the model must call: the answer is that call's arguments, never prose.
   *   A Claude plan's proxy puts its own Claude Code system prompt in front of ours, so an instruction in `system` alone can be answered
   *   as a chat turn; a forced tool call cannot (`docs/operate/subscription-proxy.md`, "Titles, cloaking and the date"). A model that
   *   refuses a forced call (`REFUSES_FORCED_TOOL`) is asked for it in the last user turn with the choice left automatic, asked once more
   *   when it answers without it, and then the call throws: an answer without the tool is never returned as if it were empty.
   * @param {number} [request.maxTokens]
   * @param {number} [request.timeoutMs]
   * @param {AbortSignal} [request.signal] - aborted, the request to the provider is given up.
   * @param {{ maxUses?: number }} [request.webSearch] - turn on the provider's native web search tool.
   * @returns {Promise<{content: Array<Record<string, unknown>>, stopReason: string | null, usage: {inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number}, sources: Array<{url: string, title: string}>, searches: number, accountPrefix?: string}>}
   */
  async function call(request) {
    const { model, messages, tools, toolChoice, webSearch } = request;
    if (!adapterOf(webSearch)) throw new ProviderUnreachableError(provider);
    if (!model || !Array.isArray(messages) || messages.length === 0) throw new Error("provider client: model and a non-empty messages array are required");
    if (webSearch && tools?.length) throw new Error("provider client: a native web search tool cannot be combined with function tools");
    if (toolChoice && !(tools ?? []).some((tool) => tool.name === toolChoice)) throw new Error(`provider client: toolChoice "${toolChoice}" names no tool of this call`);
    if ((provider.kind === "openai-compatible" || provider.kind === "bedrock") && webSearch) throw new Error(`provider "${provider.id}" (${provider.kind}) has no native web search tool`);
    if (!toolChoice || !REFUSES_FORCED_TOOL.test(model)) return send(request);

    const asked = { ...request, toolChoice: undefined, messages: askingFor(messages, toolChoice), maxTokens: (request.maxTokens ?? DEFAULT_MAX_TOKENS) + THINKING_HEADROOM };
    const called = (answer) => answer.content.some((block) => block.type === "tool_use" && block.name === toolChoice);
    const first = await send(asked);
    if (called(first)) return first;
    const second = await send(asked);
    if (!called(second)) throw new ProviderCallError(provider, `answered twice without calling the "${toolChoice}" tool (${second.stopReason})`);
    return { ...second, usage: addUsage({ ...first.usage }, second.usage) };
  }

  /** `request` as it is, to the provider: one account after the other for a plan. */
  async function send(request) {
    const { model } = request;

    // Bedrock signs with credentials, not a key: the provider's `aws` credential exchanged with STS, or the instance role (`aws-credentials.mjs`).
    if (provider.kind === "bedrock") {
      // Getting them is part of the call: it ends with the call's own timeout, and what is left of it is what the request gets.
      const started = Date.now();
      const total = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      let credentials;
      try {
        credentials = await awsSource({ signal: AbortSignal.timeout(total) });
      } catch (err) {
        if (err instanceof AwsCredentialsError) throw new ProviderCallError(provider, err.message);
        throw err;
      }
      return attempt({ ...request, timeoutMs: Math.max(1, total - (Date.now() - started)) }, { key: credentials, secrets: [credentials.secretAccessKey, credentials.sessionToken] });
    }

    if (provider.kind !== "subscription") {
      const key = await readCredential(provider.credential);
      const once = () => attempt(completionLimit.has(model) ? { ...request, limitField: "max_completion_tokens" } : request, { key, secrets: [key] });
      try {
        return await once();
      } catch (err) {
        // Newer OpenAI and Azure models refuse `max_tokens` on Chat Completions and name its replacement: asked again once with that one, and remembered for this model.
        const renamed = provider.kind === "openai-compatible" && !completionLimit.has(model) && err instanceof ProviderCallError && err.status === 400 && err.message.includes("max_completion_tokens");
        if (!renamed) throw err;
        completionLimit.add(model);
        return once();
      }
    }
    if (!plan) throw new ProviderUnreachableError(provider);
    // The plan's accounts given to the calling service, in order; the next one answers when one is at its limit or signed out. A service
    // with none given is refused with the reason (`ServiceUnavailableError` from `prefixes`), never sent to an account nobody gave it.
    const key = plan.apiKey();
    const prefixes = await plan.prefixes(provider.service);
    let last;
    for (const prefix of prefixes) {
      try {
        // `accountPrefix` says which of the accounts answered: what the ledger's row names.
        return { ...(await attempt({ ...request, model: `${prefix}/${model}` }, { key, secrets: [key, ...prefixes], proxyUrl: plan.url })), accountPrefix: prefix };
      } catch (err) {
        if (err instanceof ProviderCallError && NEXT_ACCOUNT_STATUSES.includes(err.status)) {
          last = err;
          continue;
        }
        throw err;
      }
    }
    throw last;
  }

  return { call };
}
