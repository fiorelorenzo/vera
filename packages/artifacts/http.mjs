// The artifacts service's HTTP surface (LOR-649), loopback only. One server, two doors onto the one
// store:
//
//   REST    GET  /artifacts            the open artifacts, the caller's and the ones shared with them
//           GET  /artifacts/:id        one, `?html=1` adds the page
//           GET  /artifacts/:id/thumb  its thumbnail, a PNG
//           POST /artifacts            publish
//           POST /artifacts/:id/close  delete one
//           POST /artifacts/:id/seen   he opened it
//           POST /artifacts/:id/answers  the person's answers to its questions `{ answers: { <question id>: <value> } }`
//           POST /artifacts/:id/posted   the answers were posted into the conversation `{ messageId? }`, idempotent
//           POST /artifacts/sweep      delete the old ones (the caller's own)
//           POST /artifacts/:id/public the public view-only link `{ enabled: boolean }`, the owner only (LOR-760)
//           POST /artifacts/:id/share  who else may read it `{ everyone?: boolean, users?: string[] }`, the owner only; replaces the share
//   MCP     POST /mcp                  streamable HTTP, the four tools
//   GET /health                        `{ ok: true }`, no key: is something listening here
//
// The bearer is not enough: the head says who is calling in a signed `x-assistant-identity` header (audience `artifacts`,
// `docs/multi-user.md`), a request with none is a 401, and an artifact is private to the person it was published for (a
// record with no stamp is the owner's) until they share it (LOR-759, `POST /artifacts/:id/share`): a person it is shared with
// lists and opens it read only (`role: "reader"`), and answering, posting, closing and sharing are refused to them with a 403
// `read_only`. A person it is not shared with gets "not found" on every route and in every tool, and `/mcp` reads the person
// from the same header on each call.
//
// A second key, the operator key (`ARTIFACTS_OPERATOR_KEY`'s file, never given to the head), is for the tools of the box's
// operator whose static config cannot carry a signed identity that lives a minute (an omp or Claude Code MCP mount, the
// command-line client of the API): a call that presents it and nothing of the head's acts as the installation's owner, and an identity
// header beside it is ignored. The head's key without an identity stays a 401, so a head code path that forgets to sign can
// never act as the owner.
//
// One bearer key, read from its file per request (a rotated file takes effect without a restart). Every
// holder of it can do everything, and that is the honest model: the head holds it too, because the head's
// env carries every credential the tenant declares (it is how a header-auth MCP server's bearer reaches
// LibreChat), so a second, narrower key would only be nominal. The boundary is loopback plus the key
// file's mode, as for the dispatch server. Every body is capped before it is parsed, ids are validated by
// the store, and a page is only returned as JSON text: nothing here ever serves html as html.
import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { createRpcHandler } from "@assistant/skills/mcp-http.mjs";
import { ArtifactError, SLUG } from "./store.mjs";
import { createTools } from "./tools.mjs";

const digest = (v) => createHash("sha256").update(v).digest();
const same = (a, b) => typeof a === "string" && typeof b === "string" && b !== "" && timingSafeEqual(digest(a), digest(b));

/** The header the dispatch server sets on a worker's publish, naming the run (docs/servers/artifacts.md). */
export const RUN_HEADER = "x-assistant-run";

const presentedKey = (req) => {
  const auth = req.headers.authorization || "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
};

/** Whether `req` carries the bearer key. */
export function authorized(req, key) {
  const presented = presentedKey(req);
  return Boolean(presented) && same(presented, key());
}

/**
 * Which key `req` carries: `"head"` (the service's key), `"operator"` (the operator key, when it is a different value), or null.
 * A symbol marks the answer on the headers handed to the tools, so no request can claim it with a header of its own.
 */
export function keyOf(req, key, operatorKey = () => null) {
  const presented = presentedKey(req);
  if (!presented) return null;
  if (same(presented, key())) return "head";
  return same(presented, operatorKey()) ? "operator" : null;
}
const VIA = Symbol("key");

class TooLarge extends Error {}

/** A request that is refused unread is drained this far (bytes) and this long (ms) before the answer, so the client reads the answer instead of a reset. */
const DRAIN_MIN_BYTES = 16 * 1024 * 1024;
const DRAIN_MS = 10_000;
/** Files travel base64 inside JSON, so the request may be a third larger than the artifact it decodes to, plus the envelope. */
export const requestCap = (maxBytes) => Math.ceil((maxBytes * 4) / 3) + 64 * 1024;

