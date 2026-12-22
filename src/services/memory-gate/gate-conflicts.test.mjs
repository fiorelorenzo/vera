// The gate with the conflict records (`conflicts`): a recall result in an open conflict is marked, the gate's own two tools are offered and answered, and an answer or a correction
// changes Hindsight (a fake one with a bank in memory) and the records. Invented memories only; the gate and the fake listen on port 0.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGate } from "./gate.mjs";
import { createConflictStore, isInOpenConflict, listOpenConflicts, listSettledConflicts, pairKey, undoSettled } from "./conflicts.mjs";

const HINDSIGHT_KEY = "real-hindsight-key-never-seen-by-callers";
const HEAD_KEY = "h".repeat(40);
const BANK = "sam";

let fake;
let gate;
let dir;
let store;
let bank; // the fake Hindsight's memories of BANK
let documents;
let log; // every request the fake saw: { method, url, body }
let nextId;
let hindsightTools;

const unit = (id, text, over = {}) => ({ id, text, fact_type: "world", tags: ["project:site"], mentioned_at: "2026-12-01T10:00:00Z", state: "valid", ...over });
const side = (u) => ({ id: u.id, text: u.text, type: u.fact_type, date: u.mentioned_at, tags: u.tags });

/** An open conflict record between two memories, as the cleanup writes one. */
function openConflict(a, b, over = {}) {
  const id = pairKey(a.id, b.id);
  store.update(BANK, (data) => {
    data.records[id] = { id, a: side(a), b: side(b), class: "real_conflict", reason: "two posting slots", priority: 0, state: "open", source: "scan", eligible: false, createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z", ...over };
  });
  return id;
}

const asRest = (u) => ({ ...u, type: u.fact_type, date: "" });

/** A fake Hindsight with one bank in memory: the REST routes the cleanup's client uses and an MCP endpoint that lists tools and recalls. */
function startFake() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const body = text === "" ? null : JSON.parse(text);
        const url = new URL(req.url, "http://fake.invalid");
        const json = (status, value, headers = {}) => {
          res.writeHead(status, { "content-type": "application/json", ...headers });
          res.end(JSON.stringify(value));
        };
        if (url.pathname === "/v1/default/banks") return json(200, { banks: [{ bank_id: BANK }] });
        const rest = new RegExp(`^/v1/default/banks/${BANK}(/.*)?$`).exec(url.pathname);
        if (rest) {
          const path = rest[1] ?? "";
          if (path === "/config") return json(200, { config: { memory_defense: { enabled: true }, retain_strategies: { consolidated: { retain_extraction_mode: "verbatim" } } } });
          log.push({ method: req.method, url: req.url, body });
          const one = path === "/memories/list" ? null : /^\/memories\/([^/]+)$/.exec(path);
          if (one && req.method === "GET") return bank.has(one[1]) ? json(200, asRest(bank.get(one[1]))) : json(404, { detail: "not found" });
          if (one && req.method === "PATCH") {
            if (!bank.has(one[1])) return json(404, { detail: "not found" });
            Object.assign(bank.get(one[1]), { state: body.state, reason: body.reason });
            return json(200, asRest(bank.get(one[1])));
          }
          if (path === "/memories" && req.method === "POST") {
            for (const item of body.items) {
              const id = `new-${(nextId += 1)}`;
              bank.set(id, unit(id, item.content, { tags: item.tags, mentioned_at: item.timestamp, metadata: item.metadata }));
              documents.set(item.document_id, [id]);
            }
            return json(200, { success: true });
          }
          const doc = /^\/documents\/([^/]+)$/.exec(path);
          if (doc && req.method === "GET") return documents.has(doc[1]) ? json(200, { id: doc[1], memory_unit_count: documents.get(doc[1]).length }) : json(404, { detail: "no document" });
          if (path === "/memories/list") {
            const ids = documents.get(url.searchParams.get("document_id")) ?? [];
            return json(200, { items: ids.map((id) => bank.get(id)).filter((u) => u.state === "valid") });
          }
          if (path === "/memories/recall") {
            const asked = body.include?.source_facts !== undefined;
            return json(200, {
              results: [...bank.values()].filter((u) => u.state === "valid").map((u) => ({ ...asRest(u), ...(u.sources && asked ? { source_fact_ids: u.sources } : {}) })),
              ...(asked ? { source_facts: { x: { id: "x", text: "a source fact" } } } : {}),
            });
          }
          return json(404, { detail: "nothing" });
        }
        if (url.pathname === `/mcp/${BANK}/`) {
          log.push({ method: req.method, url: req.url, body });
          const answer = (result) => {
            const message = { jsonrpc: "2.0", id: body.id, result };
            if (body.params?.arguments?.query === "sse") {
              res.writeHead(200, { "content-type": "text/event-stream" });
              return res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
            }
            return json(200, message);
          };
          if (body.method === "tools/list") return answer({ tools: hindsightTools });
          if (body.method === "tools/call" && body.params.name === "recall") {
            const asked = body.params.arguments.include_source_facts === true;
            const payload = {
              results: [...bank.values()].filter((u) => u.state === "valid").map((u) => ({ ...u, ...(u.sources && asked ? { source_fact_ids: u.sources } : {}) })),
              ...(asked ? { source_facts: { x: { id: "x", text: "a source fact" } } } : {}),
              contexts: {},
            };
            return answer({ content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload });
          }
          return answer({ content: [{ type: "text", text: "{}" }] });
        }
        return json(404, {});
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function startWith(options = {}) {
  gate = await startGate({ port: 0, hindsightUrl: `http://127.0.0.1:${fake.address().port}`, hindsightKey: HINDSIGHT_KEY, headKey: HEAD_KEY, conflicts: store, now: () => Date.parse("2026-12-19T12:00:00Z"), ...options });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "memory-gate-conflicts-"));
  store = createConflictStore(join(dir, "conflicts"));
  bank = new Map();
  documents = new Map();
  log = [];
  nextId = 0;
  hindsightTools = [{ name: "recall", inputSchema: { type: "object" } }, { name: "retain", inputSchema: { type: "object" } }];
  fake = await startFake();
  await startWith();
});

