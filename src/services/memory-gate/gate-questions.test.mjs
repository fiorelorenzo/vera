import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGate } from "./gate.mjs";
import { createKey } from "./memory-keys.mjs";
import { createConflictStore } from "./conflicts.mjs";
import { createPauseStore } from "./pause.mjs";

const HINDSIGHT_KEY = "real-hindsight-key-never-seen-by-callers";
const HEAD_KEY = "h".repeat(40);
const NOW = Date.parse("2026-12-19T12:00:00Z");
const DAY = 86_400_000;
const ago = (days) => new Date(NOW - days * DAY).toISOString();

let fake;
let gate;
let dir;
let store;
let pauses;
let seen;

/** A fake Hindsight that records every request and answers what the answer path reads: the bank's config and a stored document. */
function startFake() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        seen.push({ method: req.method, url: req.url, body: text === "" ? null : JSON.parse(text) });
        res.writeHead(200, { "content-type": "application/json" });
        if (/\/config$/.test(req.url)) return res.end(JSON.stringify({ config: { retain_strategies: { consolidated: { retain_extraction_mode: "verbatim" } } } }));
        if (/\/documents\//.test(req.url) && req.method === "GET") return res.end(JSON.stringify({ memory_unit_count: 1 }));
        return res.end(JSON.stringify({ ok: true }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const side = (id, text, days) => ({ id, text, type: "world", date: ago(days), tags: ["project:site"] });
const record = (id, over = {}) => ({
  id,
  a: side(`${id}-a`, "The posts run on Monday and Friday", 10),
  b: side(`${id}-b`, "The posts stopped on 9 December", 2),
  class: "real_conflict",
  reason: "one says they run, the other that they stopped",
  priority: 1,
  state: "open",
  source: "scan",
  eligible: false,
  createdAt: ago(1),
  updatedAt: ago(1),
  ...over,
});
const seed = (bank, ...records) => store.update(bank, (data) => { for (const r of records) data.records[r.id] = r; });

beforeEach(async () => {
  seen = [];
  dir = mkdtempSync(join(tmpdir(), "memory-gate-questions-"));
  store = createConflictStore(join(dir, "conflicts"));
  pauses = createPauseStore(join(dir, "pause"), () => NOW);
  fake = await startFake();
  gate = await startGate({
    port: 0,
    hindsightUrl: `http://127.0.0.1:${fake.address().port}`,
    hindsightKey: HINDSIGHT_KEY,
    headKey: HEAD_KEY,
    keysDir: join(dir, "keys"),
    now: () => NOW,
    conflicts: store,
    pauses,
  });
});

afterEach(async () => {
  await gate.close();
  await new Promise((resolve) => { fake.close(resolve); fake.closeAllConnections(); });
  rmSync(dir, { recursive: true, force: true });
});

function call(path, { method = "GET", token = HEAD_KEY, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port: gate.port, path, method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(payload ? { "content-type": "application/json" } : {}) } }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

const rpc = (name, args, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const patches = () => seen.filter((r) => r.method === "PATCH" && /\/memories\//.test(r.url));

test("the questions of an archive come most behaviour-changing first, a page at a time, with both memories and the rewrite proposed", async () => {
  seed("sam",
    record("q-money", { priority: 1 }),
    record("q-rule", { priority: 0, proposedRewrite: "Posts run Monday and Friday until 9 December, then stopped" }),
    record("q-rest", { priority: 2 }),
    record("q-closed", { state: "answered", answer: { kind: "both" } }),
  );
  seed("other", record("o-1"));
  const all = await call("/conflicts/sam");
  assert.equal(all.status, 200);
  assert.deepEqual(all.json.open.map((q) => q.id), ["q-rule", "q-money", "q-rest"]);
  assert.equal(all.json.openCount, 3);
  assert.equal(all.json.nextOffset, null);
  const first = all.json.open[0];
  assert.equal(first.a.text, "The posts run on Monday and Friday");
  assert.equal(first.b.date, ago(2));
  assert.deepEqual(first.b.tags, ["project:site"]);
  assert.equal(first.proposedRewrite, "Posts run Monday and Friday until 9 December, then stopped");
  assert.equal("signals" in first, false, "how the step scored the pair is not the person's to read");

  const page = await call("/conflicts/sam?limit=2&offset=1");
  assert.deepEqual(page.json.open.map((q) => q.id), ["q-money", "q-rest"]);
  const small = await call("/conflicts/sam?limit=1");
  assert.equal(small.json.nextOffset, 1);
  assert.equal(small.json.openCount, 3);
});

test("what the cleanup settled this week is listed with the memory it invalidated, and an undo puts it back as a question", async () => {
  seed("sam",
    record("s-new", { state: "settled", eligible: true, settled: { invalidated: "s-new-a", reason: "cleanup: superseded", at: ago(2) } }),
    record("s-fix", { state: "settled", source: "correction", settled: { invalidated: "s-fix-a", reason: "corrected", at: ago(1) } }),
    record("s-old", { state: "settled", eligible: true, settled: { invalidated: "s-old-a", reason: "cleanup: superseded", at: ago(30) } }),
  );
  const list = await call("/conflicts/sam");
  assert.deepEqual(list.json.settled.map((s) => s.id), ["s-fix", "s-new"], "a month ago is not this week; a voice's correction is listed beside the cleanup's own");
  assert.deepEqual(list.json.settled.map((s) => s.source), ["correction", "cleanup"]);
  const fresh = list.json.settled.find((s) => s.id === "s-new");
  assert.equal(fresh.settled.invalidated, "s-new-a");
  assert.equal(fresh.settled.side, "a");

  const undo = await call("/conflicts/sam/s-new/undo", { method: "POST", body: { by: "person-1" } });
  assert.equal(undo.status, 200);
  assert.equal(patches().length, 1);
  assert.match(patches()[0].url, /\/memories\/s-new-a$/);
  assert.equal(patches()[0].body.state, "valid");
  const after = await call("/conflicts/sam");
  assert.deepEqual(after.json.settled.map((s) => s.id), ["s-fix"], "only the item undone leaves the week list");
  assert.ok(after.json.open.some((q) => q.id === "s-new" && q.undone), "it is a question again, and the cleanup will not settle it twice");
  assert.equal((await call("/conflicts/sam/s-new/undo", { method: "POST", body: {} })).status, 409, "an item that is open again cannot be undone twice");
});

test("a question the re-check closed as not a contradiction is listed with the week's changes but counted apart, and Undo reopens it without touching a memory", async () => {
  seed("sam",
    record("d-new", { state: "dismissed", dismissed: { reason: "not a contradiction on re-check", at: ago(1) } }),
    record("d-old", { state: "dismissed", dismissed: { reason: "not a contradiction on re-check", at: ago(30) } }),
    record("s-new", { state: "settled", eligible: true, settled: { invalidated: "s-new-a", reason: "cleanup: superseded", at: ago(2) } }),
    record("q-open"),
  );
  const list = await call("/conflicts/sam");
  assert.deepEqual(list.json.open.map((q) => q.id), ["q-open"], "a dismissed record is no open question");
  assert.equal(list.json.openCount, 1);
  assert.deepEqual(list.json.settled.map((s) => [s.id, s.source]), [["d-new", "recheck"], ["s-new", "cleanup"]], "newest first, a month ago is not this week");
  assert.deepEqual([list.json.settledCount, list.json.dismissedCount], [1, 1], "the count of changes leaves out what was no contradiction");
  const row = list.json.settled[0];
  assert.deepEqual([row.reason, row.settled.invalidated, row.settled.side], ["not a contradiction on re-check", null, null]);

  const undo = await call("/conflicts/sam/d-new/undo", { method: "POST", body: { by: "person-1" } });
  assert.equal(undo.status, 200);
  assert.deepEqual(patches(), [], "no memory was invalidated, so none is restored");
  const after = await call("/conflicts/sam");
  assert.deepEqual(after.json.open.map((q) => q.id).sort(), ["d-new", "q-open"]);
  assert.deepEqual([after.json.settled.map((s) => s.id), after.json.dismissedCount], [["s-new"], 0]);
});

test("keeping one memory invalidates the other and confirms the one kept; the question is closed", async () => {
  seed("sam", record("q1"));
  const res = await call("/conflicts/sam/q1/answer", { method: "POST", body: { answer: { kind: "keep_b" }, by: "person-1" } });
  assert.equal(res.status, 200);
  assert.equal(res.json.openCount, 0);
  assert.equal(patches().length, 1);
  assert.match(patches()[0].url, /\/memories\/q1-a$/);
  assert.equal(patches()[0].body.state, "invalidated");
  assert.match(patches()[0].body.reason, /person-1/);
  const data = store.read("sam");
  assert.equal(data.records.q1.state, "answered");
  assert.ok(data.confirmed["q1-b"], "the kept memory is confirmed, so no later pass invalidates it");
  assert.equal((await call("/conflicts/sam/q1/answer", { method: "POST", body: { answer: { kind: "keep_a" } } })).status, 409);
});

test("an answer of their own is stored as a confirmed memory and both are invalidated; a rewrite is applied only on a yes", async () => {
  seed("sam", record("q-own"), record("q-both", { proposedRewrite: "Posts ran Monday and Friday until 9 December" }), record("q-no", { proposedRewrite: "Posts ran until 9 December" }));
  const own = await call("/conflicts/sam/q-own/answer", { method: "POST", body: { answer: { kind: "own", text: "Posts pause for August only" } } });
  assert.equal(own.status, 200);
  const stored = seen.find((r) => r.method === "POST" && /\/memories$/.test(r.url));
  assert.equal(stored.body.items[0].content, "Posts pause for August only");
  assert.equal(stored.body.items[0].metadata.confirmed_by_person, "1");
  assert.deepEqual(patches().map((p) => p.url.split("/").pop()).sort(), ["q-own-a", "q-own-b"]);

  seen.length = 0;
  const no = await call("/conflicts/sam/q-no/answer", { method: "POST", body: { answer: { kind: "both" } } });
  assert.equal(no.status, 200);
  assert.equal(seen.filter((r) => r.method !== "GET").length, 0, "both hold without a yes to the rewrite changes no memory");
  assert.equal(store.read("sam").records["q-no"].answer.kind, "both");

  const yes = await call("/conflicts/sam/q-both/answer", { method: "POST", body: { answer: { kind: "both", applyRewrite: true } } });
  assert.equal(yes.status, 200);
  assert.equal(seen.find((r) => r.method === "POST" && /\/memories$/.test(r.url)).body.items[0].content, "Posts ran Monday and Friday until 9 December");
  assert.equal(patches().length, 2);
});

test("later changes nothing and moves the question to the end of its group", async () => {
  seed("sam", record("q1", { priority: 1 }), record("q2", { priority: 1, createdAt: ago(3), b: side("q2-b", "Other", 5) }));
  const first = (await call("/conflicts/sam")).json.open.map((q) => q.id);
  await call("/conflicts/sam/" + first[0] + "/answer", { method: "POST", body: { answer: { kind: "later" } } });
  const after = (await call("/conflicts/sam")).json.open;
  assert.equal(after.at(-1).id, first[0]);
  assert.equal(after.at(-1).deferred, true);
  assert.equal(seen.filter((r) => r.method !== "GET").length, 0);
});

test("a malformed answer is refused before anything is touched", async () => {
  seed("sam", record("q1"));
  for (const answer of [{ kind: "delete_everything" }, { kind: "own", text: "   " }, { kind: "own" }, "keep_a", null]) {
    const res = await call("/conflicts/sam/q1/answer", { method: "POST", body: { answer } });
    assert.equal(res.status, 400, JSON.stringify(answer));
  }
  assert.equal((await call("/conflicts/sam/nope/answer", { method: "POST", body: { answer: { kind: "keep_a" } } })).status, 404);
  assert.equal(seen.length, 0);
  assert.equal(store.read("sam").records.q1.state, "open");
});

test("only the head's key reads or answers questions: a memory key is 403 and no key is 401", async () => {
  seed("sam", record("q1"));
  const token = createKey({ dir: join(dir, "keys"), bank: "sam", name: "t", now: NOW }).token;
  assert.equal((await call("/conflicts/sam", { token })).status, 403);
  assert.equal((await call("/conflicts/sam/q1/answer", { token, method: "POST", body: { answer: { kind: "keep_a" } } })).status, 403);
  assert.equal((await call("/conflicts/sam", { token: null })).status, 401);
  assert.equal((await call("/pause/sam", { token, method: "PUT", body: { paused: true } })).status, 403);
  assert.equal(store.read("sam").records.q1.state, "open");
});

test("a paused archive answers a voice's recall and retain with a result it can relay, forwards nothing, and resuming restores the path", async () => {
  const handshake = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
  assert.equal((await call("/pause/sam")).json.paused, false);
  const set = await call("/pause/sam", { method: "PUT", body: { paused: true, by: "person-1" } });
  assert.deepEqual([set.status, set.json.paused, set.json.by], [200, true, "person-1"]);

  seen.length = 0;
  const recall = await call("/mcp/sam/", { method: "POST", body: rpc("recall", { query: "posts" }, 7) });
  assert.equal(recall.status, 200);
  assert.equal(recall.json.id, 7);
  assert.equal(recall.json.result.isError, false);
  const said = JSON.parse(recall.json.result.content[0].text);
  assert.equal(said.status, "paused");
  assert.match(said.message, /paused/i);
  const retain = await call("/mcp/sam/", { method: "POST", body: [rpc("retain", { content: "x" }, 1), rpc("recall", { query: "y" }, 2)] });
  assert.deepEqual(retain.json.map((m) => [m.id, JSON.parse(m.result.content[0].text).status]), [[1, "paused"], [2, "paused"]]);
  assert.equal(seen.length, 0, "nothing reached Hindsight, not even the bank's defence check");

  const token = createKey({ dir: join(dir, "keys"), bank: "sam", name: "t", now: NOW }).token;
  const viaKey = await call("/mcp/sam/", { token, method: "POST", body: rpc("retain", { content: "z" }) });
  assert.equal(JSON.parse(viaKey.json.result.content[0].text).status, "paused", "a person's coding agent is paused too");
  const rest = await call("/v1/default/banks/sam/memories/recall", { token, method: "POST", body: { query: "q" } });
  assert.equal(rest.status, 423);
  assert.equal(rest.json.status, "paused");
  assert.equal(seen.length, 0);

  const other = await call("/mcp/someone-else/", { method: "POST", body: rpc("recall", { query: "q" }) });
  assert.ok(seen.length > 0, "another person's archive is not paused");
  assert.equal(other.json?.result?.content?.[0]?.text?.includes("paused") ?? false, false);

  seen.length = 0;
  await call("/mcp/sam/", { method: "POST", body: handshake });
  assert.equal(seen.filter((r) => r.url.startsWith("/mcp/sam")).length, 1, "the handshake still reaches the memory server so a voice's mount starts");

  assert.equal((await call("/pause/sam", { method: "PUT", body: { paused: false } })).json.paused, false);
  seen.length = 0;
  await call("/mcp/sam/", { method: "POST", body: rpc("recall", { query: "posts" }) });
  assert.ok(seen.some((r) => r.url.startsWith("/mcp/sam")), "resumed: the call reaches Hindsight again");
});

test("the pause survives a restart of the gate: it is the person's choice, kept in a file", async () => {
  await call("/pause/sam", { method: "PUT", body: { paused: true } });
  const again = createPauseStore(join(dir, "pause"));
  assert.equal(again.isPaused("sam"), true);
  assert.equal(again.isPaused("other"), false);
  assert.equal((await call("/pause/sam", { method: "PUT", body: { paused: "yes" } })).status, 400);
});

test("a paused archive also stops the gate's own tools: a voice cannot answer or correct while the person has memory off", async () => {
  seed("sam", record("q1"));
  await call("/pause/sam", { method: "PUT", body: { paused: true } });
  seen.length = 0;
  const answer = await call("/mcp/sam/", { method: "POST", body: rpc("answer_memory_conflict", { conflict_id: "q1", answer: "keep_a" }) });
  const fix = await call("/mcp/sam/", { method: "POST", body: rpc("correct_memory", { memory_ids: ["q1-a"], text: "x" }) });
  for (const res of [answer, fix]) assert.equal(JSON.parse(res.json.result.content[0].text).status, "paused");
  assert.equal(seen.length, 0);
  assert.equal(store.read("sam").records.q1.state, "open");
});
