// A server outside the installation that does not answer keeps nothing from being updated, restarted or changed (`outside-servers.mjs`). Driven here
// against server doubles: the real sync script against a fake head during an update or a settings change and after, `doctor`, the self-monitor and Settings' own retry.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { isOutsideServer, probeServer, readOutages, writeOutages } from "./outside-servers.mjs";
import { checkServers } from "./doctor.mjs";
import { outageRows, step, emptyState } from "../../services/self-monitor/self-monitor.mjs";
import { createOutsideRetry } from "../../services/settings/outside-retry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYNC = join(HERE, "..", "..", "render", "sync-agents.mjs");
const EXAMPLE = join(HERE, "..", "..", "..", "examples", "tenants", "example");
const scratch = mkdtempSync(join(tmpdir(), "outside-"));
const servers = [];
after(() => {
  for (const server of servers) server.close();
  rmSync(scratch, { recursive: true, force: true });
});

const listen = async (handler, host) => {
  const server = createServer(handler);
  servers.push(server);
  await new Promise((done) => server.listen(0, host, done));
  return server.address().port;
};

/**
 * A server somebody else runs. `mode` is what it does now: `up`, `down` (500 to everything), `refuse` (401). Addressed as 0.0.0.0, which reaches this
 * machine and reads as another's: the installation's own are on 127.0.0.1.
 */
async function vendor() {
  const double = { mode: "up", calls: 0, reinitialized: 0 };
  const port = await listen((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      double.calls += 1;
      if (double.mode === "down") return void res.writeHead(500, { "content-type": "application/problem+json" }).end('{"title":"Worker threw exception"}');
      if (double.mode === "busy") return void res.writeHead(429).end("slow down");
      if (double.mode === "errors") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(data).id, error: { message: "backend error" } }));
      if (double.mode === "refuse") return void res.writeHead(401).end("no");
      const { id, method } = JSON.parse(data);
      if (double.mode === "calls fail" && method === "tools/call") return void res.writeHead(503).end("busy");
      const result = method === "tools/list" ? { tools: [{ name: "find", inputSchema: {} }, { name: "send", inputSchema: {} }] } : method === "tools/call" ? { content: [] } : { protocolVersion: "2025-03-26", capabilities: {} };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  double.url = `http://0.0.0.0:${port}/mcp`;
  return double;
}

const entry = (name, url) => ({ name, transport: { kind: "streamable-http", url }, auth: { kind: "header", header: "Authorization", ref: "VENDOR_KEY", scheme: "Bearer" }, healthcheck: { tool: "find", args: {} }, chatMenu: false, timeout: 5000, identity: "example-workspace" });

/**
 * A tenant of one voice mounting `vendor`, the installation beside it, and a head double that lists a server's tools only while the server itself
 * answers, as the head's fresh read does.
 */
