// The memory gate (docs/design/design-memory-per-person.md): a loopback proxy between every agent and Hindsight.
//
// It holds the real Hindsight key and no caller ever does. A caller is bound to ONE bank:
//   - the head presents `Authorization: Bearer <head key>` and the bank is the one in the URL (the head fills it per signed-in
//     person); the tags its mount declares come in `X-Memory-Tags: a,b` (a group memory's author), and the voice that is calling comes with each tool call
//     as the head's own `_meta` (`assistant/agentId`, set by the head from the agent whose tool runs, which no tool argument can reach), which the gate maps to a voice and
//     to that voice's tags (`voices[].client` -> `client:<slug>`) from the tenant file and the agent sync's map (`voice-tags.mjs`);
//   - a dispatched worker presents a per-run token (`run-tokens.mjs`) that is bound to its person's bank and to its tags; any
//     other bank in the URL is refused, and an `X-Memory-Tags` header is ignored;
//   - a person's own coding agents (omp, Claude Code, Codex, on this machine or another, through the head's `/api/memory/remote`) present a memory key
//     (`memory-keys.mjs`, LOR-900), bound to that person's bank and adding no tags, like a run token that does not expire; it is served on the loopback
//     listener only. The keys are made and revoked at `/keys/<bank>`, which the gate answers itself for the head (the memory page) and nobody else.
// Every write is tagged: `retain` and `sync_retain` (MCP, also inside a JSON-RPC batch) and REST retain get the caller's tags
// unioned into theirs. The destructive tools (`delete_bank`, `clear_memories`, `update_bank`) and the REST calls that do the
// same (delete or patch a bank, clear its memories or observations, import, webhooks) are refused before anything is forwarded.
// Only `/mcp/<bank>/` and `/v1/default/banks/<bank>/...` are forwarded, plus `/cleanup/<bank>`, which the gate answers itself for the head (the memory
// cleanup, LOR-873, `cleanup-runner.mjs`), and `/themes/<bank>` and `/themes/<bank>/members`, the archive's catalogue of themes the cleanup keeps (LOR-1075,
// `themes.mjs`), which the gate reads from the cleanup's directory and serves to the head's key with GET only: anything else (listing banks, a chunk by id) is not served. The path is
// canonicalised first (each segment decoded once, empty ones dropped, a segment with `/`, `\`, `%` or a dot segment is 400) and the
// request is forwarded on the rebuilt path. Any body of a write is parsed as JSON whatever its content-type says.
// A tool result whose text is JSON `{"status":"error", ...}` and carries no `isError` is rewritten to `isError: true` (Hindsight reports
// some failures that way; LOR-562), in a JSON body or event by event in an SSE stream; everything else streams through unchanged.
// A recall (the MCP tool or REST) that does not say `prefer_observations` gets `true` (LOR-887): a raw fact an observation already covers
// is dropped from the answer, so a model reads one memory where it read the fact and its observation; a caller that sets it keeps its value.
//
// The first request the gate sees for a bank (since it started) that is a write, or for a bank Hindsight already has, waits for Memory Defense to
// be on for it: the bank's config is read and, when the policy is not there, written, with the gate's own key (LOR-786). A person's bank is made
// by Hindsight on their first write without it, and the gate is the one place every write passes on the devbox and on compose alike. A read of a
// bank that does not exist passes through untouched and creates nothing. When the policy cannot be set the request is 503 and nothing is forwarded.
//
// `node:http` only. Responses are piped, so a `text/event-stream` answer streams through unchanged.
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createHash, timingSafeEqual } from "node:crypto";
import { bankExists, ensureMemoryDefense } from "./defense.mjs";
import { listenOnSocket } from "./socket-listener.mjs";
import { lookupRunToken } from "./run-tokens.mjs";
import { KEY_PATTERN, KeyError, createKey, listKeys, lookupKey, revokeKey } from "./memory-keys.mjs";

