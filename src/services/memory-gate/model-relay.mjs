// How the compose install's Hindsight reaches a model. Hindsight runs on its own bridge, where the host's loopback (the subscription proxy's only address) is not, and it holds
// no account. This is the part between them, a host service (the memory gate's process, which shares the host's network namespace, so it reaches the proxy's loopback) that
// listens on a Unix socket, which the `hindsight-relay` service forwards a port of Hindsight's bridge to (no packet from the bridge to the host's own address, which a host
// firewall drops). It serves two kinds of call, only with Hindsight's own key:
//
//   a person's archive    Hindsight's request extension (`vera_memory_payer.py`) asks `POST /v1/payer` whose archive `bank` is and what to do, and sends the call here in the
//                         dialect of the answer, naming the bank in `x-vera-bank`. The relay settles the same question again (`payer.mjs`) and sends the call on that person's
//                         account or key: their plan's account at the proxy, or their provider's API with its key. Their row is in the ledger.
//   the installation's    a call with no bank (the group's archive, a bank that is nobody's), when Hindsight's own model is reached through here: a memory model on a plan, spent
//                         with the accounts given to the memory role (`service:memory`, Settings, Models and accounts), or on Bedrock, signed with the short-lived credentials the
//                         secrets broker keeps for the provider (or the host's instance role; `bedrock-invoke.mjs`). A memory model on a key is Hindsight's own to call.
//
//   Hindsight --(its own key, a bare model id)--> relay --(the proxy's client key, model `<prefix>/<model id>`)--> subscription proxy
//
// Hindsight holds neither the proxy's client key nor a prefix nor another provider's key, and cannot name another account or model: the model is the one settled here, whatever
// the request names. When an account answers with a limit or a signed-out error the next one is tried, as the provider client does; when none answers, the work is held
// (`holdFor`), since Hindsight drops for good what such a refusal reaches it. Nothing of the proxy's management API is
// served. The `x-vera-*` headers stay here: only the headers a model reads are forwarded.
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createHash, timingSafeEqual } from "node:crypto";
import { JobWaitingError } from "../../providers/person-jobs.mjs";
import { ANTHROPIC_API_URL, GOOGLE_API_URL, keyRefusalOf, OPENAI_API_URL, ProviderCallError } from "../../providers/provider-client.mjs";
import { ServiceUnavailableError } from "../../providers/service-subscription.mjs";
import { formatOf } from "./payer.mjs";
import { listenOnSocket } from "./socket-listener.mjs";

/** The paths each plan is served on: what Hindsight's Anthropic and OpenAI clients call. */
export const RELAY_PATHS = {
  claude: ["/v1/messages"],
  codex: ["/v1/chat/completions", "/v1/responses"],
  bedrock: ["/v1/messages"],
};

/** The path a person's call arrives on, by the dialect settled for them. A ChatGPT plan also takes Responses. */
const FORMAT_PATHS = { anthropic: ["/v1/messages"], openai: ["/v1/chat/completions"] };
const MODEL_PATHS = ["/v1/messages", "/v1/chat/completions", "/v1/responses"];
/** Where Hindsight's extension asks whose archive a call is for. */
export const PAYER_PATH = "/v1/payer";
/** When work that waits is looked at again: at the reset where one is known, soon after a part that did not answer, else in a quarter of an hour (an account may be given any time). */
const RETRY_UNANSWERED_MS = 60_000;
const RETRY_WAITING_MS = 15 * 60_000;
const UNANSWERED = ["head_unavailable", "settings_unavailable", "proxy_unreachable"];

/** The answers that are about the request itself, which Hindsight is given as they are. */
const REQUEST_FAULTS = [400, 413, 422];
/** Words that make one of those about the account all the same. */
const ACCOUNT_WORDS = /invalid[_ ]grant|credit balance|insufficient[_ ](quota|balance)/i;
/** Who the installation's own calls are held for, beside people's ids. */
const INSTALLATION = "installation";

/**
 * How long work waits after an account or its provider answered `status` with `words`, or null where the request itself is at fault. Hindsight
 * drops for good what reaches it as a 401 or 403, and after three tries anything else, a limit and an outage included.
 */
