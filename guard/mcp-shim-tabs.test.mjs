// What the shim tells the broker about a turn's tabs (`--turn-tabs`): which conversation used the profile, the tabs its
// calls opened, the ones the voice keeps and the ones it typed into. A real shim in front of the fake browser server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./free-port.fixture.mjs";
import { onLines } from "./lines.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM = join(HERE, "mcp-shim.mjs");
const FAKE = join(HERE, "fake-devtools.fixture.mjs");

async function withShim(t, flags, fn) {
  const cdpPort = await freePort();
  const seen = [];
  const host = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.url === "/tabs" || req.url === "/ensure") seen.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url.endsWith("/control") ? { allowed: true } : { ok: true, approved: true, gated: false, decisionId: "d" }));
    });
  });
  await new Promise((r) => host.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${host.address().port}`;
  const shim = spawn(process.execPath, [SHIM, ...flags, "--", process.execPath, FAKE, "--browserUrl", `http://127.0.0.1:${cdpPort}`], {
    env: { ...process.env, BROWSER_GATE_URL: `${base}/browser-gate`, BROWSER_BROKER_URL: `${base}/ensure`, FAKE_PAGE_ROUTING: "1" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = new Map();
  onLines(shim.stdout, (line) => {
    const m = JSON.parse(line);
    replies.set(m.id, m);
  });
  t.after(() => {
    shim.kill();
    host.close();
  });
  for (const until = Date.now() + 10_000; ; await new Promise((r) => setTimeout(r, 50))) {
    try {
      await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      break;
    } catch {
      if (Date.now() > until) throw new Error("the fake browser never listened");
    }
  }
  let seq = 0;
  const rpc = async (method, params) => {
    const id = ++seq;
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    for (const until = Date.now() + 10_000; !replies.has(id); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > until) throw new Error(`no reply to ${method}`);
    return replies.get(id).result;
  };
  const call = (name, args, conversation = "conv-1") => rpc("tools/call", { name, arguments: args, ...(conversation ? { _meta: { "librechat/conversationId": conversation } } : {}) });
  return fn({ rpc, call, seen, tabs: () => seen.filter((s) => s.url === "/tabs").map((s) => s.body) });
}

const textOf = (result) => result.content.map((c) => c.text).join("\n");

test("a new tab is reported under the call's conversation, a kept one and a typed one too", async (t) => {
  await withShim(t, ["--turn-tabs"], async ({ rpc, call, seen, tabs }) => {
    const list = await rpc("tools/list", {});
    assert.ok(list.tools.some((x) => x.name === "keep_page"));
    await call("new_page", { url: "https://portal.client.example/login" });
    assert.equal(seen.find((s) => s.url === "/ensure").body.conversation, "conv-1");
    assert.deepEqual(tabs().map((b) => [b.conversation, b.opened]), [["conv-1", ["P2"]]]);
    await call("take_snapshot", { pageId: 2 });
    await call("fill", { pageId: 2, uid: "1_1", value: "sam" });
    assert.deepEqual(tabs().at(-1).typed, ["P2"]);
    const kept = await call("keep_page", { pageId: 2 });
    assert.match(textOf(kept), /Kept/);
    assert.deepEqual(tabs().at(-1).kept, ["P2"]);
    assert.equal((await call("keep_page", { pageId: 99 })).isError, true);
  });
});

test("a call with no conversation reports nothing, and without the flag there is no keep_page", async (t) => {
  await withShim(t, ["--turn-tabs"], async ({ call, seen, tabs }) => {
    await call("new_page", { url: "https://portal.client.example/login" }, null);
    assert.deepEqual(tabs(), []);
    assert.equal("conversation" in seen.find((s) => s.url === "/ensure").body, false);
  });
  await withShim(t, [], async ({ rpc, call, tabs }) => {
    assert.equal((await rpc("tools/list", {})).tools.some((x) => x.name === "keep_page"), false);
    await call("new_page", { url: "https://portal.client.example/login" });
    assert.deepEqual(tabs(), []);
  });
});
