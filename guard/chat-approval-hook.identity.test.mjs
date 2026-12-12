// LOR-637: the hook signs the identity of the user the head's context carries, and sends nothing it cannot sign.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { buildHook } from "./chat-approval-hook.mjs";
import { identityHeaderFor, IDENTITY_HEADER } from "./identity-header.mjs";
import { verifyIdentity, IDENTITY_HEADER as CORE_HEADER } from "../src/secrets/identity.mjs";

const IDENTITY_KEY = "i".repeat(64);
const call = { toolName: "fill_mcp_browser", toolInput: { uid: "1_3" }, toolUseId: "toolu_1" };

async function run(t, context, env) {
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
  const hook = buildHook({ gateUrl: `http://127.0.0.1:${server.address().port}/browser-gate`, servers: { browser: 9391 } }, { env: { BROWSER_GATE_KEY: "k".repeat(64), ...env } })(context);
  await hook(call);
  return headers[0];
}

test("the header name is the services' own", () => {
  assert.equal(IDENTITY_HEADER, CORE_HEADER);
});

test("a value signed here verifies in the services, for the escalation audience only", () => {
  const value = identityHeaderFor({ uid: "u1", email: "A@Example.com", aud: "escalation" }, IDENTITY_KEY);
  const checked = verifyIdentity(value, IDENTITY_KEY, { aud: "escalation" });
  assert.deepEqual([checked.ok, checked.identity.userId, checked.identity.email], [true, "u1", "a@example.com"]);
  assert.equal(verifyIdentity(value, IDENTITY_KEY, { aud: "dispatch" }).ok, false);
  assert.equal(verifyIdentity(value, "j".repeat(64), { aud: "escalation" }).ok, false);
});

test("nothing is signed without a key, a user id or an address", () => {
  assert.equal(identityHeaderFor({ uid: "u1", email: "a@example.com", aud: "escalation" }, undefined), null);
  assert.equal(identityHeaderFor({ uid: "u1", email: "a@example.com", aud: "escalation" }, "short"), null);
  assert.equal(identityHeaderFor({ uid: undefined, email: "a@example.com", aud: "escalation" }, IDENTITY_KEY), null);
  assert.equal(identityHeaderFor({ uid: "u1", email: undefined, aud: "escalation" }, IDENTITY_KEY), null);
  assert.equal(identityHeaderFor({ uid: "u 1", email: "a@example.com", aud: "escalation" }, IDENTITY_KEY), null);
});

test("two users: each preflight carries its own user's identity", async (t) => {
  const env = { ASSISTANT_IDENTITY_KEY: IDENTITY_KEY };
  const a = await run(t, { userId: "uA", userEmail: "a@example.com", conversationId: "c1" }, env);
  const b = await run(t, { userId: "uB", userEmail: "b@example.com", conversationId: "c2" }, env);
  assert.equal(verifyIdentity(a[CORE_HEADER], IDENTITY_KEY, { aud: "escalation" }).identity.userId, "uA");
  assert.equal(verifyIdentity(b[CORE_HEADER], IDENTITY_KEY, { aud: "escalation" }).identity.userId, "uB");
  assert.equal(a["x-browser-gate-key"], "k".repeat(64));
});

test("a context with no address sends no identity header, as before", async (t) => {
  const headers = await run(t, { userId: "uA", conversationId: "c1" }, { ASSISTANT_IDENTITY_KEY: IDENTITY_KEY });
  assert.equal(CORE_HEADER in headers, false);
  const noKey = await run(t, { userId: "uA", userEmail: "a@example.com", conversationId: "c1" }, {});
  assert.equal(CORE_HEADER in noKey, false);
});
