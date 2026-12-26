import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmMemory, createConflictStore } from "./conflicts.mjs";
import { startGate } from "./gate.mjs";

const HEAD_KEY = "h".repeat(32);
const BANK = "vera-owner";
const MINE = `access:${"a".repeat(16)}`;
const OTHERS = `access:${"b".repeat(16)}`;
const PREFIX = `access-${"a".repeat(16)}-`;

const memory = (id, tags, more = {}) => ({ id, type: "world", tags, state: "valid", ...more });

/** Which memories a tag filter answers, as Hindsight 1.2.1 does: `any` and `all` also answer every memory with no tag. */
function matches(tags, wanted, mode) {
  const holds = mode.startsWith("all") ? tags.includes(wanted) : tags.some((tag) => tag === wanted);
  return holds || (!mode.endsWith("_strict") && tags.length === 0);
}

/** A Hindsight that lists by type, tag, match mode and state, changes a memory's state and lists the saves it has yet to do. */
async function hindsight(t, memories, { operations = [], onPatch = () => {} } = {}) {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://h.invalid");
      const q = url.searchParams;
      const page = (all) => all.slice(Number(q.get("offset") ?? 0), Number(q.get("offset") ?? 0) + Number(q.get("limit") ?? 100));
      const json = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const one = /\/memories\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && url.pathname.endsWith("/memories/list")) {
        const found = memories.filter((m) => m.type === q.get("type") && m.state === q.get("state") && matches(m.tags, q.get("tags"), q.get("tags_match") ?? "any"));
        return json(200, { items: page(found), total: found.length });
      }
      if (req.method === "GET" && url.pathname.endsWith("/operations")) {
        return json(200, { operations: page(operations.filter((o) => o.status === q.get("status"))) });
      }
      if (req.method === "PATCH" && one) {
        const found = memories.find((m) => m.id === one[1]);
        if (!found) return json(404, {});
        const body = JSON.parse(raw);
        found.state = body.state;
        found.invalidation_reason = body.state === "invalidated" ? body.reason : null;
        try {
          onPatch(found);
        } catch {
          /* Not a 5xx: the client retries those, which takes longer than the gate waits. */
          return json(400, {});
        }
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

async function gateOn(t, memories, { hooks, ...options } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "forgotten-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createConflictStore(dir);
  const gate = await startGate({ port: 0, hindsightUrl: await hindsight(t, memories, hooks), hindsightKey: "k", headKey: HEAD_KEY, conflicts: store, ...options });
  t.after(() => gate.close());
  const ask = async (method, query = "", body, key = HEAD_KEY) => {
    const res = await fetch(`http://127.0.0.1:${gate.port}/remembered/${BANK}${query}`, { method, headers: { authorization: `Bearer ${key}` }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { ask, store, dir, counts: async () => (await ask("GET", `?tag=${MINE}&tag=${OTHERS}`)).body.counts, remove: () => ask("POST", "", { tag: MINE, action: "remove" }) };
}

test("what one access saved is removed and put back; what has no tag, another access's and what the person made theirs stay", async (t) => {
  const many = Array.from({ length: 150 }, (_, n) => memory(`w${n}`, [MINE, "app:claude-code"]));
  const memories = [
    ...many,
    memory("e1", [MINE], { type: "experience" }),
    memory("untagged", []),
    memory("untagged-too", [], { type: "experience" }),
    memory("other", [OTHERS, "app:claude-code"]),
    memory("corrected-before", [MINE], { state: "invalidated", invalidation_reason: "corrected: moved" }),
    memory("confirmed", [MINE]),
    memory("edited", [MINE], { edited_at: "2026-01-02T00:00:00Z" }),
  ];
  const state = (id) => memories.find((m) => m.id === id).state;
  const { ask, store, counts, remove } = await gateOn(t, memories);
  confirmMemory(store, BANK, "confirmed");

  assert.deepEqual((await counts())[MINE], { saved: 151, removed: 0, saving: false });
  assert.deepEqual((await remove()).body, { saved: 0, removed: 151, saving: false });
  for (const id of ["untagged", "untagged-too", "other", "confirmed", "edited"]) assert.equal(state(id), "valid", id);
  assert.deepEqual((await ask("POST", "", { tag: MINE, action: "restore" })).body, { saved: 151, removed: 0, saving: false });
  assert.equal(state("corrected-before"), "invalidated", "what was corrected before stays so");
  assert.deepEqual((await counts())[OTHERS], { saved: 1, removed: 0, saving: false });

  assert.equal((await ask("POST", "", { tag: "app:claude-code", action: "remove" })).status, 400);
  assert.equal((await ask("GET", `?tag=${MINE}`, undefined, "x".repeat(32))).status, 401);
});

test("a save still being extracted is waited for, and asking again while it goes on is no error", async (t) => {
  const memories = [memory("w1", [MINE])];
  const operations = [{ status: "processing", document_id: `${PREFIX}late` }];
  const { ask, counts, remove } = await gateOn(t, memories, { hooks: { operations } });
  assert.equal((await counts())[MINE].saving, true);
  assert.equal((await counts())[OTHERS].saving, false);
  const first = await remove();
  assert.deepEqual([first.status, first.body.working], [202, true]);
  const again = await remove();
  assert.deepEqual([again.status, again.body.working], [202, true]);
  assert.equal((await ask("POST", "", { tag: MINE, action: "restore" })).status, 409, "no undo while it removes");
  memories.push(memory("late", [MINE]));
  operations.length = 0;
  for (let n = 0; n < 50 && (await counts())[MINE].working; n += 1) await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual((await counts())[MINE], { saved: 0, removed: 2, saving: false });
});

test("an archive erased in the middle of a removal is not written again, and a paused one says so", async (t) => {
  let erased = false;
  let dir;
  const memories = [memory("w1", [MINE]), memory("w2", [MINE])];
  const gate = await gateOn(t, memories, {
    gone: () => erased,
    hooks: {
      onPatch: () => {
        erased = true;
        rmSync(join(dir, `${BANK}.json`), { force: true });
      },
    },
  });
  dir = gate.dir;
  await gate.remove();
  assert.equal(existsSync(join(dir, `${BANK}.json`)), false);
  assert.equal(memories.filter((m) => m.state === "invalidated").length, 1);

  const paused = await gateOn(t, [memory("w1", [MINE])], { pauses: { isPaused: () => true, status: () => ({ paused: true }) } });
  assert.equal((await paused.ask("GET", `?tag=${MINE}`)).status, 423);
  assert.equal((await paused.remove()).status, 423);
});

test("a removal that fails says so on the access and in the log, and removing again after an undo takes the same ones", async (t) => {
  const memories = [memory("w1", [MINE])];
  const logged = [];
  let broken = true;
  const { ask, counts, remove } = await gateOn(t, memories, {
    log: (event) => logged.push(event),
    hooks: {
      onPatch: () => {
        if (broken) throw new Error("boom");
      },
    },
  });
  assert.equal((await remove()).status, 502);
  assert.equal((await counts())[MINE].failed, true);
  assert.equal(logged.length, 1);
  broken = false;
  memories[0].state = "valid";
  assert.deepEqual((await remove()).body, { saved: 0, removed: 1, saving: false });
  await ask("POST", "", { tag: MINE, action: "restore" });
  assert.deepEqual((await remove()).body, { saved: 0, removed: 1, saving: false });
});
