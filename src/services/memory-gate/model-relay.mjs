// How the compose install's Hindsight spends a plan. Hindsight runs on its own bridge, where the host's loopback (the subscription proxy's only address) is not,
// and a plan's accounts are given to a holder: the memory role is one (`service:memory`, Settings, Models and accounts). This is the
// part between them, a host service (the memory gate's process, which shares the host's network namespace, so it reaches the proxy's loopback) that listens on a Unix socket,
// which the `hindsight-relay` service forwards a port of Hindsight's bridge to (no packet from the bridge to the host's own address, which a host firewall drops):
//
//   Hindsight --(its own key, model `claude-haiku-5-5`)--> relay --(the proxy's client key, model `<prefix>/claude-haiku-5-5`)--> subscription proxy
//
// The relay is what makes the account the memory role's and nobody else's: it asks the proxy which accounts name `service:memory` (`createServiceSubscription`), puts the first
// one's prefix on the model and, when that account answers with a limit or a signed-out error, the next one's, as the provider client does. Hindsight holds neither the proxy's
// client key nor a prefix, so an account given to or taken from the role takes effect on the next request with no restart, and Hindsight cannot name another account. It
// serves one path set (the plan's own: Messages for Claude, Chat Completions and Responses for ChatGPT), only with Hindsight's own key, and nothing of the proxy's
// management API.
//
// The same socket serves a memory model on Bedrock (LOR-1478): Hindsight speaks Anthropic Messages as for a Claude plan, and the relay hands each call to `createBedrockMessages`
// (`src/providers/bedrock-invoke.mjs`), which signs an InvokeModel request with the short-lived credentials the secrets broker keeps for the provider (or the host's instance role) and
// answers in Anthropic's shape:
//
//   Hindsight --(its own key)--> relay --(SigV4, the broker's short-lived credentials, the memory model's id)--> bedrock-runtime
//
// Hindsight holds no AWS variable and cannot name another model: the relay's model is the memory role's.
//
// Every answered call is counted (`record`) with what the answer says it used and the account that answered. The relay cannot tell whose
// archive a call serves, so it names no person.
import { createServer, request as httpRequest } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { ServiceUnavailableError } from "../../providers/service-subscription.mjs";
import { listenOnSocket } from "./socket-listener.mjs";

/** The paths each plan is served on: what Hindsight's Anthropic and OpenAI clients call. */
export const RELAY_PATHS = {
  claude: ["/v1/messages"],
  codex: ["/v1/chat/completions", "/v1/responses"],
  bedrock: ["/v1/messages"],
};

/** What an account answering with one of these is passed over for the next one (a window used up, a signed-out account). */
const NEXT_ACCOUNT_STATUSES = [401, 403, 429];
const MAX_BODY = 10 * 1024 * 1024;

const digest = (value) => createHash("sha256").update(String(value)).digest();
const sameSecret = (presented, expected) => timingSafeEqual(digest(presented), digest(expected));

/** The key a caller presented: Anthropic's SDK sends `x-api-key`, OpenAI's a bearer. */
function presentedKey(headers) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? "");
  return bearer ? bearer[1] : String(headers["x-api-key"] ?? "");
}

function sendError(res, status, message, type = "api_error") {
  // Both SDKs read `error.message`; Anthropic's also reads the top-level `type`.
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("the request is too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** One try of the request at the proxy, as `prefix`. Resolves with the proxy's response, unread. */
function tryProxy({ proxyUrl, plan, apiKey, path, headers, json, prefix }) {
  const body = Buffer.from(JSON.stringify({ ...json, model: `${prefix}/${json.model}` }));
  const out = { "content-type": "application/json", "content-length": String(body.length) };
  for (const name of ["accept", "anthropic-version", "anthropic-beta"]) if (headers[name]) out[name] = headers[name];
  if (plan === "claude") out["x-api-key"] = apiKey;
  else out.authorization = `Bearer ${apiKey}`;
  const target = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: target.hostname, port: target.port, path, method: "POST", headers: out }, resolve);
    req.on("error", reject);
    req.end(body);
  });
}

const USAGE_FIELDS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "prompt_tokens", "completion_tokens"];

/**
 * The tokens an answer of the model says it used, as a ledger row counts them, or null when it says none. A whole answer says them in its
 * `usage`; a streamed one in its events, where a later count replaces an earlier one. OpenAI counts what the cache read inside its input,
 * Anthropic beside it.
 */