afterEach(async () => {
  await gate.close();
  await new Promise((resolve) => { fake.close(resolve); fake.closeAllConnections(); });
  rmSync(dir, { recursive: true, force: true });
});

function call(path, { token = HEAD_KEY, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port: gate.port, path, method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const data = res.headers["content-type"]?.startsWith("text/event-stream") ? raw.split("\n").find((l) => l.startsWith("data:"))?.slice(5) : raw;
        let parsed = null;
        try { parsed = JSON.parse(data); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json: parsed, text: raw });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const rpc = (name, args, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const mcp = (body, options) => call(`/mcp/${BANK}/`, { body, ...options });
const tool = (res) => {
  const text = res.json.result.content[0].text;
  let data = text;
  try { data = JSON.parse(text); } catch { /* an error message is plain text */ }
  return { isError: res.json.result.isError === true, data };
};
const forwarded = () => log.filter((entry) => entry.url === `/mcp/${BANK}/` && entry.body.method === "tools/call").map((entry) => entry.body.params.name);

const early = unit("m-early", "The social posts of the client stopped on 9 December", { tags: ["project:site"], mentioned_at: "2026-12-09T08:00:00Z" });
const late = unit("m-late", "The client posts on Monday and Friday from 11 December", { tags: ["client:acme"], mentioned_at: "2026-12-11T08:00:00Z" });
const other = unit("m-other", "The invoice for the hosting is paid on the first of the month", { tags: ["project:billing"] });

test("a recall result in an open conflict is marked with the question and the conflict's id, in the text and in the structured content; the others are left alone", async () => {
  for (const u of [early, late, other]) bank.set(u.id, { ...u });
  const id = openConflict(early, late, { proposedRewrite: "The client posted until 9 December and posts on Monday and Friday from 11 December" });
  const answer = await mcp(rpc("recall", { query: "posts" }));
  for (const payload of [JSON.parse(answer.json.result.content[0].text), answer.json.result.structuredContent]) {
    const byId = new Map(payload.results.map((r) => [r.id, r]));
    assert.deepEqual(byId.get("m-early").open_conflict_ids, [id]);
    assert.deepEqual(byId.get("m-late").open_conflict_ids, [id]);
    assert.equal(byId.get("m-other").open_conflict_ids, undefined);
    assert.equal(payload.open_conflicts.length, 1, "one entry per conflict, however many of its memories were recalled");
    const [question] = payload.open_conflicts;
    assert.equal(question.id, id);
    assert.deepEqual([question.first.id, question.first.date, question.first.tags], ["m-early", "2026-12-09T08:00:00Z", ["project:site"]]);
    assert.deepEqual([question.second.id, question.second.text, question.second.date], ["m-late", late.text, "2026-12-11T08:00:00Z"]);
    assert.deepEqual(Object.keys(question.answers), ["keep_a", "keep_b", "both", "own", "later"]);
    assert.match(question.proposed_rewrite, /until 9 December/);
    assert.match(payload.notice, /answer_memory_conflict/);
  }
});

test("a conflict seen only through one of its memories (the other side was not recalled) still carries both memories", async () => {
  for (const u of [early, other]) bank.set(u.id, { ...u });
  openConflict(early, late);
  const payload = JSON.parse((await mcp(rpc("recall", { query: "posts" }))).json.result.content[0].text);
  assert.equal(payload.open_conflicts[0].second.text, late.text);
});

test("an observation built from a memory in an open conflict is marked through its sources, which the gate asks for and takes out of the answer again", async () => {
  bank.set("m-early", { ...early });
  bank.set("obs-1", { ...unit("obs-1", "The client posts on Monday and Friday", { fact_type: "observation" }), sources: ["m-early", "m-late"] });
  const id = openConflict(early, late);
  const answer = await mcp(rpc("recall", { query: "posts" }));
  assert.equal(log.find((e) => e.body?.params?.name === "recall").body.params.arguments.include_source_facts, true, "the gate asked for the sources");
  const payload = JSON.parse(answer.json.result.content[0].text);
  assert.deepEqual(payload.results.find((r) => r.id === "obs-1").open_conflict_ids, [id]);
  assert.equal(payload.source_facts, undefined);
  assert.ok(payload.results.every((r) => r.source_fact_ids === undefined), "the caller did not ask for them");
  assert.equal(answer.json.result.structuredContent.source_facts, undefined);
});

test("a caller that asks for the sources of its observations keeps them, and the gate adds nothing to a recall of a bank with no open conflict", async () => {
  bank.set("obs-1", { ...unit("obs-1", "An observation", { fact_type: "observation" }), sources: ["m-early"] });
  const kept = await mcp(rpc("recall", { query: "x", include_source_facts: true }));
  assert.deepEqual(JSON.parse(kept.json.result.content[0].text).results[0].source_fact_ids, ["m-early"]);
  log.length = 0;
  const plain = await mcp(rpc("recall", { query: "x" }));
  assert.equal(log.find((e) => e.body?.params?.name === "recall").body.params.arguments.include_source_facts, undefined, "no open conflict: the call is not changed");
  const payload = JSON.parse(plain.json.result.content[0].text);
  assert.equal(payload.open_conflicts, undefined);
  assert.equal(payload.notice, undefined);
});

test("a recall answers with each memory's text, id, day, whose it is and its conflict, and nothing else; an edit by id still works on it", async () => {
  const full = { fact_type: "world", entities: ["Acme", "Blog"], scores: { final: 1.09, semantic: 0.84 }, metadata: {}, context: "a chat", chunk_id: "c-1", document_id: "d-1", occurred_start: "2026-11-02T09:00:00Z", mentioned_at: "2026-11-05T10:00:00Z", tags: ["client:acme", "lesson", "machine:m1"] };
  bank.set("m-1", { ...unit("m-1", "The client publishes on Friday"), ...full });
  const answer = await mcp(rpc("recall", { query: "posts" }));
  const payload = JSON.parse(answer.json.result.content[0].text);
  assert.deepEqual(payload, { results: [{ id: "m-1", text: "The client publishes on Friday", date: "2026-11-02", saved: "2026-11-05", tags: ["client:acme", "lesson"] }] });
  assert.deepEqual(answer.json.result.structuredContent, payload, "both forms of the answer");
  const asked = JSON.parse((await mcp(rpc("recall", { query: "posts", include_entities: true }))).json.result.content[0].text);
  assert.deepEqual(asked.results[0].entities, ["Acme", "Blog"], "what a call asks for by name stays");
});

test("the recall tool is listed with the budget the gate applies", async () => {
  hindsightTools = [{ name: "recall", description: "Args:\n    query: What to look for\n    budget: Search budget - 'low', 'mid', or 'high' (default: 'high'). Higher budgets search more thoroughly.\n    types: Fact types", inputSchema: { type: "object", properties: { query: { type: "string" }, budget: { type: "string", default: "high" } } } }];
  const tools = (await mcp({ jsonrpc: "2.0", id: 7, method: "tools/list" })).json.result.tools;
  const recall = tools.find((tool) => tool.name === "recall");
  assert.equal(recall.inputSchema.properties.budget.default, "mid");
  assert.match(recall.description, /query: What to look for\n    budget: Search budget: 'low', 'mid' \(default, fast\)[^\n]*\n    types: Fact types/);
  assert.doesNotMatch(recall.description, /default: 'high'/);
});

test("an event-stream answer is marked too", async () => {
  for (const u of [early, late]) bank.set(u.id, { ...u });
  const id = openConflict(early, late);
  const answer = await mcp(rpc("recall", { query: "sse" }));
  assert.deepEqual(answer.json.result.structuredContent.results[0].open_conflict_ids, [id]);
});

test("a REST recall is marked the same way, and its sources are asked for and taken out", async () => {
  bank.set("obs-1", { ...unit("obs-1", "The client posts on Monday and Friday", { fact_type: "observation" }), sources: ["m-late"] });
  const id = openConflict(early, late);
  const answer = await call(`/v1/default/banks/${BANK}/memories/recall`, { body: { query: "posts" } });
  assert.deepEqual(answer.json.results[0].open_conflict_ids, [id]);
  assert.equal(answer.json.open_conflicts[0].id, id);
  assert.equal(answer.json.source_facts, undefined);
  assert.equal(answer.json.results[0].source_fact_ids, undefined);
});

test("the two tools are listed after Hindsight's on the last page of a tool list, over JSON and over an event stream; a gate with no conflict store lists none", async () => {
  const names = async (options) => (await mcp({ jsonrpc: "2.0", id: 7, method: "tools/list" }, options)).json.result.tools.map((t) => t.name);
  assert.deepEqual(await names(), ["recall", "retain", "answer_memory_conflict", "correct_memory"]);
  const listed = (await mcp({ jsonrpc: "2.0", id: 7, method: "tools/list" })).json.result.tools;
  assert.deepEqual(listed[3].inputSchema.required, ["memory_ids", "text"]);
  assert.equal(listed[2].inputSchema.properties.bank_id, undefined, "no tool takes a bank");
  await gate.close();
  await startWith({ conflicts: undefined });
  assert.deepEqual(await names(), ["recall", "retain"]);
});

test("answering a conflict through the tool invalidates the loser, confirms the winner, and the next recall of any voice no longer marks it", async () => {
  for (const u of [early, late]) bank.set(u.id, { ...u });
  const id = openConflict(early, late);
  const done = tool(await mcp(rpc("answer_memory_conflict", { conflict_id: id, answer: "keep_b" })));
  assert.deepEqual(done, { isError: false, data: { status: "ok", conflict_id: id, answer: "keep_b", closed: true, invalidated: "m-early" } });
  assert.deepEqual(forwarded(), [], "the gate answered, Hindsight never saw the call");
  assert.equal(bank.get("m-early").state, "invalidated");
  assert.match(bank.get("m-early").reason, /answered by chat: the person kept m-late/);
  assert.equal(bank.get("m-late").state, "valid");
  assert.deepEqual(store.read(BANK).records[id].answer, { kind: "keep_b", at: "2026-12-19T12:00:00.000Z", by: "chat", invalidated: "m-early" });
  assert.ok(store.read(BANK).confirmed["m-late"]);
  assert.deepEqual(listOpenConflicts(store, BANK), []);
  const again = await mcp(rpc("recall", { query: "posts" }), {});
  assert.equal(JSON.parse(again.json.result.content[0].text).open_conflicts, undefined, "a later recall sees the conflict closed");
  assert.equal(tool(await mcp(rpc("answer_memory_conflict", { conflict_id: id, answer: "keep_a" }))).isError, true, "a closed conflict is not answered twice");
});

test("a malformed answer is an error the voice reads and changes nothing: later keeps the question open and marked", async () => {
  for (const u of [early, late]) bank.set(u.id, { ...u });
  const id = openConflict(early, late);
  for (const args of [{ answer: "keep_a" }, { conflict_id: id, answer: "yes" }, { conflict_id: id, answer: "own" }, { conflict_id: id, answer: "own", text: "x".repeat(2001) }, { conflict_id: id, answer: "keep_a", text: "x" }, { conflict_id: id, answer: "keep_a", apply_rewrite: true }, { conflict_id: "nope", answer: "keep_a" }]) {
    const res = await mcp(rpc("answer_memory_conflict", args));
    assert.equal(res.json.result.isError, true, JSON.stringify(args));
    assert.match(res.json.result.content[0].text, /^answer_memory_conflict: /);
  }
  assert.deepEqual(log.filter((e) => e.method === "PATCH"), []);
  const later = tool(await mcp(rpc("answer_memory_conflict", { conflict_id: id, answer: "later" })));
  assert.equal(later.data.closed, false);
  assert.equal(listOpenConflicts(store, BANK).length, 1);
  assert.equal(isInOpenConflict(store, BANK, ["m-early"]).get("m-early")[0], id);
});

test("an answer of the person's own stores their text as a confirmed memory and invalidates both", async () => {
  for (const u of [early, late]) bank.set(u.id, { ...u });
  const id = openConflict(early, late);
  const done = tool(await mcp(rpc("answer_memory_conflict", { conflict_id: id, answer: "own", text: "The client posts on Tuesday from 15 December" })));
  assert.equal(done.isError, false);
  assert.deepEqual(["m-early", "m-late"].map((m) => bank.get(m).state), ["invalidated", "invalidated"]);
  assert.equal([...bank.values()].find((u) => u.text.startsWith("The client posts on Tuesday")).metadata.confirmed_by_person, "1");
});

test("correct_memory stores the correction as a confirmed memory and invalidates the named ones with an undo the Maintenance tab lists", async () => {
  for (const u of [early, late, other]) bank.set(u.id, { ...u });
  const res = await mcp(rpc("correct_memory", { memory_ids: ["m-early", "m-late"], text: "The client posts on Tuesday from 15 December", reason: "the schedule changed" }), { headers: { "x-memory-tags": "client:acme" } });
  const done = tool(res);
  assert.equal(done.isError, false, res.text);
  assert.deepEqual(done.data.invalidated, ["m-early", "m-late"]);
  const stored = bank.get(done.data.stored);
  assert.equal(stored.text, "The client posts on Tuesday from 15 December");
  assert.deepEqual([...stored.tags].sort(), ["client:acme", "project:site"], "the tags of the memories it replaces and the caller's, once each");
  assert.equal(stored.metadata.confirmed_by_person, "1");
  assert.equal(bank.get("m-other").state, "valid", "only the named memories");
  for (const id of ["m-early", "m-late"]) {
    assert.equal(bank.get(id).state, "invalidated");
    assert.match(bank.get(id).reason, /corrected by chat: the schedule changed/);
  }
  assert.deepEqual(forwarded(), [], "never forwarded");
  const settled = listSettledConflicts(store, BANK);
  assert.deepEqual(settled.map((r) => [r.source, r.settled.invalidated, r.b.id]).sort(), [["correction", "m-early", stored.id], ["correction", "m-late", stored.id]]);
  assert.ok(store.read(BANK).confirmedDocuments[Object.keys(store.read(BANK).confirmedDocuments)[0]].correction);
  // The recall no longer returns what no longer holds.
  const recalled = JSON.parse((await mcp(rpc("recall", { query: "posts" }))).json.result.content[0].text).results.map((r) => r.id);
  assert.deepEqual(recalled.sort(), ["m-other", stored.id].sort());
  // The undo puts one back, and the pair becomes a question about it and the correction.
  const record = settled.find((r) => r.settled.invalidated === "m-early");
  await undoSettled({ store, call: async (method, path, options) => { if (method === "PATCH") Object.assign(bank.get(path.split("/").pop()), { state: options.body.state }); return {}; }, bank: BANK, id: record.id });
  assert.equal(bank.get("m-early").state, "valid");
  assert.equal(listOpenConflicts(store, BANK).length, 1);
});

test("a correction made in a project chat carries the project's tag", async () => {
  for (const u of [early, late]) bank.set(u.id, { ...u });
  const body = rpc("correct_memory", { memory_ids: ["m-early"], text: "The client posts on Friday" });
  body.params._meta = { "vera/projectTag": "project:buying" };
  const done = tool(await mcp(body));
  assert.equal(done.isError, false);
  assert.ok(bank.get(done.data.stored).tags.includes("project:buying"), bank.get(done.data.stored).tags.join(", "));
});

test("a correction is stored once: the same call again finds its memory and the invalidations already done", async () => {
  for (const u of [early, late]) bank.set(u.id, { ...u });
  const args = { memory_ids: ["m-early"], text: "The client posts on Tuesday from 15 December" };
  const first = tool(await mcp(rpc("correct_memory", args)));
  const posts = () => log.filter((e) => e.method === "POST" && e.url.endsWith("/memories")).length;
  assert.equal(posts(), 1);
  const second = tool(await mcp(rpc("correct_memory", args)));
  assert.equal(posts(), 1, "no second memory");
  assert.deepEqual([second.isError, second.data.already_invalidated], [false, ["m-early"]]);
  assert.equal(first.data.stored.startsWith("new-"), true);
});

test("a correction that names an observation, an unknown id or no text changes nothing and says what to name", async () => {
  bank.set("m-early", { ...early });
  bank.set("obs-1", { ...unit("obs-1", "An observation", { fact_type: "observation" }), source_memory_ids: ["m-early"] });
  const failed = async (args) => (await mcp(rpc("correct_memory", args))).json.result;
  const observation = await failed({ memory_ids: ["m-early", "obs-1"], text: "x" });
  assert.equal(observation.isError, true);
  assert.match(observation.content[0].text, /obs-1 is an observation.*name the facts it rests on/);
  assert.match((await failed({ memory_ids: ["ghost"], text: "x" })).content[0].text, /memory ghost does not exist/);
  assert.match((await failed({ memory_ids: [], text: "x" })).content[0].text, /name the memories/);
  assert.match((await failed({ memory_ids: ["m-early"], text: "  " })).content[0].text, /needs its text/);
  assert.equal(bank.get("m-early").state, "valid");
  assert.deepEqual(log.filter((e) => e.method === "POST" || e.method === "PATCH"), [], "nothing was stored or invalidated");
});

test("a correction closes the open conflicts that named an invalidated memory", async () => {
  for (const u of [early, late]) bank.set(u.id, { ...u });
  const id = openConflict(early, late);
  await mcp(rpc("correct_memory", { memory_ids: ["m-early"], text: "The client posts on Tuesday from 15 December" }));
  assert.equal(store.read(BANK).records[id].state, "settled");
  assert.equal(isInOpenConflict(store, BANK, ["m-late"]).size, 0, "the memory left is no longer marked");
});

test("the gate's tools go alone, name no other bank, and a write of an agent that is no voice is refused like any write", async () => {
  const batch = await mcp([rpc("recall", { query: "x" }, 1), rpc("correct_memory", { memory_ids: ["a"], text: "x" }, 2)]);
  assert.equal(batch.status, 400);
  assert.equal((await mcp(rpc("correct_memory", { memory_ids: ["a"], text: "x", bank_id: "other" }))).status, 403);
  await gate.close();
  await startWith({ voices: (agent) => (agent === "agent_voice" ? ["client:acme"] : null) });
  const as = (agent) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "answer_memory_conflict", arguments: { conflict_id: "x", answer: "later" }, _meta: { "vera/agentId": agent } } });
  assert.equal((await mcp(as("agent_stranger"))).status, 403);
  assert.equal((await mcp(as("agent_voice"))).json.result.isError, true, "a voice reaches the tool (and is told the conflict does not exist)");
  assert.equal(log.some((e) => JSON.stringify(e.body ?? "").includes("vera/agentId")), false);
});
