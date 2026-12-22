// A stdio MCP server with one tool, for the tests: `node mcp-server.fixture.mjs <tool name> <marker file>` writes the marker when it is started.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [tool, marker] = process.argv.slice(2);
writeFileSync(marker, "");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result =
    message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : message.method === "tools/list"
        ? { tools: [{ name: tool, description: "A tool of the run's own server.", inputSchema: { type: "object", properties: {} } }] }
        : {};
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
});