async function installation(double, { url = double.url } = {}) {
  const dir = mkdtempSync(join(scratch, "i-"));
  cpSync(EXAMPLE, join(dir, "tenant"), { recursive: true });
  const tenant = parse(readFileSync(join(dir, "tenant", "tenant.yaml"), "utf8"));
  const chat = tenant.voices.find((v) => v.id === "chat");
  Object.assign(chat, { servers: ["vendor"], eager: ["find_mcp_vendor"], keep: {}, deny: { vendor: ["send"] } });
  delete chat.subagents;
  tenant.voices = [chat];
  tenant.features = { ...tenant.features, memory: false };
  tenant.servers = [entry("vendor", url)];
  tenant.credentials = { ...tenant.credentials, VENDOR_KEY: "vendor.token" };
  writeFileSync(join(dir, "tenant", "tenant.yaml"), stringify(tenant));
  mkdirSync(join(dir, "clients", tenant.id), { recursive: true });
  writeFileSync(join(dir, "clients", tenant.id, "vendor.token"), "key\n", { mode: 0o600 });
  writeFileSync(join(dir, "librechat.yaml"), "endpoints:\n  agents:\n    toolApproval:\n      enabled: true\nmcpServers:\n  vendor:\n    type: streamable-http\n    url: " + url + "\n");
  writeFileSync(join(dir, "login"), "email: sync@example.com\npass: none\n");

  const agents = [];
  const send = (res, body, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
  const port = await listen((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      const at = new URL(req.url, "http://head");
      if (at.pathname === "/api/auth/login") return send(res, { token: "a.b.c" });
      if (at.pathname === "/api/user") return send(res, { id: "sync" });
      if (at.pathname === "/api/mcp/tools") return send(res, { servers: { vendor: { tools: double.mode === "up" || double.remembered ? [{ name: "find" }, { name: "send" }] : [] } } });
      if (at.pathname === "/api/mcp/vendor/reinitialize") double.reinitialized += double.mode === "up" ? 1 : 0;
      if (at.pathname === "/api/mcp/vendor/reinitialize") return send(res, { success: false, message: "Failed to reinitialize MCP server 'vendor'" });
      if (at.pathname.startsWith("/api/permissions/")) return send(res, { principals: [] });
      if (at.pathname === "/api/agents" && req.method === "GET") return send(res, { data: agents.filter((a) => (at.searchParams.get("category") ?? a.category) === a.category).map(({ tools, ...rest }) => rest), has_more: false });
      if (at.pathname === "/api/agents") {
        const agent = { category: "general", ...JSON.parse(data), id: `agent_${agents.length}`, _id: `_${agents.length}`, author: "sync" };
        agents.push(agent);
        return send(res, agent);
      }
      const [, id, expanded] = /^\/api\/agents\/([^/]+)(\/expanded)?$/.exec(at.pathname) ?? [];
      const agent = agents.find((a) => a.id === id);
      if (!agent) return send(res, {}, 404);
      if (req.method === "PATCH") Object.assign(agent, JSON.parse(data));
      // The plain read carries no tools, as the head's does not.
      const { tools, ...basic } = agent;
      return send(res, expanded || req.method === "PATCH" ? agent : basic);
    });
  }, "127.0.0.1");

  const env = { ...process.env, HOME: dir, VERA_TENANT_DIR: join(dir, "tenant"), VERA_CLIENTS_DIR: join(dir, "clients"), LIBRECHAT_CONFIG: join(dir, "librechat.yaml"), LIBRECHAT_CREDS: join(dir, "login"), VERA_AGENTS_STATE: join(dir, "agents.json"), LIBRECHAT_URL: `http://127.0.0.1:${port}` };
  const sync = async () => {
    const child = spawn(process.execPath, [SYNC, "--write"], { env, timeout: 60_000 });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    return { code: await new Promise((done) => child.on("close", done)), out };
  };
  const held = () => (agents.find((a) => a.category !== "own-base")?.tools ?? []).filter((key) => key.endsWith("_mcp_vendor"));
  return { dir, tenant, agents, sync, held };
}

test("an outside server that goes down keeps each agent its tools and the sync goes on; back, the next sync reads the true list", async () => {
  const double = await vendor();
  const install = await installation(double);
  const first = await install.sync();
  assert.equal(first.code, 0, first.out);
  assert.deepEqual(install.held(), ["find_mcp_vendor"]);

  double.mode = "down";
  const during = await install.sync();
  assert.equal(during.code, 0, during.out);
  assert.match(during.out, /warning: vendor does not answer \(it answers HTTP 500\), since .*keep the 1 tools/);
  assert.deepEqual(install.held(), ["find_mcp_vendor"], "kept, and the denied tool is not added");
  const since = readOutages(install.dir).down.vendor.since;
  await install.sync();
  assert.equal(readOutages(install.dir).down.vendor.since, since, "since when it first did not answer");

  // An agent made anew holds nothing: the last list the sync read is what is mounted.
  install.agents.length = 0;
  rmSync(join(install.dir, "agents.json"));
  const anew = await install.sync();
  assert.equal(anew.code, 0, anew.out);
  assert.deepEqual(install.held(), ["find_mcp_vendor"]);

  double.mode = "up";
  const back = await install.sync();
  assert.equal(back.code, 0, back.out);
  assert.equal(double.reinitialized, 1, "the head is told to connect again: one that started during the outage holds the server as failed");
  assert.match(back.out, /vendor answers again/);
  assert.deepEqual(readOutages(install.dir).down, {});
});

test("an \"every tool\" pin held from before a deny list does not get past it while the server is down", async () => {
  const double = await vendor();
  const install = await installation(double);
  await install.sync();
  install.agents.find((a) => a.category !== "own-base").tools = ["sys__all__sys_mcp_vendor"];
  double.mode = "down";
  const out = await install.sync();
  assert.equal(out.code, 0, out.out);
  assert.deepEqual(install.held(), ["find_mcp_vendor"]);
});

test("a server mounted for the first time that does not answer fails the change that adds it, naming it, and writes nothing", async () => {
  const double = await vendor();
  double.mode = "down";
  const install = await installation(double);
  const out = await install.sync();
  assert.notEqual(out.code, 0);
  assert.match(out.out, /vendor does not answer .* there is no list of its tools on record/);
  assert.equal(install.agents.length, 0);
});

