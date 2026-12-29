#!/usr/bin/env node
// Web reading MCP server. Streamable HTTP on 127.0.0.1:8320, bearer-authenticated, path /mcp, exposing two tools: a page
// reader that runs in this process, and a search for the voices whose own model cannot search the web.
//
// Port 8320: `packages/core/render-systemd.mjs`'s own `ports` map already has 8319 (dispatch), 8321 (escalation) and 8322 (the browser
// broker) taken, so 8320 is the next free one, and this file's own `ports.websearch` claims it there too.
//
// A voice whose model searches the web itself (`model_parameters.web_search`, `hasNativeWebSearch` in model-providers.mjs) uses that and
// is never offered `web_search` here (sync-agents.mjs, `offeredToolKeys`); a broad question goes to `web_research` below. What is left, and why it is here:
//
//   web_fetch({ url }) -> one page as text, public addresses only (url-guard.mjs, web-fetch.mjs; policy in docs/develop/servers/websearch.md).
//     The one tool that reads a page the model was given an address of: the provider's own search cites pages, it does not
//     open an arbitrary one.
//
//   web_search({ query, limit?, recency? }) -> a provider searching with its own native tool, the answer and then the pages it cited
//     (provider-search.mjs), on the research model and account of the signed-in person who asked. For a voice on a provider with no native
//     search (an openai-compatible endpoint, the omp gateway). Nothing is spawned: this unit never runs omp.
//
//   POST /v1/research/model            -> one capped model call for the code reader research, on its own key (model-relay.mjs).
//
//   web_research({ question, context? }) -> a multi-round research run: plans searches, searches, opens the pages itself through the same
//     reader as `web_fetch`, iterates within caps (rounds, pages, tokens, seconds) and answers a markdown report with numbered sources, as the
//     signed-in person (their identity header, their accounts of the plan; research.mjs, research-tool.mjs). Nothing is spawned here either.
//
// Bound to loopback only, same reasoning as dispatch-mcp/server.mjs: the `vera-librechat` container runs with `network_mode: host`, so
// loopback is reachable from it; nothing else on the box needs a route to this port, and UFW's default-deny does not apply to loopback
// traffic anyway. The bearer token is the only thing standing between "on this box" and "can spend a provider call", which is why it
// lives outside this repo, at 0600, generated on first start and never printed.
//
// Wire protocol: MCP's streamable HTTP transport, STATELESS (`initialize` issues no `mcp-session-id` and no request needs one, a standing GET stream is a 405), so the
// process may be stopped and started again between two calls of a client that never reconnects (the activator does, `src/install/lazy-services.mjs`). Responses are single
// JSON objects, not SSE: nothing here needs a multi-message stream. Trimmed down from that file's copy on purpose: no worker surface, no
// second path, no session-scoped extras beyond what MCP's own handshake needs.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { clientsDir } from "../../tenant/install.mjs";
import { serverTokenFile, tenantDir } from "../../tenant/tenant-dir.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";
import { askingReader } from "../../secrets/asked-reader.mjs";
import { OUTSIDE_TOOL_REFUSAL, isOutsideIdentity } from "../../secrets/identity.mjs";
import { readServiceKey } from "../../secrets/service-key.mjs";
import { createJobLedger } from "../../providers/job-ledger.mjs";
import { createPersonJobs } from "../../providers/person-jobs.mjs";
import { createErasureRoute, outcome } from "../../erasure/route.mjs";
import { MODEL_RELAY_KEY_FILE, RELAY_PATH, createModelRelay } from "./model-relay.mjs";
import { createWebSearch } from "./provider-search.mjs";
import { createWebResearch } from "./research-tool.mjs";
import { webFetchTool } from "./web-fetch.mjs";

const HOST = "127.0.0.1";
// Overridable only so a second instance can be run next to the unit (tests, proofs).
// `WEBSEARCH_PORT=0` asks for any free port (a test's server); the log line then names the number the kernel gave.
const PORT = process.env.WEBSEARCH_PORT === "0" ? 0 : Number(process.env.WEBSEARCH_PORT) || 8320;
const PATH = "/mcp";
const TOKEN_FILE = serverTokenFile("WEBSEARCH_API_KEY", "WEBSEARCH_TOKEN_FILE");
const PROTOCOL_VERSION = "2025-06-18";

// --- bearer token: generated once, 0600, never logged or echoed ------------------------

function loadOrCreateToken() {
  if (existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, "utf8").trim();
  mkdirSync(dirname(TOKEN_FILE), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
  return token;
}
const TOKEN = loadOrCreateToken();

// --- tool surface ------------------------------------------------------------------------

const TOOLS = [
  {
    name: "web_fetch",
    description:
      "Read one web page (GET) and get back its text; a picture's address (jpeg, png, webp, gif, avif) gets back the picture, made small, to look at. Public internet only: loopback, private, tailnet and link-local addresses, localhost names, URLs with credentials and non-http(s) schemes are refused, redirects are re-checked at every hop, and size and time are capped. An HTML page's `Main picture`, when it names one, is the address to put in a card: never open the page in the browser only to find it.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "Absolute http(s) URL of the page to read" } },
      required: ["url"],
    },
  },
  {
    name: "web_search",
    description:
      "Search the web and get back a short answer plus sources. Fast, a few seconds: for a quick lookup, not research. A broad or multi-source question is not answered by searching here again and again: give it to `web_research`, which reads the pages and answers a report with sources. Runs on the signed-in person's own model account. Only an agent whose own model cannot search the web is given this tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for" },
        limit: { type: "integer", description: "Max results to return (default 8)" },
        recency: { type: "string", enum: ["day", "week", "month", "year"], description: "Restrict results to this recency window" },
      },
      required: ["query"],
    },
  },
  {
    name: "web_research",
    description:
      "Research a broad or multi-source question: it plans searches, reads the pages themselves over several rounds, cross-checks, and answers a Markdown report with numbered sources. Takes minutes, within caps of rounds, pages, tokens and time; a run that hits one answers a partial report that says which. Runs on the signed-in person's own model account. A single fact is `web_search` or your own search, one page you have the address of is `web_fetch`. Put what the person is deciding in the question and what is already known or ruled out in context; never put a credential or private data in either.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "What to find out, with what it is for, the period, the market and the language of the sources that matter (one question per call)" },
        context: { type: "string", description: "What is already known or ruled out, and any limit on the sources (official ones only, the last year)" },
      },
      required: ["question"],
    },
  },
];