const TAG = /^[a-z][a-z0-9-]*:[a-z0-9][a-z0-9._-]*$/;
const MAX_BODY = 10 * 1024 * 1024;
const TAGGED_TOOLS = new Set(["retain", "sync_retain"]);
const DENIED_TOOLS = new Set(["delete_bank", "clear_memories", "update_bank"]);
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
const NOT_FORWARDED = new Set(["authorization", "x-memory-tags", "host", "content-length", ...HOP_BY_HOP]);

const digest = (text) => createHash("sha256").update(text).digest();
const sameSecret = (presented, expected) => timingSafeEqual(digest(presented), digest(expected));

/** `a` then the members of `b` it lacks. */
const union = (a, b) => [...new Set([...a, ...b])];

class Refusal extends Error {
  constructor(status, message, rpcId = null) {
    super(message);
    this.status = status;
    this.rpcId = rpcId;
  }
}

/** One decoded path segment that must be a plain name: no separator, no second escape layer, no dot segment. */
function plainSegment(raw) {
  let text;
  try {
    text = decodeURIComponent(raw);
  } catch {
    throw new Refusal(400, "memory gate: malformed escape in the path");
  }
  if (text === "." || text === ".." || /[/\\%]/.test(text)) throw new Refusal(400, "memory gate: the path holds a segment the gate does not accept");
  return text;
}

/**
 * The bank and the canonical rest of the path of a request URL, or null when the gate serves nothing at it. Every decision is made
 * on the decoded segments (each decoded once, empty ones collapsed) and what is forwarded is rebuilt from them (`path`), so the
 * gate and Hindsight can never read the same request two ways.
 */
function route(pathname) {
  const mcp = pathname.match(/^\/mcp\/([^/]+)\/?$/);
  if (mcp) {
    const bank = plainSegment(mcp[1]);
    return { kind: "mcp", bank, rest: "", path: `/mcp/${encodeURIComponent(bank)}/` };
  }
  const rest = pathname.match(/^\/v1\/default\/banks\/([^/]+)(\/.*)?$/);
  if (rest) {
    const bank = plainSegment(rest[1]);
    const segments = (rest[2] ?? "").split("/").filter((s) => s !== "").map(plainSegment);
    return {
      kind: "rest",
      bank,
      rest: segments.map((s) => `/${s}`).join(""),
      path: `/v1/default/banks/${encodeURIComponent(bank)}${segments.map((s) => `/${encodeURIComponent(s)}`).join("")}`,
    };
  }
  return null;
}

/** Who is calling, as `{ bank?, tags }` (`bank` set for a worker or a memory key, which may reach that bank only), or throws the refusal. */
function principalOf(req, { headKey, keysDir, runsDir, now }) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
  if (!match) throw new Refusal(401, "memory gate: a bearer token is required");
  const token = match[1];
  if (headKey !== null && sameSecret(token, headKey)) {
    const header = req.headers["x-memory-tags"];
    const tags = (Array.isArray(header) ? header.join(",") : header ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    const bad = tags.find((t) => !TAG.test(t));
    if (bad) throw new Refusal(400, `memory gate: "${bad}" is not a tag (key:value, lowercase)`);
    return { tags, head: true };
  }
  if (KEY_PATTERN.test(token)) {
    const key = keysDir ? lookupKey({ dir: keysDir, token, now: now() }) : null;
    if (!key) throw new Refusal(401, "memory gate: unknown or revoked memory key");
    return { bank: key.bank, tags: [] };
  }
  const run = lookupRunToken({ runsDir, token, now: now() });
  if (!run) throw new Refusal(401, "memory gate: unknown, revoked or expired token");
  return { bank: run.bank, tags: run.tags };
}

/** A JSON-RPC message list from a parsed body: the messages and whether it was a batch. */
const messagesOf = (json) => (Array.isArray(json) ? json : [json]);

/** Where the head puts the agent a tool call is made for, in the call's own `_meta`. */
const AGENT_META = "assistant/agentId";