test("a refusal of our key stops the sync and is said as a refusal", async () => {
  const double = await vendor();
  const install = await installation(double);
  await install.sync();
  double.mode = "refuse";
  const out = await install.sync();
  assert.notEqual(out.code, 0);
  assert.match(out.out, /vendor refused our key \(HTTP 401\)/);
  assert.deepEqual(install.held(), ["find_mcp_vendor"], "nothing was written");
});

test("a refusal stops the sync even where the head still lists the tools from memory", async () => {
  const double = await vendor();
  const install = await installation(double);
  await install.sync();
  Object.assign(double, { mode: "refuse", remembered: true });
  writeOutages(install.dir, { down: { vendor: { since: "2026-01-01T00:00:00.000Z", reason: "x" } }, tools: {} });
  const out = await install.sync();
  assert.notEqual(out.code, 0, out.out);
  assert.match(out.out, /vendor refused our key \(HTTP 401\)/);
  assert.doesNotMatch(out.out, /answers again/);
  assert.ok(readOutages(install.dir).down.vendor, "the record stays");
});

test("a key no header can carry is a fault of ours, not a server that does not answer, and is not written out", async () => {
  const double = await vendor();
  const install = await installation(double);
  writeFileSync(join(install.dir, "clients", install.tenant.id, "vendor.token"), "secret\nsecond\n");
  const tenant = { ...install.tenant, credentials: { VENDOR_KEY: "vendor.token" } };
  const verdict = await probeServer(tenant.servers[0], tenant, join(install.dir, "clients"));
  assert.equal(verdict.state, "up");
  assert.doesNotMatch(verdict.reason, /secret|second/);
});

test("a server too busy to take the call is down", async () => {
  const double = await vendor();
  double.mode = "busy";
  assert.equal((await probeServer({ name: "o", transport: { url: double.url }, auth: { kind: "oauth" } }, {}, scratch)).state, "down");
});

test("a connector that falls back to its pin because it does not answer says that", async () => {
  const double = await vendor();
  const install = await installation(double);
  const file = join(install.dir, "tenant", "tenant.yaml");
  const tenant = parse(readFileSync(file, "utf8"));
  const { healthcheck, ...server } = tenant.servers[0];
  tenant.servers = [{ ...server, auth: { kind: "oauth" }, gateUnclassified: true }];
  Object.assign(tenant.voices[0], { eager: [], deny: {} });
  writeFileSync(file, stringify(tenant));
  double.mode = "down";
  const out = await install.sync();
  assert.equal(out.code, 0, out.out);
  assert.match(out.out, /warning: vendor: it does not answer .* through the server pin/);
  assert.doesNotMatch(out.out, /has not signed in/);
});

test("a server of the installation's own that fails is an error as ever", async () => {
  const double = await vendor();
  const install = await installation(double, { url: double.url.replace("0.0.0.0", "127.0.0.1") });
  await install.sync();
  double.mode = "down";
  const out = await install.sync();
  assert.notEqual(out.code, 0);
  assert.match(out.out, /vendor exposes no tools after three attempts/);
});

test("whose a server is goes by where it is reached", () => {
  const tenant = { domain: "vera.example.com" };
  const at = (url, extra = {}) => isOutsideServer({ transport: { kind: "streamable-http", url }, ...extra }, tenant);
  assert.equal(at("https://mcp.vendor.example/mcp"), true);
  assert.equal(at("http://192.0.2.7:9000/mcp"), true);
  for (const own of ["http://127.0.0.1:8333/mcp", "http://hindsight:8888/mcp", "http://host.docker.internal:1/mcp", "https://vera.example.com/mcp"]) assert.equal(at(own), false, own);
  assert.equal(at("https://mcp.vendor.example/mcp", { hosted: { kind: "openwa" } }), false);
  assert.equal(isOutsideServer({ transport: { kind: "stdio", command: "x", args: [] } }, tenant), false);
});

test("no answer at all is down, and the sign-in a server asks of each person is not a refusal of ours", async () => {
  const gone = createServer();
  await new Promise((done) => gone.listen(0, "127.0.0.1", done));
  const { port } = gone.address();
  await new Promise((done) => gone.close(done));
  const oauth = { name: "o", transport: { url: `http://127.0.0.1:${port}/mcp` }, auth: { kind: "oauth" } };
  assert.equal((await probeServer(oauth, {}, scratch)).state, "down");
  const double = await vendor();
  double.mode = "refuse";
  assert.equal((await probeServer({ ...oauth, transport: { url: double.url } }, {}, scratch)).state, "up");
});