// `web_search` and `web_research` act as the person whose identity (audience `websearch`) the head put in the call, on their own model and
// account (`providers/person-jobs.mjs`). The tenant is read at each call, and a tenant that cannot be loaded (or none configured at all, a
// proof run next to the unit) answers a tool error while the service stays up: `web_fetch` needs no tenant.
const tenantNow = () => loadTenant(tenantDir());
const serviceKey = (tenant) => credentialReader(tenant)("WEBSEARCH_API_KEY");
const ledger = createJobLedger({ token: () => serviceKey(tenantNow()), log: (event) => process.stderr.write(`[websearch] ${JSON.stringify(event)}\n`) });
// The providers' keys are asked of the secrets broker when a call is made, where one runs; no copy of them is on this service's disk.
const jobs = createPersonJobs({ tenant: tenantNow, aud: "websearch", bearer: serviceKey, ledger, readCredentialFor: askingReader("websearch") });
const webSearch = createWebSearch({ jobs });
const webResearch = createWebResearch({ tenant: tenantNow, jobs });

async function callTool(name, args, headers) {
  // `web_fetch` reads no identity, and is no more theirs than the rest.
  if (isOutsideIdentity(headers)) return { isError: true, text: OUTSIDE_TOOL_REFUSAL };
  if (name === "web_search") {
    const query = String(args?.query ?? "").trim();
    if (!query) return { isError: true, text: "query is required" };
    return webSearch.webSearch({ query, limit: args?.limit, recency: args?.recency, round: args?.round === true }, headers);
  }
  if (name === "web_fetch") return webFetchTool(args);
  if (name === "web_research") return webResearch.webResearch(args, headers);
  return { isError: true, text: `unknown tool: ${name}` };
}

// --- JSON-RPC plumbing ---------------------------------------------------------------------

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

async function handleMessage(msg, headers) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return {
      body: rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "websearch", version: "1.0.0" },
      }),
    };
  }
  if (method === "notifications/initialized") {
    // A notification: no response body, just acknowledge receipt.
    return { notification: true };
  }
  if (method === "tools/list") {
    return { body: rpcResult(id, { tools: TOOLS }) };
  }
  if (method === "tools/call") {
    const { name, arguments: args } = params ?? {};
    const { isError, text, image, structured } = await callTool(name, args ?? {}, headers);
    return { body: rpcResult(id, { content: [{ type: "text", text }, ...(image ? [{ type: "image", ...image }] : [])], isError, ...(structured ? { structuredContent: structured } : {}) }) };
  }
  if (method === "ping") {
    return { body: rpcResult(id, {}) };
  }
  return { body: rpcError(id, -32601, `unknown method: ${method}`) };
}

// --- HTTP server -----------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const relay = createModelRelay({
  tenant: tenantNow,
  jobs,
  key: () => readServiceKey(join(clientsDir(), tenantNow().id), MODEL_RELAY_KEY_FILE),
  spendFile: process.env.VERA_RELAY_SPEND_FILE,
  log: (line) => process.stderr.write(`[websearch] ${line}\n`),
});

/** Every address the head names a person by; the relay counts by the one their call was signed with. */
const addressesOf = ({ email, addresses }) => [...new Set([email, ...addresses])];
// Erasing a person takes their own hour of research spending, which is kept in memory alone.
const erasure = createErasureRoute({
  tenant: () => {
    try {
      return tenantNow();
    } catch {
      return null;
    }
  },
  log: (line) => process.stderr.write(`[websearch] ${JSON.stringify(line)}\n`),
  erase: async (person) => ({ "research-allowance": outcome(addressesOf(person).filter((each) => relay.erasePerson(each)).length) }),
  remaining: async (person) => ({ "research-allowance": addressesOf(person).filter((each) => relay.holds(each)).length }),
});

const server = createServer(async (req, res) => {
  if (await erasure(req, res)) return;
  // The code reader's model calls have their own key and check it themselves.
  if (req.url === RELAY_PATH) {
    relay(req, res).catch((error) => {
      process.stderr.write(`[websearch] research relay: ${error.message}\n`);
      res.destroy();
    });
    return;
  }
  if (req.url !== PATH) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }

  const auth = req.headers.authorization || "";
  const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (presented !== TOKEN) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify(rpcError(null, -32000, "unauthorized")));
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify(rpcError(null, -32000, "method not allowed; this server does not support server-initiated streams")));
    return;
  }

  let msg;
  try {
    msg = JSON.parse(await readBody(req));
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify(rpcError(null, -32700, "parse error")));
    return;
  }

  let outcome;
  try {
    outcome = await handleMessage(msg, req.headers);
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify(rpcError(msg?.id ?? null, -32000, String(e.message || e))));
    return;
  }

  if (outcome.notification) {
    res.writeHead(202).end();
    return;
  }

  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(outcome.body));
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`websearch MCP server listening on http://${HOST}:${server.address().port}${PATH}\n`);
});