/** The agent the head named in `params._meta`, taken out so Hindsight never sees it; undefined when none. */
function takeAgent(params) {
  const meta = params?._meta;
  if (!meta || typeof meta !== "object" || !(AGENT_META in meta)) return undefined;
  const agent = meta[AGENT_META];
  delete meta[AGENT_META];
  if (Object.keys(meta).length === 0) delete params._meta;
  return typeof agent === "string" && agent !== "" ? agent : undefined;
}

/**
 * Refuses a destructive or foreign-bank tool call in an MCP body and tags the writes in it; returns the body to forward. The tags are the caller's and, for the
 * head, those of the voice it says is calling (`voices(agent)`: the tags, or null for an agent that is not a voice of a tenant that has client voices, whose writes
 * are refused since they could not be tagged).
 */
function guardMcp(json, bank, caller, voices) {
  for (const message of messagesOf(json)) {
    if (!message || typeof message !== "object" || message.method !== "tools/call") continue;
    const params = message.params;
    const name = params?.name;
    const agent = takeAgent(params);
    let tags = caller.tags;
    if (caller.head === true && agent !== undefined && voices) {
      const own = voices(agent);
      if (own === null) {
        if (!READ_TOOL.test(String(name))) throw new Refusal(403, "memory gate: this agent is not a voice of the tenant, so what it writes could not be tagged with its client", message.id ?? null);
      } else {
        tags = union(tags, own);
      }
    }
    if (DENIED_TOOLS.has(name)) throw new Refusal(403, `memory gate: ${name} is not available through the gate`, message.id ?? null);
    const args = params?.arguments;
    if (args && typeof args === "object") {
      for (const key of ["bank_id", "bank"]) {
        if (key in args && args[key] !== bank) throw new Refusal(403, "memory gate: a tool call may not name another bank", message.id ?? null);
      }
      if (TAGGED_TOOLS.has(name) && tags.length > 0) args.tags = union(Array.isArray(args.tags) ? args.tags : [], tags);
      else if (name === "update_memory" && tags.length > 0 && Array.isArray(args.tags)) args.tags = union(args.tags, tags);
      else if (name === "recall" && !("prefer_observations" in args)) args.prefer_observations = true;
    } else if (TAGGED_TOOLS.has(name) && tags.length > 0) {
      params.arguments = { tags };
    }
  }
  return json;
}

const READ_TOOL = /^(recall|reflect|list_|get_|search_)/;
const READ_REST = /^\/(memories\/recall|reflect)$/;

/** Whether a request may write to its bank (or create it): anything that is not a plain read. `json` is the body as it came, or null. */
function writes(target, method, json) {
  if (method === "GET" || method === "HEAD") return false;
  if (target.kind === "rest") return !(method === "POST" && READ_REST.test(target.rest));
  if (method !== "POST" || json === null) return false;
  return messagesOf(json).some((m) => m && typeof m === "object" && m.method === "tools/call" && !READ_TOOL.test(String(m.params?.name)));
}

const hasToolCall = (json) => messagesOf(json).some((m) => m && typeof m === "object" && m.method === "tools/call");

/**
 * Hindsight reports some failures (a database error inside `retain`) as an ordinary tool result whose text is JSON
 * `{"status":"error", ...}`, without the MCP `isError` flag. A caller that trusts the flag then takes the write as done. The gate
 * owns that shape: a tool result with no `isError` whose text is such an object gets `isError: true`, message kept. Returns
 * whether it changed anything.
 */
function flagErrorResult(message) {
  const result = message?.result;
  if (!result || typeof result !== "object" || result.isError === true || !Array.isArray(result.content)) return false;
  for (const part of result.content) {
    if (part?.type !== "text" || typeof part.text !== "string" || !part.text.trimStart().startsWith("{")) continue;
    let parsed;
    try {
      parsed = JSON.parse(part.text);
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object" && parsed.status === "error") {
      result.isError = true;
      return true;
    }
  }
  return false;
}

