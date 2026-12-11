// LOR-511: `doctor` lists the tools of a server that opted into LOR-510's gate and fails its row
// for every advertised tool the tenant file leaves unclassified. The server here is an
// in-process HTTP MCP endpoint, so the real wire (initialize, tools/call, paged tools/list)
// is what is exercised.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServer } from "./lib/doctor.mjs";

/** `pages` is an array of tool arrays, served one per `tools/list` call via `nextCursor`. */
function startFakeMcp({ pages, auth = "Bearer right-token" }) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const msg = JSON.parse(body || "{}");
        res.setHeader("content-type", "application/json");
        if (msg.method === "notifications/initialized") {
          res.statusCode = 202;
          return res.end();
        }
        let result;
        if (msg.method === "initialize") {
          result = { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } };
        } else if (msg.method === "tools/call") {
          result = req.headers.authorization === auth ? { isError: false, content: [{ type: "text", text: "ok" }] } : { isError: true, content: [{ type: "text", text: "unauthorized" }] };
        } else if (msg.method === "tools/list") {
          const index = msg.params?.cursor ? Number(msg.params.cursor) : 0;
          result = { tools: pages[index], ...(index + 1 < pages.length ? { nextCursor: String(index + 1) } : {}) };
        } else {
          res.statusCode = 400;
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: "unknown method" } }));
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const tool = (name, annotations) => ({ name, inputSchema: { type: "object" }, ...(annotations ? { annotations } : {}) });

async function run(pages, serverOverrides = {}) {
  const fake = await startFakeMcp({ pages });
  const clientsDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "doctor-unclassified-"));
  mkdirSync(join(clientsDir, "t"), { recursive: true });
  writeFileSync(join(clientsDir, "t", "svc.token"), "right-token\n");
  const tenant = { id: "t", credentials: { SVC_TOKEN: "svc.token" }, servers: [] };
  const server = {
    name: "svc",
    auth: { kind: "header", header: "Authorization", ref: "SVC_TOKEN", scheme: "Bearer" },
    transport: { kind: "streamable-http", url: `http://127.0.0.1:${fake.address().port}/mcp` },
    healthcheck: { tool: "get_thing", args: {} },
    gateUnclassified: true,
    readTools: ["get_*", "list_*"],
    writeTools: ["create_*"],
    approval: { ask: ["delete_thing"], deny: [] },
    ...serverOverrides,
  };
  try {
    return await checkServer({ server, tenant, clientsDir, compose: "/nonexistent", checkEnvVarFn: () => ({ present: true }) });
  } finally {
    fake.close();
    rmSync(clientsDir, { recursive: true, force: true });
  }
}

test("a server whose every tool is read-, write- or approval-listed stays green", async () => {
  const result = await run([[tool("get_thing"), tool("list_things"), tool("create_thing"), tool("delete_thing")]]);
  assert.equal(result.status, "pass");
});

test("a tool nobody classified turns the row red, naming the tool and the server", async () => {
  const result = await run([[tool("get_thing"), tool("create_thing"), tool("launch_rocket")]]);
  assert.equal(result.status, "fail");
  assert.equal(result.name, "svc");
  assert.match(result.reason, /svc advertises 1 unclassified tool: launch_rocket;/);
});

test("a tool on a later tools/list page is still seen", async () => {
  const result = await run([[tool("get_thing")], [tool("list_things")], [tool("wipe_everything")]]);
  assert.equal(result.status, "fail");
  assert.match(result.reason, /wipe_everything/);
});

test("readOnlyHint does not classify a tool, but the row says where to put it", async () => {
  const result = await run([[tool("get_thing"), tool("peek_inside", { readOnlyHint: true })]]);
  assert.equal(result.status, "fail");
  assert.match(result.reason, /peek_inside \(readOnlyHint, add to readTools\)/);
});

test("a server that did not opt in is not held to classification", async () => {
  const result = await run([[tool("get_thing"), tool("launch_rocket")]], { gateUnclassified: false, readTools: [] });
  assert.equal(result.status, "pass");
});

test("a long list is truncated in the reason but counted in full", async () => {
  const many = Array.from({ length: 13 }, (_, i) => tool(`mystery_${i}`));
  const result = await run([[tool("get_thing"), ...many]]);
  assert.equal(result.status, "fail");
  assert.match(result.reason, /advertises 13 unclassified tools: .*and 3 more;/);
});
