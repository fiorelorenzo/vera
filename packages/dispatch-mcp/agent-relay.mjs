// How a coding agent in a container spends the person's accounts of the subscription pool (LOR-811). The agents run on their own bridge, where the host's loopback (the
// subscription proxy's only address) is not, and a plan's accounts are given to people, never to a process: the agent's person is the run's, and what an agent presents here
// is a per-run token, nothing else.
//
//   agent (Claude Code, Codex, omp) --(the run's token, model `claude-opus-5-5`)--> relay --(the proxy's client key, model `<prefix>/claude-opus-5-5`)--> subscription proxy
//
// The relay serves the paths of the plans' own wires and nothing of the proxy's management API: Anthropic Messages for the Claude plan (`/v1/messages`, `/v1/messages/count_tokens`),
// OpenAI Responses and Chat Completions for the ChatGPT plan, each streamed through untouched. Per request it
//   1. finds the run's person from the token (`relay-tokens.mjs`): a token that is unknown, expired or revoked is a 401 before anything else happens;
//   2. asks the Settings service which accounts that person may spend on the path's plan, AS that person (`pool-route.mjs`: the signed identity, audience `settings`): the one
//      place that decides which accounts and in which order, including the person's choice to stay on one account;
//   3. puts the first account's prefix in front of the model and sends the request to the proxy with the proxy's client key; when that account answers 401, 403 or 429 (a window
//      used up, a signed-out account) it tries the next, exactly as the head and the memory relay do, and when none is left answers with what the last one said.
// The container never holds the proxy's key, a prefix or another person's account, and an account given or taken away applies to the agent's next request with no restart.
// Nothing else of the request changes: its body is the agent's own with the model renamed (a web search tool, thinking, a tool list reach the proxy as they were sent), and
// the answer is piped back byte for byte, so a stream is a stream.
import { createServer, request as httpRequest } from "node:http";
import * as zlib from "node:zlib";
import { listenOnSocket } from "@assistant/memory/socket-listener.mjs";
import { PLAN_NAME, PoolRouteError, unavailableSentence } from "./pool-route.mjs";

/** The paths each plan is served on: what each agent's client calls. */
export const RELAY_PATHS = {
  claude: ["/v1/messages", "/v1/messages/count_tokens"],
  codex: ["/v1/responses", "/v1/chat/completions"],
};

/** What an account answering with one of these is passed over for the next one (a window used up, a signed-out account). */
export const NEXT_ACCOUNT_STATUSES = [401, 403, 429];
/** A request with a long context and a few screenshots; larger than the memory relay's, which only ever carries extraction prompts. */
const MAX_BODY = 64 * 1024 * 1024;

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);
/** What is the relay's to set, never the agent's to pass on: its own token (in any of the places a client puts a key), an identity header (the relay's to sign, for Settings alone), the address it was sent to, and the body's framing. */
const NOT_FORWARDED = new Set(["host", "authorization", "x-api-key", "api-key", "x-assistant-identity", "content-length", "content-encoding", "cookie", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", ...HOP_BY_HOP]);

/** The key an agent presented: Claude Code sends a bearer for an auth token and `x-api-key` for an API key, OpenAI's clients a bearer, omp both. */
function presentedKey(headers) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? "");
  return bearer ? bearer[1] : String(headers["x-api-key"] ?? "");
}

function sendError(res, status, message, type = "api_error") {
  // Anthropic's clients read `error.message` and the top-level `type`; OpenAI's read `error.message`.
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/** The encodings a client may compress a request with. */
const DECODERS = {
  gzip: zlib.gunzipSync,
  "x-gzip": zlib.gunzipSync,
  deflate: zlib.inflateSync,
  br: zlib.brotliDecompressSync,
  zstd: zlib.zstdDecompressSync,
};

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

/** The body as the agent meant it: a compressed one (a client may compress what it sends to a gateway) is decoded, since the model inside it is what the relay renames. */
function decodeBody(body, encoding) {
  const names = String(encoding ?? "").split(",").map((name) => name.trim().toLowerCase()).filter((name) => name && name !== "identity").reverse();
  let out = body;
  for (const name of names) {
    const decode = DECODERS[name];
    if (!decode) throw Object.assign(new Error(`the request is compressed with ${name}, which the relay does not read`), { status: 415 });
    try {
      out = decode(out, { maxOutputLength: MAX_BODY });
    } catch {
      throw Object.assign(new Error(`the request body is not valid ${name}`), { status: 400 });
    }
  }
  return out;
}

/** One try of the request at the proxy, as `prefix`. Resolves with the proxy's response, unread, and the request that made it (to abort it when the agent goes away). */
function tryProxy({ proxyUrl, plan, apiKey, path, search, headers, json, prefix }) {
  const body = Buffer.from(JSON.stringify({ ...json, model: `${prefix}/${json.model}` }));
  const out = {};
  for (const [name, value] of Object.entries(headers)) if (!NOT_FORWARDED.has(name) && value !== undefined) out[name] = value;
  out["content-type"] = "application/json";
  out["content-length"] = String(body.length);
  if (plan === "claude") out["x-api-key"] = apiKey;
  else out.authorization = `Bearer ${apiKey}`;
  const target = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: target.hostname, port: target.port, path: `${path}${search}`, method: "POST", headers: out }, (answer) => resolve({ answer, req }));
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * The relay's request handler, over what it needs from the install, so a test needs no tenant on disk.
 *
 * @param {object} deps
 * @param {(token: string) => { runId: string, userId: string, email: string } | null} deps.lookup - the run a token belongs to, or null.
 * @param {(who: { userId: string, email: string, service: "claude" | "codex" }) => Promise<{ accounts: string[] }>} deps.route - the accounts the person may spend, in the order to try them; throws `PoolRouteError`.
 * @param {() => string} deps.apiKey - the proxy's client key.
 * @param {string} deps.proxyUrl
 * @param {(line: object) => void} [deps.log]
 */