/** Resolves once `req` has been read to its end, or after `limit` bytes or `DRAIN_MS`, whichever comes first. Discards what it reads. */
function drain(req, limit) {
  return new Promise((resolve) => {
    if (req.readableEnded || req.destroyed) return resolve();
    let size = 0;
    const done = () => {
      clearTimeout(timer);
      req.off("data", onData);
      resolve();
    };
    const onData = (c) => {
      size += c.length;
      if (size > limit) done();
    };
    const timer = setTimeout(done, DRAIN_MS);
    req.on("data", onData);
    req.once("end", done);
    req.once("close", done);
    req.once("error", done);
    req.resume();
  });
}

/** The body as text, or TooLarge once it is over `max`. A body over the cap is still read to its end (bounded) so the refusal can be answered. */
async function readBody(req, max, drainLimit) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) {
    await drain(req, drainLimit);
    throw new TooLarge();
  }
  const chunks = [];
  let size = 0;
  let over = false;
  await new Promise((resolve, reject) => {
    req.on("data", (c) => {
      if (over) return;
      size += c.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        // Keep reading (and discarding) so the answer is not met with a reset; bounded like `drain`.
        req.pause();
        drain(req, drainLimit).then(resolve);
        return;
      }
      chunks.push(c);
    });
    req.on("end", resolve);
    req.on("error", reject);
  });
  if (over) throw new TooLarge();
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createArtifactStore>} deps.store
 * @param {() => string|null} deps.key the bearer key, read per request
 * @param {number} deps.maxBytes the most one decoded artifact may carry; the request cap is derived from it (`requestCap`)
 * @param {string} [deps.baseUrl] where the head serves an artifact, `https://host/artifacts`
 * @param {number} [deps.retentionDays]
 * @param {() => string|null} [deps.operatorKey] the operator key, read per request; a call that presents it acts as the owner (`access.operator`)
 * @param {{ authorize: (headers: object) => object, operator: () => object }} deps.access who is calling (`serviceAccess`); must be the access the store was built with
 */
