// The hook sends the head's signature of the person of the run, asked at the call, and nothing it was not given.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { buildHook } from "./chat-approval-hook.mjs";

const call = { toolName: "fill_mcp_browser", toolInput: { uid: "1_3" }, toolUseId: "toolu_1" };

async function run(t, context) {
  const headers = [];
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      headers.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision: "allow" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const hook = buildHook({ gateUrl: `http://127.0.0.1:${server.address().port}/browser-gate`, servers: { browser: 9391 } }, { env: { BROWSER_GATE_KEY: "k".repeat(64) } })(context);
  await hook(call);
  return headers[0];
}

const signer = (uid) => (audience) => `signed:${uid}:${audience}`;

test("each preflight carries its own run's identity, signed for the escalation service", async (t) => {
  const a = await run(t, { userId: "uA", identityFor: signer("uA"), conversationId: "c1" });
  const b = await run(t, { userId: "uB", identityFor: signer("uB"), conversationId: "c2" });
  assert.equal(a["x-vera-identity"], "signed:uA:escalation");
  assert.equal(b["x-vera-identity"], "signed:uB:escalation");
  assert.equal(a["x-browser-gate-key"], "k".repeat(64));
});

test("a run the head cannot sign for sends no identity header", async (t) => {
  assert.equal("x-vera-identity" in (await run(t, { userId: "uA", identityFor: () => "" })), false);
  assert.equal("x-vera-identity" in (await run(t, { userId: "uA" })), false);
});