export function createAgentRelayHandler({ lookup, route, apiKey, proxyUrl, log = () => {} }) {
  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    const path = url.pathname;
    const plan = Object.keys(RELAY_PATHS).find((name) => RELAY_PATHS[name].includes(path));
    if (req.method !== "POST" || !plan) return sendError(res, 404, "the agents' model relay: nothing at this path", "not_found_error");
    const person = lookup(presentedKey(req.headers));
    if (!person) return sendError(res, 401, "the agents' model relay: a wrong, expired or missing token", "authentication_error");

    let json;
    try {
      const raw = decodeBody(await readBody(req), req.headers["content-encoding"]);
      json = JSON.parse(raw.toString("utf8"));
    } catch (err) {
      const known = err.status !== undefined;
      return sendError(res, err.status ?? 400, known ? err.message : "the agents' model relay: the body is not JSON", "invalid_request_error");
    }
    if (!json || typeof json !== "object" || typeof json.model !== "string" || json.model === "") return sendError(res, 400, "the agents' model relay: the request names no model", "invalid_request_error");

    let prefixes;
    let unavailable;
    let client;
    try {
      client = apiKey();
      ({ accounts: prefixes, unavailable } = await route({ userId: person.userId, email: person.email, service: plan, model: json.model }));
    } catch (err) {
      if (err instanceof PoolRouteError) return sendError(res, err.status, err.message, "overloaded_error");
      log({ level: "error", msg: "agent relay: could not read the proxy key", run: person.runId });
      return sendError(res, 503, "the agents' model relay cannot reach the subscription proxy: its client key is not set up for this service", "overloaded_error");
    }
    if (prefixes.length === 0) {
      log({ level: "info", msg: "agent relay: no account", run: person.runId, plan });
      const held = unavailableSentence(PLAN_NAME[plan], unavailable);
      if (held !== null) return sendError(res, 503, `${held} This agent has nothing to spend until then.`, "overloaded_error");
      return sendError(res, 403, `No ${PLAN_NAME[plan]} account is given to you (any more), so this agent has nothing to spend. Ask an administrator to give you one under Settings, Models and accounts.`, "permission_error");
    }

    let answered = null;
    let attempts = 0;
    for (const [index, prefix] of prefixes.entries()) {
      attempts += 1;
      try {
        answered = await tryProxy({ proxyUrl, plan, apiKey: client, path, search: url.search, headers: req.headers, json, prefix });
      } catch {
        return sendError(res, 502, "the agents' model relay: the subscription proxy did not answer", "api_error");
      }
      if (!NEXT_ACCOUNT_STATUSES.includes(answered.answer.statusCode) || index === prefixes.length - 1) break;
      answered.answer.resume();
    }
    const { answer, req: upstream } = answered;
    log({ level: "info", msg: "agent relay", run: person.runId, plan, status: answer.statusCode, attempts });
    // The agent going away (cancelled, killed) ends the upstream request too: a stream nobody reads must not keep an account's window open.
    res.on("close", () => {
      if (!res.writableEnded) {
        answer.destroy();
        upstream.destroy();
      }
    });
    const forwarded = {};
    for (const [name, value] of Object.entries(answer.headers)) if (!HOP_BY_HOP.has(name) && value !== undefined) forwarded[name] = value;
    res.writeHead(answer.statusCode, forwarded);
    answer.pipe(res);
  };
}

/**
 * Starts the relay on the Unix socket `path` (`relay.sock` of the agents' socket directory, `packages/core/agent-sockets.mjs`), where an agent's container reaches it through the
 * forwarder it starts. Resolves with `{ close }` once it accepts connections, rejects when the socket cannot be made.
 */
export function startAgentRelay({ path, ...deps }) {
  const handle = createAgentRelayHandler(deps);
  return listenOnSocket({
    path,
    create: () => createServer((req, res) => {
      handle(req, res).catch(() => {
        if (res.headersSent) return res.destroy();
        sendError(res, 500, "the agents' model relay: internal error");
      });
    }),
  });
}
