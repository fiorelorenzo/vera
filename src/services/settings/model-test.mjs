// "does this provider answer with this key?": the check a person runs from the Models area before or after saving a provider.
// It sends ONE tiny completion with the client the services use (`providers/provider-client.mjs`: Anthropic Messages, OpenAI Responses, Google
// generateContent, a chat completion for an OpenAI-compatible service, `max_completion_tokens` where a model asks for it) and, when that worked or the model was not found, one request for the provider's list of models, so the
// person can pick from what it really serves. Fifteen seconds in all (`AbortSignal.timeout`, shared by both requests), no redirect followed, a
// response read for at most 256 KB (a model list for at most 2 MiB).
//
// The key is used for these requests and nowhere else: it is not stored, logged, audited or returned, and neither is any provider text: the
// answer is a status, a latency, the model ids the list returned and a sentence of ours. An address is judged by the connector policy
// (`checkConnectorUrl`: public https only, a name that resolves to public addresses only) and the connection is pinned to what was judged
// (`post`, `pinnedLookup`, which the client is given as its `fetch`), the way a connector test is; the three hosted kinds go to their own fixed host through the same pinned path.
//
// Bedrock has no key: a SAVED Bedrock provider is tried with the credentials the services sign with (`createBedrockTest`, `../../providers/bedrock-check.mjs`).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { checkBedrockModels } from "../../providers/bedrock-check.mjs";
import { createProviderClient } from "../../providers/provider-client.mjs";
import { BlockedTargetError, parseTarget } from "../websearch/url-guard.mjs";
import { checkConnectorUrl } from "./changes.mjs";
import { post } from "./connector-test.mjs";

export const MODEL_TEST_TIMEOUT_MS = 15_000;
export const MAX_ANSWER_BYTES = 256 * 1024;
export const MAX_LIST_BYTES = 2 * 1024 * 1024;
export const MAX_LISTED = 200;
const MAX_KEY = 4096;
const MAX_MODEL_ID = 200;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const CERTIFICATE_ERRORS = /^(CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|ERR_TLS_CERT|HOSTNAME_MISMATCH|ERR_SSL_)/;

/** The kinds a test call can reach with a key. The others have no key to test (Bedrock has its own test, Vertex uses the host's own access, the gateway and the ChatGPT plan are the installation's). */
export const TESTABLE_KINDS = ["anthropic", "openai", "google", "openai-compatible"];

const upFirst = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);
const text = (value) => (typeof value === "string" ? value : "");

const HOSTED = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  google: "https://generativelanguage.googleapis.com",
};