/** The JSON-RPC payload (one message or a batch) with every error-status tool result flagged; null when nothing changed. */
function flagErrorResults(json) {
  let changed = false;
  for (const message of messagesOf(json)) if (flagErrorResult(message)) changed = true;
  return changed ? json : null;
}

/** An SSE event with its `data:` payload rewritten when it carries an error-status tool result; the event text otherwise. */
function rewriteSseEvent(event) {
  const lines = event.split(/\r?\n/);
  const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
  if (data.length === 0) return event;
  let json;
  try {
    json = JSON.parse(data.join("\n"));
  } catch {
    return event;
  }
  const flagged = flagErrorResults(json);
  if (flagged === null) return event;
  return [...lines.filter((l) => !l.startsWith("data:")), `data: ${JSON.stringify(flagged)}`].join("\n");
}

/**
 * The REST calls the gate refuses: they delete or rewrite a bank, empty it, bring in untagged rows or send its data elsewhere. `/transfer`, `/clone` and `/aliases` are
 * Hindsight 1.2's (LOR-888): a whole-bank archive in or out, a copy into a bank no policy covers, and a name pointed at this bank (a run could take a future person's bank name).
 */
function refusedRest(method, rest) {
  if (rest === "") return !["GET", "PUT"].includes(method);
  if (rest === "/memories") return method === "DELETE";
  if (rest === "/observations") return method === "DELETE";
  if (rest === "/config") return method !== "GET";
  if (/^\/(import|files\/retain|document-transfer|transfer|clone|aliases|webhooks)(\/|$)/.test(rest)) return true;
  return false;
}

