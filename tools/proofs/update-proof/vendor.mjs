// A connector of somebody else's, for the update proof: an MCP server over streamable HTTP with one tool, which `POST /down` makes answer 500 to everything
// and `POST /up` brings back. It asks for a bearer, as a real one does.
//
//   node tools/proofs/update-proof/vendor.mjs <port>
import { createServer } from "node:http";

let down = false;
const port = Number(process.argv[2]);

createServer((req, res) => {
  let data = "";
  req.on("data", (chunk) => (data += chunk));
  req.on("end", () => {
    const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(body === undefined ? "" : JSON.stringify(body));
    if (req.url === "/down" || req.url === "/up") {
      down = req.url === "/down";
      return send(200, { down });
    }
    if (down) return send(500, { title: "the vendor is down" });
    if (!req.headers.authorization?.startsWith("Bearer ")) return send(401, { title: "no key" });
    if (req.method !== "POST") return send(405);
    const { id, method, params } = JSON.parse(data);
    if (id === undefined) return send(202);
    const results = {
      initialize: { protocolVersion: params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "vendor", version: "1" } },
      "tools/list": { tools: [{ name: "find_parts", description: "Finds a part in the vendor's list.", inputSchema: { type: "object", properties: {} } }] },
      "tools/call": { content: [{ type: "text", text: "no parts" }] },
      ping: {},
    };
    return send(200, { jsonrpc: "2.0", id, ...(results[method] ? { result: results[method] } : { error: { code: -32601, message: "no such method" } }) });
  });
}).listen(port, "0.0.0.0", () => console.log(`vendor listening on ${port}`));