/** What a kind's list of models takes: the key's header, the request and how to read the answer. */
const PROTOCOLS = {
  anthropic: {
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    list: (base) => `${base}/v1/models?limit=100`,
    read: (json) => (Array.isArray(json?.data) ? json.data.map((m) => ({ id: text(m?.id), label: text(m?.display_name) })) : null),
    // The catalog reads every page (the list is paged by id): the address of the next one, or null.
    next: (base, json) => (json?.has_more === true && typeof json?.last_id === "string" && json.last_id !== "" ? `${base}/v1/models?limit=100&after_id=${encodeURIComponent(json.last_id)}` : null),
  },
  openai: {
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    list: (base) => `${base}/v1/models`,
    read: (json) => (Array.isArray(json?.data) ? json.data.map((m) => ({ id: text(m?.id) })) : null),
  },
  google: {
    headers: (key) => ({ "x-goog-api-key": key }),
    list: (base) => `${base}/v1beta/models?pageSize=200`,
    read: (json) =>
      Array.isArray(json?.models)
        ? json.models
            .filter((m) => !Array.isArray(m?.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent"))
            .map((m) => ({ id: text(m?.name).replace(/^models\//, ""), label: text(m?.displayName) }))
        : null,
    next: (base, json) => (typeof json?.nextPageToken === "string" && json.nextPageToken !== "" ? `${base}/v1beta/models?pageSize=200&pageToken=${encodeURIComponent(json.nextPageToken)}` : null),
  },
  "openai-compatible": {
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    list: (base) => `${base}/models`,
    read: (json) => (Array.isArray(json?.data) ? json.data.map((m) => ({ id: text(m?.id) })) : null),
  },
};

/** The code, and our sentence, for a provider's HTTP status. */
function failure(status) {
  if (status === 401 || status === 403) return { code: "auth", reason: "The provider refused the key" };
  if (status === 404) return { code: "not_found", reason: "The provider does not know that model, or that address" };
  if (status === 429) return { code: "rate_limited", reason: "The provider says there are too many requests, or no credit left" };
  if (status >= 500) return { code: "server", reason: `The provider had an error of its own (it replied ${status})` };
  return { code: "refused", reason: `The provider refused the request (it replied ${status})` };
}

/** The tokens a test asks for: a model of a compatible service may think before its first word. */
export const TEST_TOKENS = { anthropic: 1, openai: 16, google: 16, "openai-compatible": 512 };

const NOT_TESTABLE = {
  bedrock: "Amazon Bedrock has no key to type here: save the provider, then test it",
  vertex: "Google Vertex AI uses a service account, so there is no key to try from here",
  subscription: "A subscription is each person's own account, signed in under Accounts, so there is nothing to try from here",
};

/** The base address of a hosted kind or of a compatible service: no trailing slash. */
const baseOf = (kind, baseURL) => (kind === "openai-compatible" ? String(baseURL).replace(/\/+$/, "") : HOSTED[kind]);

/**
 * @param {{ resolveHost?: (host: string, options?: object) => Promise<Array<{address: string, family?: number}>>, transport?: Function, timeoutMs?: number, clock?: () => number }} [options]
 *   `transport` stands in for `https.request` in a test.
 * @returns {(input: { kind: string, baseURL?: string, model: string, key: string }) => Promise<{ ok: boolean, status?: number, latencyMs?: number, code?: string, reason?: string, models?: Array<{id: string, label?: string}>, modelsListed?: boolean, blocked?: boolean }>}
 *   `code` is what the head labels in the person's language; `reason` is the same in English, for a caller that has no label for it.
 */
export function createModelTest({ resolveHost = (host) => dnsLookup(host, { all: true }), transport = https.request, timeoutMs = MODEL_TEST_TIMEOUT_MS, clock = () => performance.now() } = {}) {
  return async function testModel({ kind, baseURL, model, key }) {
    if (!TESTABLE_KINDS.includes(kind)) return { ok: false, code: "not_testable", reason: NOT_TESTABLE[kind] ?? "This kind of provider cannot be tried from here" };
    if (typeof key !== "string" || key === "") return { ok: false, code: "no_key", reason: "No key is saved for this provider yet" };
    if (key.length > MAX_KEY || CONTROL.test(key)) return { ok: false, code: "bad_key", reason: "That key has a character a key cannot hold (a line break or a control character)" };
    if (typeof model !== "string" || model.trim() === "" || model.length > MAX_MODEL_ID || CONTROL.test(model)) return { ok: false, code: "no_model", reason: "Choose a model to try" };
    if (kind === "openai-compatible") {
      if (typeof baseURL !== "string" || baseURL === "") return { ok: false, code: "bad_url", reason: "That is not a web address", blocked: true };
      try {
        new URL(baseURL);
      } catch {
        return { ok: false, code: "bad_url", reason: "That is not a web address", blocked: true };
      }
      const refused = await checkConnectorUrl(baseURL, resolveHost);
      if (refused) return { ok: false, code: "blocked", reason: upFirst(refused), blocked: true };
    }

    const protocol = PROTOCOLS[kind];
    const base = baseOf(kind, baseURL);
    const signal = AbortSignal.timeout(timeoutMs);
    const call = (url, { payload, method, limit }) => post(parseTarget(url), { transport, resolver: resolveHost, signal, method, payload, limit, headers: { accept: "application/json", "user-agent": "vera-settings/1.0", ...(payload === undefined ? {} : { "content-type": "application/json" }), ...protocol.headers(key) } });

    // The services' client, on this test's own transport: the address judged and pinned, no redirect, the response bounded. What the provider answered is read here, never from the client's error,
    // which quotes the provider's text.
    let answer;
    let failed;
    const fetchImpl = async (url, init) => {
      try {
        const got = await post(parseTarget(url), { transport, resolver: resolveHost, signal, method: init.method, payload: init.body, limit: MAX_ANSWER_BYTES, headers: { accept: "application/json", "user-agent": "vera-settings/1.0", ...init.headers } });
        answer = got;
        return { ok: got.status >= 200 && got.status < 300, status: got.status, text: async () => got.body, json: async () => JSON.parse(got.body) };
      } catch (err) {
        failed = err;
        throw err;
      }
    };
    const client = createProviderClient({ provider: { id: "test", kind, credential: "key", ...(kind === "openai-compatible" ? { baseURL: base } : {}) }, readCredential: () => key, fetchImpl });

    try {
      const started = clock();
      try {
        await client.call({ model: kind === "google" ? model.replace(/^models\//, "") : model, messages: [{ role: "user", content: "ping" }], maxTokens: TEST_TOKENS[kind], timeoutMs });
      } catch (err) {
        // An answer that came back is judged by its status below, whatever the client made of its body; no answer at all is the transport's own error.
        if (failed || answer === undefined) throw failed ?? err;
      }
      const latencyMs = Math.round(clock() - started);
      const ok = answer.status >= 200 && answer.status < 300;
      const bad = ok ? null : answer.status >= 300 && answer.status < 400 ? { code: "refused", reason: "The address sends you to another address; use the service's own address for its API" } : failure(answer.status);
      // The list is worth asking for when the call worked, and when the model was not found (what it does serve is then the useful answer).
      let models;
      let modelsListed = false;
      if (ok || answer.status === 404) {
        try {
          const listed = await call(protocol.list(base), { method: "GET", limit: MAX_LIST_BYTES });
          if (listed.status >= 200 && listed.status < 300 && !listed.truncated) {
            const read = protocol.read(JSON.parse(listed.body));
            if (read !== null) {
              models = read.filter((m) => m.id !== "" && m.id.length <= MAX_MODEL_ID).slice(0, MAX_LISTED).map((m) => (m.label ? m : { id: m.id }));
              modelsListed = true;
            }
          }
        } catch {
          // A provider that will not list its models in time still answered: the list is a convenience.
        }
      }
      return { ok, status: answer.status, latencyMs, ...(bad ?? {}), ...(modelsListed ? { models } : {}), modelsListed };
    } catch (err) {
      if (err instanceof BlockedTargetError || err?.name === "BlockedTargetError") return { ok: false, code: "blocked", reason: upFirst(String(err.message)), blocked: true };
      if (signal.aborted || err?.name === "TimeoutError" || err?.name === "AbortError") return { ok: false, code: "timeout", reason: `The provider did not answer within ${Math.round(timeoutMs / 1000)} seconds` };
      if (CERTIFICATE_ERRORS.test(String(err?.code ?? ""))) return { ok: false, code: "certificate", reason: "The address answers, but its certificate is not one a browser would trust" };
      return { ok: false, code: "unreachable", reason: "Nothing answered at that address" };
    }
  };
}

/**
 * The test of a saved Bedrock provider: one call to each of `modelIds`, in the shape of `createModelTest`'s answer. `ok` when every model answered, else `code` and `reason` are the first
 * failure's; `checks` has each model's own outcome, `identity` who AWS says is calling.
 * @param {{ fetchImpl?: typeof fetch, aws?: object, timeoutMs?: number }} [options]
 */
export function createBedrockTest({ fetchImpl, aws = {}, timeoutMs = MODEL_TEST_TIMEOUT_MS } = {}) {
  return async function testBedrock({ provider, modelIds, dir }) {
    const { region, identity, models } = await checkBedrockModels({ provider, modelIds, fetchImpl, aws: { dir, ...aws }, timeoutMs });
    const bad = models.find((entry) => !entry.ok);
    const times = models.flatMap((entry) => (entry.latencyMs === undefined ? [] : [entry.latencyMs]));
    return { ok: !bad, ...(times.length ? { latencyMs: Math.max(...times) } : {}), ...(bad ? { code: bad.code, reason: bad.reason } : {}), region, ...(identity.arn ? { identity: identity.arn } : {}), checks: models };
  };
}

/** The most models the catalog keeps of one provider, and the most pages it reads to get them. */
export const MAX_CATALOG_MODELS = 500;
const MAX_PAGES = 10;

/**
 * The models a provider says it serves, with no completion (nothing is spent): the list request of the provider's own API,
 * every page of it (at most ten), under the same rules as the test call: the address judged by the connector policy and the connection
 * pinned to what was judged, no redirect, fifteen seconds in all, the key sent to that one host and never returned or kept.
 * @param {{ resolveHost?: Function, transport?: Function, timeoutMs?: number }} [options]
 * @returns {(input: { kind: string, baseURL?: string, key: string }) => Promise<{ ok: true, models: Array<{id: string, label?: string}> } | { ok: false, code: string, reason: string }>}
 */
export function createModelLister({ resolveHost = (host) => dnsLookup(host, { all: true }), transport = https.request, timeoutMs = MODEL_TEST_TIMEOUT_MS } = {}) {
  return async function listModels({ kind, baseURL, key }) {
    if (!TESTABLE_KINDS.includes(kind)) return { ok: false, code: "not_listable", reason: NOT_TESTABLE[kind] ?? "This kind of provider has no list to read from here" };
    if (typeof key !== "string" || key === "") return { ok: false, code: "no_key", reason: "No key is saved for this provider yet" };
    if (key.length > MAX_KEY || CONTROL.test(key)) return { ok: false, code: "bad_key", reason: "That key has a character a key cannot hold (a line break or a control character)" };
    if (kind === "openai-compatible") {
      try {
        new URL(baseURL);
      } catch {
        return { ok: false, code: "bad_url", reason: "That is not a web address" };
      }
      const refused = await checkConnectorUrl(baseURL, resolveHost);
      if (refused) return { ok: false, code: "blocked", reason: upFirst(refused) };
    }
    const protocol = PROTOCOLS[kind];
    const base = baseOf(kind, baseURL);
    const signal = AbortSignal.timeout(timeoutMs);
    const models = new Map();
    try {
      let url = protocol.list(base);
      for (let page = 0; url !== null && page < MAX_PAGES; page += 1) {
        const answer = await post(parseTarget(url), { transport, resolver: resolveHost, signal, method: "GET", limit: MAX_LIST_BYTES, headers: { accept: "application/json", "user-agent": "vera-settings/1.0", ...protocol.headers(key) } });
        if (answer.status < 200 || answer.status >= 300) {
          const bad = answer.status >= 300 && answer.status < 400 ? { code: "refused", reason: "The address sends you to another address; use the service's own address for its API" } : failure(answer.status);
          return { ok: false, ...bad };
        }
        if (answer.truncated) return { ok: false, code: "unreadable", reason: "The provider's list was too large to read" };
        let json;
        try {
          json = JSON.parse(answer.body);
        } catch {
          return { ok: false, code: "unreadable", reason: "The provider's list could not be read" };
        }
        const read = protocol.read(json);
        if (read === null) return { ok: false, code: "unreadable", reason: "The provider's list could not be read" };
        for (const m of read) if (m.id !== "" && m.id.length <= MAX_MODEL_ID && !CONTROL.test(m.id) && !models.has(m.id)) models.set(m.id, m.label ? { id: m.id, label: m.label.slice(0, 120) } : { id: m.id });
        url = protocol.next ? protocol.next(base, json) : null;
      }
    } catch (err) {
      if (err instanceof BlockedTargetError || err?.name === "BlockedTargetError") return { ok: false, code: "blocked", reason: upFirst(String(err.message)) };
      if (signal.aborted || err?.name === "TimeoutError" || err?.name === "AbortError") return { ok: false, code: "timeout", reason: `The provider did not answer within ${Math.round(timeoutMs / 1000)} seconds` };
      if (CERTIFICATE_ERRORS.test(String(err?.code ?? ""))) return { ok: false, code: "certificate", reason: "The address answers, but its certificate is not one a browser would trust" };
      return { ok: false, code: "unreachable", reason: "Nothing answered at that address" };
    }
    return { ok: true, models: [...models.values()].slice(0, MAX_CATALOG_MODELS) };
  };
}

/**
 * The last test of each provider, kept in a file of the service's own scratch folder so the Models area can say "passed 5 minutes ago"
 * after a reload: `{ [providerId]: { at, ok, code?, latencyMs?, models? } }`. Nothing a provider said is kept, only our own summary.
 * @param {{ file: string, now?: () => Date }} options
 */
export function openTestLog({ file, now = () => new Date() }) {
  const load = () => {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  return {
    /** The records of the providers in `ids` only: a provider taken out of the configuration leaves no stale test behind. */
    read(ids) {
      const all = load();
      return Object.fromEntries(ids.filter((id) => Object.hasOwn(all, id)).map((id) => [id, all[id]]));
    },
    /** Keeps the outcome of a test of `id` (the answer of `createModelTest`, minus anything but our own summary). */
    record(id, answer) {
      const all = load();
      all[id] = { at: now().toISOString(), ok: answer.ok === true, ...(answer.ok ? {} : { code: answer.code }), ...(answer.latencyMs === undefined ? {} : { latencyMs: answer.latencyMs }), ...(Array.isArray(answer.models) ? { models: answer.models.length } : {}) };
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
      renameSync(tmp, file);
    },
  };
}
