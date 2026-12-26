import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConflictStore } from "./conflicts.mjs";
import { startGate } from "./gate.mjs";

const HEAD_KEY = "h".repeat(32);
const BANK = "vera-owner";
const MINE = `access:${"a".repeat(16)}`;
const OTHERS = `access:${"b".repeat(16)}`;

/** A Hindsight that lists by type, tag and state, and changes a memory's state. */
async function hindsight(t, memories) {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://h.invalid");
      const json = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const one = /\/memories\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && url.pathname.endsWith("/memories/list")) {
        const q = url.searchParams;
        const found = memories.filter((m) => m.type === q.get("type") && m.tags.includes(q.get("tags")) && m.state === q.get("state"));
        return json(200, { items: found.slice(0, Number(q.get("limit"))), total: found.length });
      }
      if (req.method === "PATCH" && one) {
        const memory = memories.find((m) => m.id === one[1]);
        if (!memory) return json(404, {});
        memory.state = JSON.parse(raw).state;
        return json(200, {});
      }
      /* The bank and its Memory Defense, which the gate reads before a write. */
      return json(200, { banks: [{ bank_id: BANK }], config: {}, overrides: {} });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test("what one access saved is counted, removed and put back, and another's is untouched", async (t) => {
  const memory = (id, type, tags, state = "valid") => ({ id, type, tags, state });
  const many = Array.from({ length: 150 }, (_, n) => memory(`w${n}`, "world", [MINE, "app:claude-code"]));
  const memories = [...many, memory("e1", "experience", [MINE]), memory("corrected", "world", [MINE], "invalidated"), memory("other", "world", [OTHERS, "app:claude-code"])];
  const dir = mkdtempSync(join(tmpdir(), "forgotten-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gate = await startGate({ port: 0, hindsightUrl: await hindsight(t, memories), hindsightKey: "k", headKey: HEAD_KEY, conflicts: createConflictStore(dir) });
  t.after(() => gate.close());
  const ask = async (method, query = "", body, key = HEAD_KEY) => {
    const res = await fetch(`http://127.0.0.1:${gate.port}/remembered/${BANK}${query}`, { method, headers: { authorization: `Bearer ${key}` }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const counts = async () => (await ask("GET", `?tag=${MINE}&tag=${OTHERS}`)).body.counts;

  assert.deepEqual(await counts(), { [MINE]: { saved: 151, removed: 0 }, [OTHERS]: { saved: 1, removed: 0 } });
  assert.deepEqual((await ask("POST", "", { tag: MINE, action: "remove" })).body, { saved: 0, removed: 151 });
  assert.equal(memories.find((m) => m.id === "other").state, "valid");
  assert.deepEqual((await ask("POST", "", { tag: MINE, action: "restore" })).body, { saved: 151, removed: 0 });
  assert.equal(memories.find((m) => m.id === "corrected").state, "invalidated", "what was corrected before stays so");

  assert.equal((await ask("POST", "", { tag: "app:claude-code", action: "remove" })).status, 400);
  assert.equal((await ask("GET", `?tag=${MINE}`, undefined, "x".repeat(32))).status, 401);
});
