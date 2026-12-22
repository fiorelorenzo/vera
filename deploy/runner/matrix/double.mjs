// What a run reaches outside its container, stood in for by throwaway doubles, so the matrix needs no credential of any installation: the lease channel
// `vera-lease` speaks to, a git server that takes only the leased password, and the two MCP routes of the machine relay a run would use for web search and memory.
// Everything answers only the run's key (`MATRIX_RUN_KEY`). `GET /log` says what reached it.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RUN_KEY = process.env.MATRIX_RUN_KEY;
/** The password of the git server, handed out only as a lease. */
const GIT_PASSWORD = randomUUID();
const log = { leases: [], released: 0, pushes: [], calls: [] };

const root = mkdtempSync(join(tmpdir(), "double-"));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "double", GIT_AUTHOR_EMAIL: "double@example.com", GIT_COMMITTER_NAME: "double", GIT_COMMITTER_EMAIL: "double@example.com" } });
git("init", "-q", "-b", "main", "seed");
writeFileSync(join(root, "seed", "README.md"), "seed\n");
git("-C", "seed", "add", "README.md");
git("-C", "seed", "commit", "-q", "-m", "seed");
git("clone", "-q", "--bare", "seed", "repo.git");
git("-C", "repo.git", "config", "http.receivepack", "true");

const bearer = (req) => req.headers.authorization === `Bearer ${RUN_KEY}`;
const answer = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const read = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
};

function gitBackend(req, res, url) {
  const basic = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString("utf8");
  if (!basic.endsWith(`:${GIT_PASSWORD}`)) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="double"' });
    return res.end();
  }
  if (req.method === "POST" && url.pathname.endsWith("/git-receive-pack")) log.pushes.push(url.pathname);
  const child = spawn("git", ["http-backend"], {
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname.slice("/git".length),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      HTTP_GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
      REMOTE_USER: "run",
    },
  });
  req.pipe(child.stdin);
  let head = Buffer.alloc(0);
  let sent = false;
  child.stdout.on("data", (chunk) => {
    if (sent) return res.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    const headers = Object.fromEntries(head.subarray(0, end).toString("utf8").split("\r\n").map((line) => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()]));
    const status = Number.parseInt(headers.status ?? "200", 10);
    delete headers.status;
    res.writeHead(status, headers);
    res.write(head.subarray(end + 4));
    sent = true;
  });
  child.stdout.on("end", () => res.end());
}

const MCP_ROUTES = {
  "/api/machines/remote/connectors/websearch/mcp": { tool: "web_search", text: (input) => `one result for ${input.query}: https://example.com/` },
  "/api/machines/remote/memory/mcp": { tool: "recall", text: (input) => `one memory about ${input.query}` },
};

async function mcp(req, res, route) {
  if (!bearer(req)) return answer(res, 401, { error: "no key" });
  const message = JSON.parse(await read(req));
  if (message.id === undefined) {
    res.writeHead(202);
    return res.end();
  }
  log.calls.push(`${route.tool}:${message.method}`);
  const result =
    message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "double", version: "1" } }
      : message.method === "tools/list"
        ? { tools: [{ name: route.tool, inputSchema: { type: "object", properties: { query: { type: "string" } } } }] }
        : { content: [{ type: "text", text: route.text(message.params.arguments ?? {}) }] };
  answer(res, 200, { jsonrpc: "2.0", id: message.id, result });
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://double");
  if (url.pathname.startsWith("/git/")) return gitBackend(req, res, url);
  if (MCP_ROUTES[url.pathname]) return mcp(req, res, MCP_ROUTES[url.pathname]);
  if (url.pathname === "/log") return answer(res, 200, log);
  if (!bearer(req)) return answer(res, 401, { error: "no key" });
  if (req.method === "POST" && url.pathname === "/leases") {
    const { secret, host } = JSON.parse(await read(req));
    if (secret !== "git-push") return answer(res, 404, { error: "not granted" });
    log.leases.push({ secret, host: host ?? null });
    return answer(res, 201, { lease: { id: randomUUID() } });
  }
  if (req.method === "POST" && /^\/leases\/[\w-]+\/value$/.test(url.pathname)) return answer(res, 200, { value: GIT_PASSWORD, kind: "value", type: "token" });
  if (req.method === "POST" && /^\/leases\/[\w-]+\/release$/.test(url.pathname)) {
    log.released += 1;
    return answer(res, 200, {});
  }
  answer(res, 404, { error: "no such route" });
}).listen(8080, "0.0.0.0", () => console.log("double ready"));