/** Tags the items of a REST retain, and the `tags` of an edit of a memory or a document; a recall that does not say otherwise prefers observations. */
function guardRest(json, method, rest, tags) {
  if (!json || typeof json !== "object") return json;
  if (method === "POST" && rest === "/memories/recall" && !Array.isArray(json) && !("prefer_observations" in json)) json.prefer_observations = true;
  if (tags.length === 0) return json;
  if (method === "POST" && rest === "/memories" && Array.isArray(json.items)) {
    for (const item of json.items) if (item && typeof item === "object") item.tags = union(Array.isArray(item.tags) ? item.tags : [], tags);
  } else if (method === "PATCH" && /^\/(memories|documents)\/[^/]+$/.test(rest) && Array.isArray(json.tags)) {
    json.tags = union(json.tags, tags);
  }
  return json;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Refusal(413, "memory gate: request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function reply(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

/**
 * `workerSocket`, when given, is a second listener, on a Unix socket in the directory the coding agents' containers are given (the compose install: `memory.sock` of
 * `packages/core/agent-sockets.mjs`). A container there cannot reach the host's addresses (and a host firewall drops what it tries), so this is where its run token is
 * presented, through the forwarder its container starts. It serves run tokens only: the head's key is refused on it as an unknown token, so the one secret that reads
 * every person's archive never has to be a thing an agent can use. The promise rejects when the socket cannot be made.
 *
 * `cleanup`, when given, is the memory cleanup's runner (`cleanup-runner.mjs`, LOR-873), served at `/cleanup/<bank>` to the head's key on the loopback listener
 * only: `GET` is the bank's status, `POST` starts a run of it (202, or 409 while one runs or for ten minutes after the last). The head fills the bank from the signed-in person, as it does for `/mcp/<bank>/`.
 *
 * `themes`, when given, is the catalogue the cleanup keeps (`createThemeStore`, LOR-1075): `/themes/<bank>` answers the themes with their names, aliases and counts and `/themes/<bank>/members` which
 * theme each entity spelling and memory belongs to, to the head's key on the loopback listener only, GET only. The gate never writes it, and it reaches nothing of Hindsight.
 *
 * `keysDir`, when given, holds the people's memory keys (`memory-keys.mjs`, LOR-900): a key is accepted on the loopback listener only (the head's remote path
 * forwards to it), never on the agents' socket, and `/keys/<bank>` (GET lists, POST `{ name }` makes one and answers its token once, DELETE `/keys/<bank>/<id>`
 * revokes one) answers the head's key only, with the bank the head fills from the signed-in person.
 *
 * `voices`, when given, is how the gate learns whose tags a tool call of the head carries (LOR-934, `voice-tags.mjs`): `voices(agentId)` answers the tags of the voice that agent is (`client:<slug>`
 * for a client's, none for any other) or null for an agent that is no voice of a tenant that has client voices, whose writes are then refused. The head names the agent in each call's `_meta`; a run
 * token's and a memory key's calls carry their own tags and are never given a voice's. Without it, no voice's tags are added.
 *
 * @param {{ port?: number, workerSocket?: string, hindsightUrl: string, hindsightKey: string, headKey: string, keysDir?: string, runsDir: string, now?: () => number, voices?: (agentId: string) => string[] | null, themes?: { catalogue: (bank: string) => object, members: (bank: string) => object }, cleanup?: { start: (bank: string, trigger: string) => "started"|"running"|"recent", status: (bank: string) => object } }} options
 * @returns {Promise<{ close: () => Promise<void>, port: number }>}
 */
export async function startGate({ port = 8333, workerSocket, hindsightUrl, hindsightKey, headKey, keysDir, runsDir, now = Date.now, voices, themes, cleanup }) {
  if (!hindsightUrl || !hindsightKey || !headKey || !runsDir) throw new Error("memory gate: hindsightUrl, hindsightKey, headKey and runsDir are required");
  if (headKey.length < 32) throw new Error("memory gate: the head key must be at least 32 characters");
  const upstream = new URL(hindsightUrl);
  const send = upstream.protocol === "https:" ? httpsRequest : httpRequest;
  /** bank -> the promise of its Memory Defense being on; dropped when it failed so the next request tries again. */
  const defended = new Map();

  const banksUrl = `${upstream.origin}${upstream.pathname.replace(/\/+$/, "")}/v1/default/banks`;
  const hindsightHeaders = { authorization: `Bearer ${hindsightKey}` };

  /** Waits for Memory Defense to be on for `bank` when the request writes to it or the bank exists; a read of an unknown bank is left alone. */
  async function defenseOn(bank, write) {
    if (!defended.has(bank)) {
      try {
        if (!write && !(await bankExists({ banksUrl, headers: hindsightHeaders, bank }))) return;
      } catch {
        throw new Refusal(502, "memory gate: Hindsight did not answer");
      }
    }
    if (!defended.has(bank)) {
      const done = ensureMemoryDefense({ bank, bankUrl: `${banksUrl}/${encodeURIComponent(bank)}`, headers: hindsightHeaders }).catch((err) => {
        defended.delete(bank);
        // Hindsight refusing the policy is the gate's refusal (503); Hindsight not answering at all stays the 502 every other request gets.
        if (!String(err.message).startsWith("memory:")) throw new Refusal(502, "memory gate: Hindsight did not answer");
        throw new Refusal(503, `memory gate: Memory Defense could not be turned on for this bank, nothing was forwarded (${err.message})`);
      });
      defended.set(bank, done);
    }
    return defended.get(bank);
  }

  /** Who may act on a listener: the head's key and the memory keys on the loopback one, run tokens on both. */
  const who = (req, headAllowed) => principalOf(req, { headKey: headAllowed ? headKey : null, keysDir: headAllowed ? keysDir : null, runsDir, now });

  /** `/cleanup/<bank>`: the head's key only, never a run token or a memory key (a coding agent does not tidy an archive). */
  function serveCleanup(req, res, bank, headAllowed) {
    if (who(req, headAllowed).bank !== undefined) throw new Refusal(403, "memory gate: only the head reads or starts a cleanup");
    req.resume();
    if (req.method === "GET") return reply(res, 200, cleanup.status(bank));
    if (req.method !== "POST") throw new Refusal(405, "memory gate: a cleanup is read with GET and started with POST");
    const outcome = cleanup.start(bank, "manual");
    if (outcome === "started") return reply(res, 202, cleanup.status(bank));
    const error = outcome === "recent" ? "this archive was cleaned a few minutes ago" : "a cleanup of this archive is already running";
    return reply(res, 409, { ...cleanup.status(bank), error });
  }

  /** `/themes/<bank>[/members]`: the head's key only, and only to read. */
  function serveThemes(req, res, bank, members, headAllowed) {
    if (who(req, headAllowed).bank !== undefined) throw new Refusal(403, "memory gate: only the head reads the themes");
    req.resume();
    if (req.method !== "GET") throw new Refusal(405, "memory gate: the themes are read with GET, the cleanup keeps them");
    return reply(res, 200, members ? themes.members(bank) : themes.catalogue(bank));
  }

  /** `/keys/<bank>[/<id>]`: the head's key only. A memory key cannot make, list or revoke keys, so a leaked one cannot mint the next. */
  async function serveKeys(req, res, bank, id, headAllowed) {
    if (who(req, headAllowed).bank !== undefined) throw new Refusal(403, "memory gate: only the head manages memory keys");
    try {
      if (id === null && req.method === "GET") {
        req.resume();
        return reply(res, 200, { keys: listKeys({ dir: keysDir, bank }) });
      }
      if (id === null && req.method === "POST") {
        let body;
        try {
          body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
        } catch {
          throw new Refusal(400, "memory gate: the body is not JSON");
        }
        return reply(res, 201, createKey({ dir: keysDir, bank, name: body?.name, now: now() }));
      }
      if (id !== null && req.method === "DELETE") {
        req.resume();
        revokeKey({ dir: keysDir, bank, id });
        res.writeHead(204);
        return res.end();
      }
    } catch (err) {
      if (err instanceof KeyError) throw new Refusal(err.status, `memory gate: ${err.message}`);
      throw err;
    }
    throw new Refusal(405, "memory gate: keys are listed with GET, made with POST and revoked with DELETE");
  }

  async function handle(req, res, { headAllowed }) {
    const url = new URL(req.url, "http://gate.invalid");
    const cleanupPath = url.pathname.match(/^\/cleanup\/([^/]+)\/?$/);
    if (cleanupPath && cleanup) return serveCleanup(req, res, plainSegment(cleanupPath[1]), headAllowed);
    const themesPath = url.pathname.match(/^\/themes\/([^/]+)(\/members)?\/?$/);
    if (themesPath && themes) return serveThemes(req, res, plainSegment(themesPath[1]), themesPath[2] !== undefined, headAllowed);
    const keysPath = url.pathname.match(/^\/keys\/([^/]+)(?:\/([^/]+))?\/?$/);
    if (keysPath && keysDir) return serveKeys(req, res, plainSegment(keysPath[1]), keysPath[2] === undefined ? null : plainSegment(keysPath[2]), headAllowed);
    const target = route(url.pathname);
    if (!target) throw new Refusal(404, "memory gate: nothing at this path");
    const caller = who(req, headAllowed);
    if (caller.bank !== undefined && caller.bank !== target.bank) throw new Refusal(403, "memory gate: this token reaches another bank only");
    const method = req.method ?? "GET";
    if (target.kind === "rest" && refusedRest(method, target.rest)) throw new Refusal(403, `memory gate: ${method} ${target.rest || "on a bank"} is not available through the gate`);

    let body = null;
    let inspectResult = false;
    let parsed = null;
    if (method !== "GET" && method !== "HEAD" && method !== "DELETE") {
      body = await readBody(req);
      if (body.length > 0) {
        let json;
        try {
          json = JSON.parse(body.toString("utf8"));
        } catch {
          throw new Refusal(400, "memory gate: the body is not JSON");
        }
        parsed = json;
        // Invalidating or restoring a memory is the head's (the memory page's removal, `services/memoryRemoval.js`) and the cleanup's, never a coding agent's or a memory key's.
        if (method === "PATCH" && target.kind === "rest" && caller.bank !== undefined && /^\/memories\/[^/]+$/.test(target.rest) && json && typeof json === "object" && "state" in json) {
          throw new Refusal(403, "memory gate: only the head changes the state of a memory");
        }
        json = target.kind === "mcp" ? (method === "POST" ? guardMcp(json, target.bank, caller, voices) : json) : guardRest(json, method, target.rest, caller.tags);
        inspectResult = target.kind === "mcp" && method === "POST" && hasToolCall(json);
        body = Buffer.from(JSON.stringify(json));
      }
    } else {
      req.resume();
    }

    await defenseOn(target.bank, writes(target, method, parsed));

    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) if (!NOT_FORWARDED.has(name)) headers[name] = value;
    headers.authorization = `Bearer ${hindsightKey}`;
    if (body !== null) headers["content-length"] = String(body.length);
    if (inspectResult) headers["accept-encoding"] = "identity";
    const basePath = upstream.pathname.replace(/\/+$/, "");
    const out = send({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined, method, path: `${basePath}${target.path}${url.search}`, headers });
    res.on("close", () => out.destroy());
    out.on("response", (answer) => {
      const forwarded = {};
      for (const [name, value] of Object.entries(answer.headers)) if (!HOP_BY_HOP.has(name)) forwarded[name] = value;
      const type = String(answer.headers["content-type"] ?? "");
      if (!inspectResult || answer.statusCode !== 200) {
        res.writeHead(answer.statusCode ?? 502, forwarded);
        answer.pipe(res);
      } else if (type.startsWith("text/event-stream")) {
        res.writeHead(answer.statusCode, forwarded);
        let pending = "";
        answer.setEncoding("utf8");
        answer.on("data", (chunk) => {
          pending += chunk;
          let end;
          while ((end = pending.search(/\r?\n\r?\n/)) !== -1) {
            const sep = pending.slice(end).match(/^\r?\n\r?\n/)[0];
            res.write(rewriteSseEvent(pending.slice(0, end)) + sep);
            pending = pending.slice(end + sep.length);
          }
        });
        answer.on("end", () => res.end(pending === "" ? undefined : rewriteSseEvent(pending)));
        answer.on("error", () => res.destroy());
      } else if (type.startsWith("application/json")) {
        const parts = [];
        answer.on("data", (c) => parts.push(c));
        answer.on("error", () => res.destroy());
        answer.on("end", () => {
          let text = Buffer.concat(parts);
          try {
            const flagged = flagErrorResults(JSON.parse(text.toString("utf8")));
            if (flagged !== null) text = Buffer.from(JSON.stringify(flagged));
          } catch { /* not JSON: forwarded as it came */ }
          forwarded["content-length"] = String(text.length);
          res.writeHead(answer.statusCode, forwarded);
          res.end(text);
        });
      } else {
        res.writeHead(answer.statusCode, forwarded);
        answer.pipe(res);
      }
    });
    out.on("error", () => {
      if (!res.headersSent) reply(res, 502, { error: "memory gate: Hindsight did not answer" });
      else res.destroy();
    });
    out.end(body ?? undefined);
  }

  const serve = (headAllowed) => createServer((req, res) => {
    handle(req, res, { headAllowed }).catch((err) => {
      if (res.headersSent) return res.destroy();
      if (err instanceof Refusal) {
        const payload = err.rpcId !== null ? { jsonrpc: "2.0", id: err.rpcId, error: { code: -32001, message: err.message } } : { error: err.message };
        return reply(res, err.status, payload);
      }
      reply(res, 500, { error: "memory gate: internal error" });
    });
  });
  const server = serve(true);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const boundPort = server.address().port;

  let worker = null;
  if (workerSocket) {
    try {
      worker = await listenOnSocket({ create: () => serve(false), path: workerSocket });
    } catch (err) {
      await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      throw err;
    }
  }
  return {
    port: boundPort,
    close: async () => {
      await Promise.all([
        new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
        worker?.close(),
      ]);
    },
  };
}