export function usageOf(body) {
  const said = [];
  try {
    said.push(JSON.parse(body).usage);
  } catch {
    for (const line of body.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        const event = JSON.parse(line.slice(5));
        said.push(event.usage, event.message?.usage, event.response?.usage);
      } catch {
        // `[DONE]` and a line cut by the size limit say nothing.
      }
    }
  }
  const usage = {};
  let cached = 0;
  for (const part of said) {
    if (!part) continue;
    for (const field of USAGE_FIELDS) if (Number.isFinite(part[field])) usage[field] = Math.max(usage[field] ?? 0, part[field]);
    cached = Math.max(cached, part.prompt_tokens_details?.cached_tokens ?? part.input_tokens_details?.cached_tokens ?? 0);
  }
  if (Object.keys(usage).length === 0) return null;
  const input = usage.input_tokens ?? usage.prompt_tokens ?? 0;
  return {
    inputTokens: input - cached,
    outputTokens: usage.output_tokens ?? usage.completion_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? cached,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

/** Reads a copy of a proxy answer as it is passed on, and counts the call when it has ended well. */
function counted(answer, record, model, accountId) {
  if (answer.statusCode >= 300) return;
  const chunks = [];
  let size = 0;
  answer.on("data", (chunk) => {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  });
  answer.on("end", () => {
    const usage = usageOf(Buffer.concat(chunks).toString("utf8"));
    if (usage) void record({ model, accountId, usage });
  });
}

/** Hindsight's call as the relay answers it from Bedrock: the status and body of Bedrock's answer (an error in Anthropic's shape), the way the proxy's are passed on. */
function sendBedrockAnswer(res, { status, json, retryAfter }) {
  res.writeHead(status, { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) });
  res.end(JSON.stringify(json));
}

/**
 * The relay's request handler, over what it needs from the install, so a test needs no tenant on disk.
 *
 * @param {object} deps
 * @param {"claude" | "codex" | "bedrock"} deps.plan - the plan of the memory model's provider, or `bedrock` when the memory model is on a `bedrock` provider.
 * @param {string} deps.key - the key Hindsight presents (its own, the `HINDSIGHT_API_KEY` credential).
 * @param {() => string} [deps.apiKey] - the proxy's client key (a plan).
 * @param {() => Promise<Array<{ id: string, prefix: string }>>} [deps.accounts] - the accounts given to the memory role, in the order to try them; throws `ServiceUnavailableError` when none is (a plan).
 * @param {string} [deps.proxyUrl] - the subscription proxy (a plan).
 * @param {(request: { body: object, headers: object }) => Promise<{ status: number, json: object, retryAfter?: string }>} [deps.bedrock] - Bedrock's answer to one Messages call (`createBedrockMessages`).
 * @param {(call: { model: string, accountId?: string, usage: object }) => Promise<void>} [deps.record] - counts one answered call in the ledger.
 */
export function createRelayHandler({ plan, key, apiKey, accounts, proxyUrl, bedrock, record = async () => {} }) {
  return async function handle(req, res) {
    const path = new URL(req.url, "http://relay.invalid").pathname;
    if (req.method !== "POST" || !RELAY_PATHS[plan].includes(path)) return sendError(res, 404, "memory model relay: nothing at this path", "not_found_error");
    if (!sameSecret(presentedKey(req.headers), key)) return sendError(res, 401, "memory model relay: a wrong or missing key", "authentication_error");
    let json;
    try {
      json = JSON.parse((await readBody(req)).toString("utf8"));
    } catch (err) {
      return sendError(res, err.status ?? 400, err.status === 413 ? err.message : "memory model relay: the body is not JSON", "invalid_request_error");
    }
    if (!json || typeof json !== "object" || typeof json.model !== "string" || json.model === "") return sendError(res, 400, "memory model relay: the request names no model", "invalid_request_error");
    if (plan === "bedrock") {
      // Hindsight's Anthropic provider asks for a whole message (`messages.create` with no `stream`, Hindsight 1.2.1); a stream would need Bedrock's event stream decoded and is refused rather than answered with a whole body.
      if (json.stream === true) return sendError(res, 400, "memory model relay: the memory model on Bedrock is asked for whole messages, not a stream", "invalid_request_error");
      const answer = await bedrock({ body: json, headers: req.headers });
      const usage = answer.status < 300 ? usageOf(JSON.stringify(answer.json)) : null;
      if (usage) void record({ model: json.model, usage });
      return sendBedrockAnswer(res, answer);
    }
    let list;
    let client;
    try {
      client = apiKey();
      list = await accounts();
    } catch (err) {
      if (err instanceof ServiceUnavailableError) return sendError(res, 503, err.message, "overloaded_error");
      throw err;
    }
    let answer = null;
    let paid;
    for (const [index, { id, prefix }] of list.entries()) {
      paid = id;
      try {
        answer = await tryProxy({ proxyUrl, plan, apiKey: client, path, headers: req.headers, json, prefix });
      } catch {
        return sendError(res, 502, "memory model relay: the subscription proxy did not answer", "api_error");
      }
      if (!NEXT_ACCOUNT_STATUSES.includes(answer.statusCode) || index === list.length - 1) break;
      answer.resume();
    }
    const forwarded = {};
    for (const name of ["content-type", "cache-control", "retry-after", "request-id"]) if (answer.headers[name]) forwarded[name] = answer.headers[name];
    res.writeHead(answer.statusCode, forwarded);
    counted(answer, record, json.model, paid);
    answer.pipe(res);
  };
}

/**
 * Starts the relay on the Unix socket `path` (the memory directory's `model-relay.sock`). Resolves with `{ close }` once it accepts connections, rejects when the socket
 * cannot be made.
 */
export function startModelRelay({ path, ...deps }) {
  const handle = createRelayHandler(deps);
  return listenOnSocket({
    path,
    create: () => createServer((req, res) => {
      handle(req, res).catch(() => {
        if (res.headersSent) return res.destroy();
        sendError(res, 500, "memory model relay: internal error");
      });
    }),
  });
}