test("doctor warns about an outside server that does not answer and fails one that refuses our key", async () => {
  const double = await vendor();
  const install = await installation(double);
  const tenant = { ...install.tenant, credentials: { VENDOR_KEY: "vendor.token" } };
  const rows = () => checkServers({ tenant, clientsDir: join(install.dir, "clients"), compose: "unused", checkEnvVarFn: () => ({ present: true }), stateDir: install.dir });
  double.mode = "down";
  const [down] = await rows();
  assert.equal(down.status, "warn");
  assert.match(down.reason, /^does not answer \(it answers HTTP 500\)/);
  double.mode = "calls fail";
  const [calls] = await rows();
  assert.equal(calls.status, "warn");
  assert.match(calls.reason, /HTTP 503/);
  double.mode = "refuse";
  const [refused] = await rows();
  assert.equal(refused.status, "fail");
  assert.match(refused.reason, /refused our key/);
  writeOutages(install.dir, { down: { vendor: { since: "2026-01-01T00:00:00.000Z", reason: "x" } }, tools: {} });
  double.mode = "up";
  const [back] = await rows();
  assert.equal(back.status, "warn");
  assert.match(back.reason, /answers again/);
});

test("the self-monitor shows a server a sync could not read since that sync, and takes it back once one reads it", () => {
  const dir = mkdtempSync(join(scratch, "m-"));
  const since = "2026-01-01T00:00:00.000Z";
  writeOutages(dir, { down: { vendor: { since, reason: "it answers HTTP 500" } }, tools: {} });
  let state = step(emptyState(), outageRows(dir).map((row) => ({ ...row, group: "outage" })), { now: "2026-01-02T00:00:00.000Z", ran: ["outage"] });
  assert.equal(state.checks["vendor (no answer)"].status, "broken");
  assert.equal(state.checks["vendor (no answer)"].since, since);
  writeOutages(dir, { down: {}, tools: { vendor: { find: 1 } } });
  for (const now of ["2026-01-02T00:01:00.000Z", "2026-01-02T00:02:00.000Z"]) state = step(state, outageRows(dir).map((row) => ({ ...row, group: "outage" })), { now, ran: ["outage"] });
  assert.equal(state.checks["vendor (no answer)"].status, "ok");
});

test("Settings marks a server that answers again by refusing our key, and queues no sync for one that answers it with errors", async () => {
  const dir = mkdtempSync(join(scratch, "k-"));
  const since = "2026-01-01T00:00:00.000Z";
  writeOutages(dir, { down: { vendor: { since, reason: "x" } }, tools: {} });
  let verdict = { state: "refused", reason: "HTTP 401" };
  const queued = [];
  const look = createOutsideRetry({ stateDir: dir, clientsDir: dir, tenantNow: async () => ({ servers: [{ name: "vendor", auth: { kind: "header" } }] }), jobs: { list: () => [], enqueue: (job) => queued.push(job) }, probe: async () => verdict });
  await look();
  assert.deepEqual(readOutages(dir).down.vendor, { since, reason: "x", refused: true });
  verdict = { state: "up", reason: "initialize: backend error" };
  await look();
  assert.deepEqual(readOutages(dir).down.vendor, { since, reason: "x" });
  assert.equal(queued.length, 0);
});

test("Settings queues one sync once a server answers again, none while it does not or while a change is being applied", async () => {
  const dir = mkdtempSync(join(scratch, "r-"));
  writeOutages(dir, { down: { vendor: { since: "2026-01-01T00:00:00.000Z", reason: "x" } }, tools: {} });
  let state = "down";
  const queued = [];
  const running = [{ status: "running" }];
  let jobs = [];
  const look = createOutsideRetry({ stateDir: dir, clientsDir: dir, tenantNow: async () => ({ servers: [{ name: "vendor" }] }), jobs: { list: () => jobs, enqueue: (job) => queued.push(job) }, probe: async () => ({ state }) });
  assert.deepEqual(await look(), []);
  state = "up";
  jobs = running;
  assert.deepEqual(await look(), []);
  jobs = [];
  assert.deepEqual(await look(), ["vendor"]);
  assert.deepEqual(await look(), [], "not again for the same outage");
  assert.deepEqual(queued.map((job) => job.restart), ["sync"]);
});
