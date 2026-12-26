// A browser mount hands its own profile's screen over. A real shim process in front of a fake browser server, talking to a fake escalation
// service. What is asserted is what leaves the process: which tools the model is offered, and which request the escalation service receives.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { signIdentity, verifyIdentity } from "../src/secrets/identity.mjs";
import { testIdentity } from "../src/secrets/identity.fixture.mjs";
import { readServiceIdentityKey } from "../src/secrets/identity-service.mjs";
import { onLines } from "./lines.mjs";

const SHIM = join(dirname(fileURLToPath(import.meta.url)), "mcp-shim.mjs");
const KEYS = testIdentity("t");
/** What the head puts in a call's `_meta` for the handoff tools. */
const SIGNED = signIdentity({ uid: "u-1", email: "sam@example.com", aud: "escalation" }, KEYS.head, { ttlSec: 300 });
const signedMeta = (extra = {}) => ({ "vera/handoff-identity": SIGNED, ...extra });
const BEARER = `gate-${"d".repeat(40)}`;
const CONVERSATION = "0c8a6a3e-2f1d-4b7a-9d55-3f6f2c1a7e10";

// The browser server: lists one tool and answers every call with the name it was asked for.
const FAKE_BROWSER = `
process.stdin.on("data", (d) => { for (const l of String(d).split("\\n")) { if (!l.trim()) continue; const m = JSON.parse(l);
  if (m.id === undefined) continue;
  const result = m.method === "tools/list" ? { tools: [{ name: "list_pages", inputSchema: { type: "object", properties: {} } }] } : { content: [{ type: "text", text: m.params.name === "dump_env" ? JSON.stringify(process.env) : "browser:" + m.params.name }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n"); } });
`;

/** The escalation service's handoff surface, as far as a client can see it: every request is recorded; the tool answers with what it was called with. */
async function fakeDispatch() {
  const requests = [];
  const known = new Set();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const msg = body ? JSON.parse(body) : {};
      requests.push({ url: req.url, headers: req.headers, msg });
      res.setHeader("content-type", "application/json");
      if (msg.method === "initialize") {
        const sid = `session-${requests.filter((r) => r.msg.method === "initialize").length}`;
        known.add(sid);
        res.setHeader("mcp-session-id", sid);
        return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "dispatch" } } }));
      }
      if (msg.method === "notifications/initialized") return void res.writeHead(202).end();
      // Like the real service: an id it does not hold is a 404, which is what makes the client open a new session.
      if (!known.has(req.headers["mcp-session-id"])) return void res.writeHead(404).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "Session not found" } }));
      const text = msg.params.name === "request_handoff" ? JSON.stringify({ granted: true, deadline: "2026-11-09T10:00:00Z" }) : JSON.stringify({ closed: true });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }], isError: false } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { requests, port: server.address().port, forgetSessions: () => known.clear(), close: () => server.close() };
}

