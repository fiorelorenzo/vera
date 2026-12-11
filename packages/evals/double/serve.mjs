// The model double and the MCP double in one process on one loopback port (LOR-539, LOR-554).
// `aimock.json` (cwd) names the LLM fixture directory and the MCP tools; this file is the
// launcher because the stock CLI cannot be used for the MCP half: its `MCPMock` answers a
// `GET /mcp` with 404, and a Streamable HTTP client that holds a session reads a 404 as
// "session terminated" (LibreChat logs `404 with active session - session lost`, reconnects
// three times and opens its circuit breaker, so no tool call ever reaches the server). The spec
// answer for a server with no server-initiated stream is 405, which this adds in front of the
// unchanged `MCPMock`. Two more things the CLI cannot do are done here: every `tools/call` is
// recorded (`GET /__double/mcp-calls`, `DELETE` clears it), because "the write did not happen
// after a decline" is an assertion about the server, not about the model; and the process
// stays on 127.0.0.1.
//
// Run as `node serve.mjs --port 4410 [--aimock <dir of the installed package>]`. In the
// deterministic stack the package is bind-mounted at /aimock inside the head's own container
// (`packages/cli/lib/det-stack.mjs`); on the host the bare package name resolves.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { port: { type: "string" }, aimock: { type: "string" }, config: { type: "string", default: "aimock.json" } } });
const config = JSON.parse(readFileSync(values.config, "utf8"));
const port = Number(values.port ?? config.port ?? 0);
const { LLMock, MCPMock } = await import(values.aimock ? pathToFileURL(join(values.aimock, "dist", "index.js")).href : "@copilotkit/aimock");

const calls = [];
const mcpMounts = Object.entries(config.mcp.servers).map(([server, spec]) => {
  const mcp = new MCPMock({ serverInfo: spec.serverInfo });
  // A spec may carry three optional behaviours beyond a fixed `result` (none is part of the
  // tool definition the head sees): `failFirstCalls` N makes the first N calls answer an MCP
  // error result carrying `error` (a server that says it did nothing), `slowFirstCalls` N makes
  // the first N calls wait `delayMs` before answering (a response that outlasts the client).
  // Every call is journalled when it arrives, whatever it then does.
  for (const { result, error, failFirstCalls = 0, slowFirstCalls = 0, delayMs = 0, ...def } of spec.tools) {
    mcp.addTool(def);
    let seen = 0;
    mcp.onToolCall(def.name, async (args) => {
      calls.push({ server, tool: def.name, arguments: args ?? {}, at: new Date().toISOString() });
      seen++;
      if (seen <= failFirstCalls) throw new Error(error);
      if (seen <= slowFirstCalls) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return result;
    });
  }
  const mount = {
    async handleRequest(req, res, subPath) {
      if (req.method === "GET" && (subPath === "/" || subPath === "")) {
        res.writeHead(405, { Allow: "POST, DELETE" });
        res.end();
        return true;
      }
      return mcp.handleRequest(req, res, subPath);
    },
    health: () => mcp.health(),
    setJournal: (journal) => mcp.setJournal(journal),
    setRegistry: (registry) => mcp.setRegistry(registry),
  };
  return [spec.path, mount];
});

const callsMount = {
  async handleRequest(req, res, subPath) {
    if (subPath !== "/mcp-calls") return false;
    if (req.method === "DELETE") calls.length = 0;
    else if (req.method !== "GET") return false;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.method === "DELETE" ? { cleared: true } : calls));
    return true;
  },
};

const llm = new LLMock({ host: config.host ?? "127.0.0.1", port, strict: config.strict ?? true });
llm.loadFixtureDir(config.llm.fixtures);

// A parent's delegation names its child by the agent id the head minted, which no fixture can
// know ahead of time. A fixture writes `{{subagent:<agent name>}}` instead, and the request
// itself resolves it: the head lists every delegable type in the `subagent` tool's description
// as `- "<type>" (<name>): ...`, so the id is read from the very request being answered.
const SUBAGENT_PLACEHOLDER = /\{\{subagent:([^}]+)\}\}/g;
function subagentType(request, name) {
  const description = (request.tools ?? []).find((t) => t.function?.name === "subagent")?.function?.description ?? "";
  const type = new RegExp(`- "([^"]+)" \\(${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`).exec(description)?.[1];
  if (!type) throw new Error(`no subagent type named "${name}" among the tools of this request`);
  return type;
}
for (const fixture of llm.fixtures) {
  if (typeof fixture.response === "function" || !JSON.stringify(fixture.response).includes("{{subagent:")) continue;
  const template = JSON.stringify(fixture.response);
  fixture.response = (request) => JSON.parse(template.replace(SUBAGENT_PLACEHOLDER, (_m, name) => subagentType(request, name)));
}
for (const [path, mount] of mcpMounts) llm.mount(path, mount);
llm.mount("/__double", callsMount);
await llm.start();
console.log(`model double listening on ${llm.url}`);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => llm.stop().finally(() => process.exit(0)));