export function holdFor(status, words, retryAfter) {
  if (REQUEST_FAULTS.includes(status) && !ACCOUNT_WORDS.test(words)) return null;
  if (status === 429) {
    const seconds = Number(retryAfter) || Number(/"reset_seconds"\s*:\s*(\d+)/.exec(words)?.[1]);
    return seconds > 0 ? Math.max(seconds * 1000, RETRY_UNANSWERED_MS) : RETRY_WAITING_MS;
  }
  return status >= 500 ? RETRY_UNANSWERED_MS : RETRY_WAITING_MS;
}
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

/** One POST of `json` to `url` with the headers a model reads. Resolves with the response, unread. */
function post({ url, auth, headers, json }) {
  const body = Buffer.from(JSON.stringify(json));
  const out = { "content-type": "application/json", "content-length": String(body.length), ...auth };
  for (const name of ["accept", "anthropic-version", "anthropic-beta"]) if (headers[name]) out[name] = headers[name];
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, { method: "POST", headers: out }, resolve);
    req.on("error", reject);
    req.end(body);
  });
}

/** The smallest request on `path` that shows whether what a held call used answers again. */
const smallest = (path, model) => (path === "/v1/responses" ? { model, input: "ok", max_output_tokens: 16 } : { model, max_tokens: 1, messages: [{ role: "user", content: "ok" }] });

/** One try of `send`: null when it answered, or says the request is at fault, else how long to wait. */
async function tried(send) {
  try {
    const answer = await send();
    if (answer.statusCode < 400) {
      answer.resume();
      return null;
    }
    return holdFor(answer.statusCode, await wordsOf(answer), answer.headers["retry-after"]);
  } catch {
    return RETRY_UNANSWERED_MS;
  }
}

/** A refusal's text. */
async function wordsOf(answer) {
  let text = "";
  for await (const chunk of answer) {
    text += chunk;
    if (text.length > MAX_BODY) break;
  }
  return text;
}

/** Where a provider paid with a key is called, and how it takes the key. `base` is each one's own API unless the provider names another. */
function keyEndpoint(provider, key) {
  const base = (fallback) => String(provider.baseURL ?? fallback).replace(/\/+$/, "");
  const bearer = { authorization: `Bearer ${key}` };
  switch (provider.kind) {
    case "anthropic": return { url: `${base(ANTHROPIC_API_URL)}/v1/messages`, auth: { "x-api-key": key } };
    case "openai": return { url: `${base(OPENAI_API_URL)}/v1/chat/completions`, auth: bearer };
    // Google's own OpenAI-compatible endpoint: Hindsight's Gemini client takes no other address.
    case "google": return { url: `${base(GOOGLE_API_URL)}/v1beta/openai/chat/completions`, auth: bearer };
    default: return { url: `${base()}/chat/completions`, auth: bearer };
  }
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

/** Reads a copy of an answer as it is passed on, and counts the call when it has ended well. */
function counted(answer, record, row) {
  if (answer.statusCode >= 300) return;
  const chunks = [];
  let size = 0;
  answer.on("data", (chunk) => {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  });
  answer.on("end", () => {
    const usage = usageOf(Buffer.concat(chunks).toString("utf8"));
    if (usage) void record({ ...row, usage });
  });
}

/** Hindsight's call as the relay answers it from Bedrock: the status and body of Bedrock's answer (an error in Anthropic's shape), the way the proxy's are passed on. */
async function answerFromBedrock(res, { bedrock, json, headers, record, row, hold }) {
  // Hindsight's Anthropic provider asks for a whole message (`messages.create` with no `stream`, Hindsight 1.2.1); a stream would need Bedrock's event stream decoded and is refused rather than answered with a whole body.
  if (json.stream === true) return sendError(res, 400, "memory model relay: the memory model on Bedrock is asked for whole messages, not a stream", "invalid_request_error");
  const { status, json: answer, retryAfter } = await bedrock({ body: json, headers });
  const held = status >= 400 ? holdFor(status, JSON.stringify(answer), retryAfter) : null;
  // Bedrock's answer is the relay's own words about it (`bedrock-invoke.mjs`), with no key in them: they stay, so the log says why.
  if (held !== null) {
    return hold(held, async () => {
      const again = await bedrock({ body: smallest("/v1/messages", json.model), headers });
      return again.status < 400 ? null : holdFor(again.status, JSON.stringify(again.json), again.retryAfter);
    }, answer.error?.message);
  }
  const usage = status < 300 ? usageOf(JSON.stringify(answer)) : null;
  if (usage) void record({ ...row, usage });
  res.writeHead(status, { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) });
  res.end(JSON.stringify(answer));
}

