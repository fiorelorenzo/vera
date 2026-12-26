// A temporary chat writes nothing to memory: the gate answers its writes itself (`vera/temporary`, `../../shared/temporary-chat.mjs`) and lets its reads through. The gate
// is the real one; Hindsight is a fake that records what reaches it. Invented memories only.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGate } from "./gate.mjs";
import { createConflictStore, pairKey } from "./conflicts.mjs";
import { TEMPORARY_META, TEMPORARY_REFUSAL } from "../../shared/temporary-chat.mjs";

// The call a temporary chat's head sends, shared with the head's spec (`MCP.temporaryChat.wire.spec.js`), which holds the head to it.
const MARKED = JSON.parse(readFileSync(new URL("../../shared/temporary-call.fixture.json", import.meta.url), "utf8"));
const HEAD_KEY = "h".repeat(40);
const PERSONAL = "sam";
const GROUP = "team-acme";

let fake;
let gate;
let dir;
let store;
let seen; // every request that reached the fake Hindsight, but the reading of a bank's policy

beforeEach(async () => {
  seen = [];
  dir = mkdtempSync(join(tmpdir(), "gate-temporary-"));
  store = createConflictStore(dir);
  fake = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text === "" ? null : JSON.parse(text);
      const json = (value) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url === "/v1/default/banks") return json({ banks: [{ bank_id: PERSONAL }, { bank_id: GROUP }] });
      if (req.url.endsWith("/config")) return json({ config: { memory_defense: { enabled: true } } });
      if (req.url.includes("/tags?")) return json({ items: [] });
      seen.push({ url: req.url, body });
      json({ jsonrpc: "2.0", id: body?.id ?? null, result: { content: [{ type: "text", text: "{}" }] } });
    });
  });
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  gate = await startGate({
    port: 0,
    hindsightUrl: `http://127.0.0.1:${fake.address().port}`,
    hindsightKey: "real-hindsight-key",
    headKey: HEAD_KEY,
    conflicts: store,
    voices: (agent) => ({ agent_chat: [], agent_acme: ["client:acme"] })[agent] ?? null,
  });
});

afterEach(async () => {
  await gate.close();
  await new Promise((resolve) => { fake.close(resolve); fake.closeAllConnections(); });
  rmSync(dir, { recursive: true, force: true });
});

const mcp = (bank, body, headers = {}) =>
  new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port: gate.port, path: `/mcp/${bank}/`, method: "POST", headers: { authorization: `Bearer ${HEAD_KEY}`, "content-type": "application/json", ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, json: text === "" ? null : JSON.parse(text) });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });

const rpc = (name, args, meta, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
const temporary = (agent = "agent_chat") => ({ ...MARKED._meta, "vera/agentId": agent });
const refusal = (res) => ({ status: res.status, isError: res.json.result?.isError, text: res.json.result?.content?.[0]?.text });
const REFUSED = { status: 200, isError: true, text: TEMPORARY_REFUSAL };

test("the call the head sends from a temporary chat is refused, on the personal and the group archive", async () => {
  for (const bank of [PERSONAL, GROUP]) assert.deepEqual(refusal(await mcp(bank, { jsonrpc: "2.0", id: 1, method: "tools/call", params: structuredClone(MARKED) })), REFUSED);
  assert.equal(seen.length, 0);
});

test("every memory write of a temporary chat is refused in words the voice can repeat, and nothing reaches Hindsight", async () => {
  for (const [bank, headers] of [[PERSONAL, {}], [GROUP, { "x-memory-tags": "by:sam" }]]) {
    for (const [name, args] of [["retain", { content: "the client posts on Tuesday" }], ["sync_retain", { content: "x" }], ["update_memory", { memory_id: "m1", content: "y" }], ["create_mental_model", { name: "n" }], ["refresh_mental_model", {}], ["a_tool_hindsight_adds_later", {}]]) {
      assert.deepEqual(refusal(await mcp(bank, rpc(name, args, temporary()), headers)), REFUSED, `${name} on ${bank}`);
    }
  }
  // A delegated voice writes to the same archive: the chat it works for is the same temporary one.
  assert.deepEqual(refusal(await mcp(PERSONAL, rpc("retain", { content: "z" }, temporary("agent_acme")))), REFUSED);
  assert.equal(seen.length, 0);
});

test("the gate's own two tools write nothing from a temporary chat: the question stays open and no correction is stored", async () => {
  const side = (id) => ({ id, text: id, type: "world", date: "2026-12-01T10:00:00Z", tags: [] });
  const id = pairKey("m1", "m2");
  store.update(PERSONAL, (data) => {
    data.records[id] = { id, a: side("m1"), b: side("m2"), class: "real_conflict", reason: "two days", priority: 0, state: "open", source: "scan", eligible: false, createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z" };
  });
  assert.deepEqual(refusal(await mcp(PERSONAL, rpc("answer_memory_conflict", { conflict_id: id, answer: "keep_a" }, temporary()))), REFUSED);
  assert.deepEqual(refusal(await mcp(PERSONAL, rpc("correct_memory", { memory_ids: ["m1"], text: "corrected" }, temporary()))), REFUSED);
  assert.equal(store.read(PERSONAL).records[id].state, "open");
  assert.equal(seen.length, 0);
});

test("a temporary chat still reads, and Hindsight never sees the mark", async () => {
  for (const [bank, name] of [[PERSONAL, "recall"], [GROUP, "reflect"], [PERSONAL, "list_memories"]]) {
    const res = await mcp(bank, rpc(name, { query: "posting day" }, temporary()));
    assert.equal(res.status, 200);
    assert.equal(res.json.result.isError, undefined, name);
  }
  assert.equal(seen.length, 3);
  assert.ok(!JSON.stringify(seen).includes(TEMPORARY_META));
});

test("an ordinary chat writes as before, the same call right after a temporary one included", async () => {
  await mcp(PERSONAL, rpc("retain", { content: "kept" }, temporary()));
  const res = await mcp(PERSONAL, rpc("retain", { content: "kept" }, { "vera/agentId": "agent_acme" }));
  assert.equal(res.json.result.isError, undefined);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].body.params.arguments, { content: "kept", tags: ["client:acme"] });
});

test("only the head's mark in _meta counts, and a batch that holds a temporary write is not run at all", async () => {
  await mcp(PERSONAL, rpc("retain", { content: "a", [TEMPORARY_META]: true }, { "vera/agentId": "agent_chat" }));
  assert.equal(seen.length, 1, "a tool argument is not the head's mark");
  const batch = await mcp(PERSONAL, [rpc("recall", { query: "q" }, temporary(), 1), rpc("retain", { content: "b" }, temporary(), 2)]);
  assert.equal(batch.json[0].error.code, -32001);
  assert.equal(batch.json[1].result.content[0].text, TEMPORARY_REFUSAL);
  assert.equal(seen.length, 1);
});