export function createArtifactsServer({ store, key, operatorKey = () => null, maxBytes, baseUrl = "", retentionDays = 14, access }) {
  const bodyCap = requestCap(maxBytes);
  const drainLimit = Math.max(DRAIN_MIN_BYTES, bodyCap * 8);
  /** Who a request is: the owner for the operator key, else the person its signed identity names. */
  const callerOf = (headers) => (headers[VIA] === "operator" ? access.operator() : access.authorize(headers));
  const tools = createTools({ store, baseUrl, authorize: callerOf });
  const rpc = createRpcHandler({ serverName: "artifacts", tools: tools.definitions, call: tools.call });
  const urlOf = (slug) => (baseUrl ? `${baseUrl.replace(/\/+$/, "")}/${slug}` : undefined);
  const withUrl = (m) => ({ ...m, url: urlOf(m.slug) });

  const send = (res, status, body, headers = {}) => {
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status, { "content-type": Buffer.isBuffer(body) ? "image/png" : "application/json", "content-length": payload.length, "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
    res.end(payload);
  };
  /** An error answer. The request is read to its end first (bounded), so a client still writing its body reads the answer, not a reset. */
  const problem = async (req, res, status, code, message, headers) => {
    await drain(req, drainLimit);
    send(res, status, { error: { code, message } }, headers);
  };
  const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  async function json(req, res) {
    let text;
    try {
      text = await readBody(req, bodyCap, drainLimit);
    } catch (error) {
      if (error instanceof TooLarge) send(res, 413, { error: { code: "too_large", message: `the request is over ${bodyCap} bytes (an artifact may decode to at most ${maxBytes})` } }, { connection: "close" });
      else await problem(req, res, 400, "bad_request", "the body could not be read");
      return undefined;
    }
    try {
      const parsed = text.trim() === "" ? {} : JSON.parse(text);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      /** Answered below. */
    }
    await problem(req, res, 400, "bad_json", "the body must be a JSON object");
    return undefined;
  }

  async function mcp(req, res, via) {
    if (req.method === "DELETE") {
      const sid = req.headers["mcp-session-id"];
      if (sid) rpc.dropSession(sid);
      return res.writeHead(204).end();
    }
    if (req.method !== "POST") {
      await drain(req, drainLimit);
      return send(res, 405, rpcError(null, -32000, "method not allowed"));
    }
    let msg;
    try {
      msg = JSON.parse(await readBody(req, bodyCap, drainLimit));
    } catch (error) {
      return error instanceof TooLarge ? send(res, 413, rpcError(null, -32600, "request too large"), { connection: "close" }) : send(res, 400, rpcError(null, -32700, "parse error"));
    }
    const sessionId = req.headers["mcp-session-id"];
    if (msg?.method !== "initialize") {
      if (!sessionId) return send(res, 400, rpcError(msg?.id, -32600, "Missing session ID"));
      // A session the server no longer holds (expired, or the server restarted): 404 is what makes an MCP client start a new one.
      if (!rpc.hasSession(sessionId)) return send(res, 404, rpcError(msg?.id, -32001, "Session not found"));
    }
    let outcome;
    try {
      outcome = await rpc(msg, { ...req.headers, [VIA]: via });
    } catch (error) {
      return send(res, 500, rpcError(msg?.id, -32000, String(error?.message ?? error)));
    }
    if (outcome.notification) return res.writeHead(202).end();
    return send(res, 200, outcome.body, outcome.sessionId ? { "mcp-session-id": outcome.sessionId } : {});
  }

  async function rest(req, res, url, caller) {
    const method = req.method;
    const parts = url.pathname.split("/").filter(Boolean); // ["artifacts", id?, action?]

    if (parts.length === 1) {
      if (method === "GET") {
        const items = await store.list(caller);
        return send(res, 200, { count: items.length, retentionDays, maxBytes, items: items.map(withUrl) });
      }
      if (method === "POST") {
        const body = await json(req, res);
        if (body === undefined) return undefined;
        // The run that publishes, when the dispatch server says so for a worker (`x-assistant-run`): a header, since a body or an argument is the model's to write.
        const r = await store.publish(body, caller, { runId: req.headers[RUN_HEADER] });
        return send(res, 201, { ...r, url: urlOf(r.slug) });
      }
      return await problem(req, res, 405, "method_not_allowed", "use GET or POST");
    }
    if (parts.length === 2 && parts[1] === "sweep" && method === "POST") {
      const body = await json(req, res);
      if (body === undefined) return undefined;
      return send(res, 200, await store.sweep({ ...(body.days === undefined ? {} : { days: body.days }), dryRun: body.dryRun === true }, caller));
    }
    const id = parts[1];
    if (!SLUG.test(id ?? "")) return await problem(req, res, 400, "invalid_id", `invalid id: it must match ${SLUG.source}`);
    if (parts.length === 2) {
      if (method !== "GET") return await problem(req, res, 405, "method_not_allowed", "use GET");
      return send(res, 200, withUrl(await store.get(id, { html: url.searchParams.get("html") === "1" }, caller)));
    }
    if (parts.length === 3) {
      if (parts[2] === "thumb" && method === "GET") {
        const png = await store.thumb(id, caller);
        return png ? send(res, 200, png) : await problem(req, res, 404, "not_found", `${id} has no thumbnail`);
      }
      if (parts[2] === "seen" && method === "POST") return send(res, 200, await store.seen(id, caller));
      if (parts[2] === "answers" && method === "POST") {
        const body = await json(req, res);
        if (body === undefined) return undefined;
        return send(res, 200, withUrl(await store.answer(id, body.answers, caller)));
      }
      if (parts[2] === "posted" && method === "POST") {
        const body = await json(req, res);
        if (body === undefined) return undefined;
        return send(res, 200, withUrl(await store.markPosted(id, { messageId: body.messageId }, caller)));
      }
      if (parts[2] === "close" && method === "POST") return send(res, 200, await store.close(id, caller));
      if (parts[2] === "public" && method === "POST") {
        const body = await json(req, res);
        if (body === undefined) return undefined;
        return send(res, 200, withUrl(await store.setPublic(id, { enabled: body.enabled }, caller)));
      }
      if (parts[2] === "share" && method === "POST") {
        const body = await json(req, res);
        if (body === undefined) return undefined;
        // Only these two fields: the owner is whoever the signed identity names, never a `userId` in the body.
        return send(res, 200, withUrl(await store.share(id, { everyone: body.everyone, users: body.users }, caller)));
      }
    }
    return await problem(req, res, 404, "not_found", "no such route");
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname === "/health" && req.method === "GET") return send(res, 200, { ok: true });
      const via = keyOf(req, key, operatorKey);
      if (!via) return await problem(req, res, 401, "unauthorized", "a valid bearer key is required");
      if (url.pathname === "/mcp") return await mcp(req, res, via);
      if (url.pathname === "/artifacts" || url.pathname.startsWith("/artifacts/")) {
        // The person, before anything is read from the body.
        const who = callerOf({ ...req.headers, [VIA]: via });
        if (!who.ok) return await problem(req, res, who.status, who.status === 403 ? "forbidden" : "unauthorized", who.reason);
        return await rest(req, res, url, who.caller);
      }
      return await problem(req, res, 404, "not_found", "no such route");
    } catch (error) {
      if (error instanceof ArtifactError) return await problem(req, res, error.status, error.code, error.message);
      if (!res.headersSent) return await problem(req, res, 500, "internal", "internal error");
      return res.destroy();
    }
  });
}
