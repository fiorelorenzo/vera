// LOR-777: the broker wants the head's service key before it starts anything, so the shim sends it with every ask.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { onLines } from "./lines.mjs";

const SHIM = join(dirname(fileURLToPath(import.meta.url)), "mcp-shim.mjs");
// A stdio MCP server that answers every request with an empty result.
const CHILD = `process.stdin.on("data", (d) => { for (const l of String(d).split("\\n")) { if (!l.trim()) continue; const m = JSON.parse(l); if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ok" }] } }) + "\\n"); } });`;
const BEARER = `bearer-${"b".repeat(40)}`;
const SERVICE_KEY = `service-${"k".repeat(40)}`;

async function runShim(env) {
  const seen = { list: [], ensure: [] };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.url === "/json/list") seen.list.push(req.headers.authorization ?? null);
      if (req.url === "/ensure") seen.ensure.push(req.headers["x-browser-gate-key"] ?? null);
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/json/list") return res.end("[]");
      if (req.url.endsWith("/policy")) return res.end(JSON.stringify({ classes: { gated: "^evaluate_script " }, risky: [] }));
      res.end(JSON.stringify({ ok: true, gated: false, approved: true, decisionId: "dec-1", allowed: true }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const shim = spawn(process.execPath, [SHIM, "--", process.execPath, "-e", CHILD, "--", "--browserUrl", `http://127.0.0.1:${port}`], {
    env: { ...process.env, BROWSER_BROKER_URL: `http://127.0.0.1:${port}/ensure`, BROWSER_GATE_URL: `http://127.0.0.1:${port}/browser-gate`, BROWSER_BROKER_TIMEOUT_MS: "2000", ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = [];
  onLines(shim.stdout, (line) => replies.push(JSON.parse(line)));
  const send = (m) => shim.stdin.write(`${JSON.stringify(m)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  // The call goes once the session is initialised: a call sent in the same breath as `initialize` can reach the shim before its child is listening.
  const initEnd = Date.now() + 5000;
  while (Date.now() < initEnd && !replies.some((r) => r.id === 1)) await new Promise((r) => setTimeout(r, 20));
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_pages", arguments: {} } });
  const end = Date.now() + 8000;
  while (Date.now() < end && seen.ensure.length === 0) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  shim.kill("SIGTERM");
  server.close();
  return seen;
}

test("the shim asks the broker with the head's service key", async () => {
  const seen = await runShim({ BROWSER_GATE_KEY: SERVICE_KEY, BROWSER_TOKEN: BEARER });
  assert.ok(seen.ensure.length >= 1, "the broker was asked");
  assert.ok(seen.ensure.every((k) => k === SERVICE_KEY));
});