async function withShim(t, { flags = [], env = {} }, fn) {
  const dispatch = await fakeDispatch();
  const shim = spawn(process.execPath, [SHIM, ...flags, "--", process.execPath, "-e", FAKE_BROWSER, "--", "--browserUrl", "http://127.0.0.1:1"], {
    env: {
      ...process.env,
      BROWSER_GATE_URL: "http://127.0.0.1:1/browser-gate",
      BROWSER_BROKER_URL: "http://127.0.0.1:1/ensure",
      BROWSER_BROKER_TIMEOUT_MS: "300",
      BROWSER_CONTROL_TIMEOUT_MS: "300",
      BROWSER_INITIATOR: "person",
      BROWSER_HANDOFF_URL: `http://127.0.0.1:${dispatch.port}/handoff/studio`,
      BROWSER_GATE_KEY: BEARER,
      BROWSER_USER_ID: "u-1",
      ...env,
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = new Map();
  onLines(shim.stdout, (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined) replies.set(msg.id, msg);
  });
  t.after(() => {
    shim.kill();
    dispatch.close();
  });
  const ask = async (id, method, params) => {
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const deadline = Date.now() + 8000;
    while (!replies.has(id)) {
      if (Date.now() > deadline) throw new Error(`no reply to ${method}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    return replies.get(id).result;
  };
  await ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  return fn({ ask, dispatch });
}

const names = (result) => result.tools.map((tool) => tool.name);
const textOf = (result) => result.content.map((c) => c.text).join("\n");

test("the handoff tools are offered with --handoff-tools and by nothing else", async (t) => {
  await withShim(t, { flags: ["--handoff-tools"] }, async ({ ask }) => {
    const listed = await ask(2, "tools/list", {});
    assert.deepEqual(names(listed), ["list_pages", "request_handoff", "end_handoff"]);
    const request = listed.tools.find((tool) => tool.name === "request_handoff");
    assert.deepEqual(Object.keys(request.inputSchema.properties), ["reason", "steps", "page"], "no profile argument: the mount's profile is not the model's to name");
    assert.deepEqual(request.inputSchema.required, ["reason"]);
  });
  await withShim(t, { flags: ["--secret-tools", "--page-frames"] }, async ({ ask, dispatch }) => {
    assert.ok(!names(await ask(2, "tools/list", {})).some((name) => name.endsWith("_handoff")), "the other two switches do not offer them");
    const called = await ask(3, "tools/call", { name: "request_handoff", arguments: { reason: "log in" } });
    assert.equal(textOf(called), "browser:request_handoff", "without the flag the name is the browser server's to answer");
    assert.equal(dispatch.requests.length, 0, "and the escalation service is never asked");
  });
});

test("request_handoff and end_handoff ask the escalation service for the mount's own profile and nothing else", async (t) => {
  await withShim(t, { flags: ["--handoff-tools"] }, async ({ ask, dispatch }) => {
    const granted = await ask(2, "tools/call", {
      name: "request_handoff",
      // A profile, a person and an address the model made up: none of them is read.
      arguments: { reason: "the portal wants a code", page: "https://portal.example.com/login", profile: "main", userId: "someone-else", url: "http://127.0.0.1:8319/mcp" },
      _meta: signedMeta({ "librechat/conversationId": CONVERSATION, "librechat/toolCallId": "call-1" }),
    });
    assert.equal(granted.isError, false);
    assert.deepEqual(JSON.parse(textOf(granted)), { granted: true, deadline: "2026-11-09T10:00:00Z" }, "the service's own answer reaches the model as it is");
    const closed = await ask(3, "tools/call", { name: "end_handoff", arguments: { profile: "main" }, _meta: signedMeta() });
    assert.deepEqual(JSON.parse(textOf(closed)), { closed: true });

    assert.deepEqual([...new Set(dispatch.requests.map((r) => r.url))], ["/handoff/studio"], "every request goes to the one profile's surface");
    const calls = dispatch.requests.filter((r) => r.msg.method === "tools/call");
    assert.deepEqual(calls.map((r) => [r.msg.params.name, r.msg.params.arguments]), [
      ["request_handoff", { reason: "the portal wants a code", page: "https://portal.example.com/login" }],
      ["end_handoff", {}],
    ]);
    assert.equal(calls[0].msg.params._meta["librechat/conversationId"], CONVERSATION, "the chat the screen is announced in");
    assert.equal(calls[0].msg.params._meta["librechat/toolCallId"], undefined);
    for (const { headers } of dispatch.requests) {
      assert.equal(headers.authorization, `Bearer ${BEARER}`);
      const who = verifyIdentity(headers["x-vera-identity"], readServiceIdentityKey("t"), { aud: "escalation" });
      assert.deepEqual([who.ok, who.identity?.userId, who.identity?.email], [true, "u-1", "sam@example.com"], "the person of the call, as the head signed it");
    }
    assert.deepEqual(dispatch.requests.map((r) => r.msg.method), ["initialize", "notifications/initialized", "tools/call", "tools/call"], "one session, reused");
  });
});

test("a handoff call after the service forgot the session opens a new one and goes through", async (t) => {
  await withShim(t, { flags: ["--handoff-tools"] }, async ({ ask, dispatch }) => {
    assert.deepEqual(JSON.parse(textOf(await ask(2, "tools/call", { name: "end_handoff", arguments: { profile: "main" }, _meta: signedMeta() }))), { closed: true });
    dispatch.forgetSessions();
    const again = await ask(3, "tools/call", { name: "end_handoff", arguments: { profile: "main" }, _meta: signedMeta() });
    assert.equal(again.isError, false);
    assert.deepEqual(JSON.parse(textOf(again)), { closed: true });
    assert.equal(dispatch.requests.filter((r) => r.msg.method === "initialize").length, 2, "one new session after the 404");
  });
});

test("a mount that cannot tell whose chat it is, or where to ask, asks nobody", async (t) => {
  const refused = async (env, meta = signedMeta()) =>
    withShim(t, { flags: ["--handoff-tools"], env }, async ({ ask, dispatch }) => {
      const result = await ask(2, "tools/call", { name: "request_handoff", arguments: { reason: "log in" }, _meta: meta });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /Tell the person and stop/);
      assert.equal(dispatch.requests.length, 0);
    });
  await refused({}, {});
  await refused({ BROWSER_HANDOFF_URL: "" });
});

test("the browser server the shim spawns never receives the handoff address, the person or their signed identity", async (t) => {
  // With the tools on, and with them off (the variables are the shim's own either way); the rest of the environment is the child's as before.
  for (const flags of [["--handoff-tools"], []]) {
    await withShim(t, { flags, env: { BROWSER_TOKEN: "browser-bearer", BROWSER_GATE_KEY: "gate-key" } }, async ({ ask }) => {
      const seen = JSON.parse(textOf(await ask(2, "tools/call", { name: "dump_env", arguments: {} })));
      for (const name of ["BROWSER_HANDOFF_URL", "BROWSER_USER_ID"]) assert.equal(name in seen, false, `${name} reached the child (flags: ${flags.join(" ") || "none"})`);
      assert.equal(JSON.stringify(seen).includes(BEARER), false, "no value either, under any name");
      assert.deepEqual([seen.BROWSER_TOKEN, seen.BROWSER_GATE_KEY, seen.BROWSER_INITIATOR], ["browser-bearer", "gate-key", "person"], "what the child does need is still there");
    });
  }
});