/** Passes an answer on to Hindsight as it comes, and counts it. */
function passOn(res, answer, record, row) {
  const forwarded = {};
  for (const name of ["content-type", "cache-control", "retry-after", "request-id"]) if (answer.headers[name]) forwarded[name] = answer.headers[name];
  res.writeHead(answer.statusCode, forwarded);
  counted(answer, record, row);
  answer.pipe(res);
}

/** Sends the call with each of `list`'s accounts in turn until one answers; where none does for a reason of its own, the work is held. */
async function answerFromPlan(res, { proxyUrl, service, clientKey, list, again = async () => ({ list, clientKey }), path, headers, json, record, row, hold }) {
  const send = (key, prefix, body) => post({ url: `${proxyUrl}${path}`, auth: service === "claude" ? { "x-api-key": key } : { authorization: `Bearer ${key}` }, headers, json: { ...body, model: `${prefix}/${json.model}` } });
  /** Whether one of the accounts answers by now, on a call of one token. */
  const probe = async () => {
    let waits = RETRY_WAITING_MS;
    try {
      const fresh = await again();
      for (const { prefix } of fresh.list) {
        waits = await tried(() => send(fresh.clientKey, prefix, smallest(path, json.model)));
        if (waits === null) return null;
      }
    } catch (err) {
      if (!(err instanceof ServiceUnavailableError)) throw err;
    }
    return waits;
  };
  let held = null;
  for (const { id, prefix } of list) {
    let answer;
    try {
      answer = await send(clientKey, prefix, json);
    } catch {
      return hold(RETRY_UNANSWERED_MS, probe);
    }
    if (answer.statusCode < 400) return passOn(res, answer, record, { ...row, accountId: id });
    const words = await wordsOf(answer);
    held = holdFor(answer.statusCode, words, answer.headers["retry-after"]);
    if (held === null) {
      res.writeHead(answer.statusCode, { "content-type": answer.headers["content-type"] ?? "application/json" });
      return res.end(words);
    }
  }
  return hold(held ?? RETRY_WAITING_MS, probe);
}

/**
 * The relay's request handler, over what it needs from the install, so a test needs no tenant on disk.
 *
 * @param {object} deps
 * @param {"claude" | "codex" | "bedrock" | null} [deps.plan] - how the installation's memory model is reached through here; null where Hindsight calls it itself (a key).
 * @param {string} deps.key - the key Hindsight presents (its own, the `HINDSIGHT_API_KEY` credential).
 * @param {() => string} [deps.apiKey] - the proxy's client key (the installation's plan).
 * @param {() => Promise<Array<{ id: string, prefix: string }>>} [deps.accounts] - the accounts given to the memory role, in the order to try them; throws `ServiceUnavailableError` when none is.
 * @param {string} [deps.proxyUrl] - the subscription proxy (the installation's plan).
 * @param {(request: { body: object, headers: object }) => Promise<{ status: number, json: object, retryAfter?: string }>} [deps.bedrock] - Bedrock's answer to one Messages call of the installation's (`createBedrockMessages`).
 * @param {ReturnType<typeof import("./payer.mjs").createMemoryPayer>} [deps.payer] - who pays for a person's archive.
 * @param {(provider: object) => string} [deps.readKey] - a provider's API key.
 * @param {(provider: object, modelId: string) => Function} [deps.bedrockFor] - `bedrock` for a model on a person's Bedrock provider.
 * @param {(call: { model: string, accountId?: string, usage: object, userId?: string, provider?: object, ownKey?: true }) => Promise<void>} [deps.record] - counts one answered call in the ledger;
 *   `userId` and `provider` are a person's call, absent on the installation's.
 * @param {() => number} [deps.now]
 */
