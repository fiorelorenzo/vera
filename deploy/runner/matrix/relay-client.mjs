// Run inside a run container: web search and memory through the relay's MCP routes with the run's key, and a host of the public internet.
import assert from "node:assert/strict";

const relay = process.env.MATRIX_RELAY;
const headers = { authorization: `Bearer ${process.env.MATRIX_RUN_KEY}`, "content-type": "application/json", accept: "application/json, text/event-stream" };

async function call(path, method, params, id = 1) {
  const response = await fetch(`${relay}${path}`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(20_000) });
  assert.equal(response.status, 200, `${path} answers ${response.status}`);
  return (await response.json()).result;
}

for (const [path, tool] of [["/api/machines/remote/connectors/websearch/mcp", "web_search"], ["/api/machines/remote/memory/mcp", "recall"]]) {
  await call(path, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "matrix", version: "1" } });
  assert.deepEqual((await call(path, "tools/list", {})).tools.map((t) => t.name), [tool]);
  console.log((await call(path, "tools/call", { name: tool, arguments: { query: "the matrix" } })).content[0].text);
}
const internet = await fetch("https://api.github.com/zen", { signal: AbortSignal.timeout(20_000), headers: { "user-agent": "vera-runner-matrix" } });
console.log(`the public internet answers ${internet.status}`);