export function createRelayHandler({ plan = null, key, apiKey, accounts, proxyUrl, bedrock, payer = null, readKey, bedrockFor, record = async () => {}, now = Date.now }) {
  /**
   * Whose work waits after their account or key stopped answering: `{ until, probe }`. Past `until` the relay tries it itself before Hindsight
   * is told to go on, so an account that is still out costs the work none of Hindsight's tries.
   */
  const holds = new Map();
  const isHeld = (who) => holds.get(who)?.until > now();
  const WAITS_ON_ACCOUNT = "memory model relay: the account that pays is not answering, the work waits";
  /** What answers a call that is now held: Hindsight tries it again, asks who pays, and is told to wait. */
  const holding = (res, who) => (ms, probe, said = WAITS_ON_ACCOUNT) => {
    holds.set(who, { until: now() + ms, probe });
    return sendError(res, 503, said, "overloaded_error");
  };

  /** Throws the wait of work whose account is held, or, on the installation's plan, has no account that works. */
  async function assertAnswering(who) {
    if (who === INSTALLATION && (plan === "claude" || plan === "codex")) {
      try {
        await accounts();
      } catch (err) {
        if (!(err instanceof ServiceUnavailableError)) throw err;
        throw new JobWaitingError(err.code === "proxy_down" ? "proxy_unreachable" : "account_unavailable");
      }
    }
    const held = holds.get(who);
    if (held === undefined) return;
    if (held.until <= now()) {
      // Held again while it is tried, so calls arriving together try it once.
      held.until = now() + RETRY_UNANSWERED_MS;
      const ms = await held.probe();
      if (ms === null) {
        holds.delete(who);
        return;
      }
      held.until = now() + ms;
    }
    throw new JobWaitingError("account_unavailable", { resetsAt: new Date(held.until).toISOString() });
  }

  /** What the extension is told to do with a call on `bank`. */
  async function payerOf(bank, background) {
    try {
      const settled = await payer.settle(bank, { background });
      await assertAnswering(settled.installation ? INSTALLATION : settled.userId);
      return settled.installation ? { payer: "installation" } : { payer: "person", format: formatOf(settled.provider), model: settled.modelId };
    } catch (err) {
      if (!(err instanceof JobWaitingError)) throw err;
      const reset = Date.parse(err.resetsAt ?? "");
      const soonest = now() + (UNANSWERED.includes(err.reason) ? RETRY_UNANSWERED_MS : RETRY_WAITING_MS);
      return { payer: "wait", retryAt: new Date(reset > now() ? reset : soonest).toISOString(), reason: err.message };
    }
  }

  /** A call of Hindsight's on a person's archive: on what is theirs now, never on anything else. */
  async function answerPerson(req, res, path, json) {
    let settled;
    try {
      settled = await payer.settle(decodeURIComponent(req.headers["x-vera-bank"]), { background: req.headers["x-vera-background"] === "1" });
    } catch (err) {
      if (err instanceof JobWaitingError) return sendError(res, 503, `memory model relay: ${err.message}`, "overloaded_error");
      throw err;
    }
    const format = settled.installation ? null : formatOf(settled.provider);
    // What Hindsight was told to speak is not what is theirs any more (an account or a choice changed meanwhile): its next attempt asks again.
    if (format === null || !(FORMAT_PATHS[format].includes(path) || (settled.provider.service === "codex" && path === "/v1/responses"))) {
      return sendError(res, 503, "memory model relay: who pays for this archive changed while the call was on its way", "overloaded_error");
    }
    const { provider, modelId, userId } = settled;
    if (isHeld(userId)) return sendError(res, 503, WAITS_ON_ACCOUNT, "overloaded_error");
    const hold = holding(res, userId);
    const row = { model: modelId, userId, provider };
    const call = { ...json, model: modelId };
    if (provider.kind === "subscription") {
      return answerFromPlan(res, { proxyUrl: settled.subscription.url, service: provider.service, clientKey: settled.subscription.apiKey(), list: settled.accounts, again: async () => ({ list: settled.accounts, clientKey: settled.subscription.apiKey() }), path, headers: req.headers, json: call, record, row, hold });
    }
    if (provider.kind === "bedrock") return answerFromBedrock(res, { bedrock: bedrockFor(provider, modelId), json: call, headers: req.headers, record, row, hold });
    let personKey;
    try {
      personKey = settled.ownKey ? await settled.ownKey() : null;
    } catch (err) {
      if (err instanceof JobWaitingError) return sendError(res, 503, `memory model relay: ${err.message}`, "overloaded_error");
      throw err;
    }
    const { url, auth } = keyEndpoint(provider, personKey ?? readKey(provider));
    const probe = () => tried(() => post({ url, auth, headers: req.headers, json: smallest(path, modelId) }));
    let answer;
    try {
      answer = await post({ url, auth, headers: req.headers, json: call });
    } catch {
      return hold(RETRY_UNANSWERED_MS, probe);
    }
    // A refusal of the person's own key may repeat part of it: its words are read for their kind and stop here.
    if (personKey !== null && answer.statusCode >= 400) {
      const words = await wordsOf(answer);
      const reason = keyRefusalOf(new ProviderCallError(provider, words, answer.statusCode));
      if (reason === null) {
        const held = holdFor(answer.statusCode, words, answer.headers["retry-after"]);
        return held === null ? sendError(res, answer.statusCode, `memory model relay: the provider refused the call on the person's own API key`, "api_error") : hold(held, probe);
      }
      // Hindsight drops for good what a 401 or 403 reaches it, and a 402 after three tries: it is told to try again, and then, asked who pays, that the work waits.
      await payer.refused(settled, personKey, reason);
      return sendError(res, 503, "memory model relay: the person's own API key was refused, the work waits", "overloaded_error");
    }
    if (answer.statusCode >= 400) {
      const held = holdFor(answer.statusCode, await wordsOf(answer), answer.headers["retry-after"]);
      return held === null ? sendError(res, answer.statusCode, `memory model relay: the provider "${provider.id}" refused the request`, "invalid_request_error") : hold(held, probe);
    }
    // What their own key paid is theirs in the ledger, not the installation's.
    return passOn(res, answer, record, personKey === null ? row : { ...row, ownKey: true });
  }

  return async function handle(req, res) {
    const path = new URL(req.url, "http://relay.invalid").pathname;
    const personal = req.headers["x-vera-bank"] !== undefined;
    const served = path === PAYER_PATH ? payer !== null : personal ? payer !== null && MODEL_PATHS.includes(path) : plan !== null && RELAY_PATHS[plan].includes(path);
    if (req.method !== "POST" || !served) return sendError(res, 404, "memory model relay: nothing at this path", "not_found_error");
    if (!sameSecret(presentedKey(req.headers), key)) return sendError(res, 401, "memory model relay: a wrong or missing key", "authentication_error");
    let json;
    try {
      json = JSON.parse((await readBody(req)).toString("utf8"));
    } catch (err) {
      return sendError(res, err.status ?? 400, err.status === 413 ? err.message : "memory model relay: the body is not JSON", "invalid_request_error");
    }
    if (path === PAYER_PATH) {
      if (typeof json?.bank !== "string" || json.bank === "") return sendError(res, 400, "memory model relay: the question names no archive", "invalid_request_error");
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(await payerOf(json.bank, json.background === true)));
    }
    if (!json || typeof json !== "object" || typeof json.model !== "string" || json.model === "") return sendError(res, 400, "memory model relay: the request names no model", "invalid_request_error");
    if (personal) return answerPerson(req, res, path, json);
    if (isHeld(INSTALLATION)) return sendError(res, 503, WAITS_ON_ACCOUNT, "overloaded_error");
    const hold = holding(res, INSTALLATION);
    if (plan === "bedrock") return answerFromBedrock(res, { bedrock, json, headers: req.headers, record, row: { model: json.model }, hold });
    let list;
    let client;
    try {
      client = apiKey();
      list = await accounts();
    } catch (err) {
      if (err instanceof ServiceUnavailableError) return sendError(res, 503, err.message, "overloaded_error");
      throw err;
    }
    return answerFromPlan(res, { proxyUrl, service: plan, clientKey: client, list, again: async () => ({ list: await accounts(), clientKey: apiKey() }), path, headers: req.headers, json, record, row: { model: json.model }, hold });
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
