import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createConflictStore, pairKey } from "./conflicts.mjs";
import { hasOpenConflicts, markRecall, markToolResult } from "./conflict-marks.mjs";
import { GATE_TOOLS } from "./gate-tools.mjs";

const BANK = "sam";
const A = { id: "a-1", text: "The posts stopped on 9 December", fact_type: "world", tags: ["project:site"], mentioned_at: "2026-12-09T08:00:00Z" };
const B = { id: "b-1", text: "The posts are on Monday and Friday from 11 December", fact_type: "world", tags: ["client:acme"], mentioned_at: "2026-12-11T08:00:00Z" };
const side = (m) => ({ id: m.id, text: m.text, type: m.fact_type, date: m.mentioned_at, tags: m.tags });

function withStore(run, { state = "open" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "memory-marks-"));
  try {
    const store = createConflictStore(dir);
    const id = pairKey(A.id, B.id);
    store.update(BANK, (data) => {
      data.records[id] = { id, a: side(A), b: side(B), class: "real_conflict", reason: "r", priority: 0, state, source: "scan", eligible: false, createdAt: "2026-12-12T00:00:00Z", updatedAt: "2026-12-12T00:00:00Z" };
    });
    return run(store, id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("only an open conflict marks a result: a settled or answered one, another archive's, and a recall with no results are left as they are", () => {
  withStore((store) => {
    const payload = { results: [{ ...A }, { id: "z-9", text: "unrelated" }] };
    assert.equal(markRecall(structuredClone(payload), store, "someone-else"), false);
    assert.equal(markRecall({ error: "no bank" }, store, BANK), false);
    assert.equal(markRecall({ results: [] }, store, BANK), false);
    assert.equal(hasOpenConflicts(store, "someone-else"), false);
  });
  withStore((store) => {
    assert.equal(hasOpenConflicts(store, BANK), false);
    assert.equal(markRecall({ results: [{ ...A }] }, store, BANK), false);
  }, { state: "answered" });
});

test("marking twice does not repeat the question, and an error result of a tool is not touched", () => {
  withStore((store, id) => {
    const payload = { results: [{ ...A }, { ...B }] };
    assert.equal(markRecall(payload, store, BANK), true);
    assert.equal(markRecall(payload, store, BANK), true);
    assert.deepEqual(payload.results.map((r) => r.open_conflict_ids), [[id], [id]]);
    assert.equal(payload.open_conflicts.length, 1);
    const error = { isError: true, content: [{ type: "text", text: JSON.stringify({ results: [{ ...A }] }) }] };
    assert.equal(markToolResult(error, store, BANK), false);
    assert.equal(JSON.parse(error.content[0].text).open_conflicts, undefined);
  });
});

// The deterministic eval tier scripts the person's memory with a double (`tools/evals/double`): what its recall answers and the tools it offers are what this code produces, so a scenario
// that passes against the double says something about the product, and a change here that the double does not follow fails this test, not a CI job an hour later.
const aimock = JSON.parse(readFileSync(fileURLToPath(new URL("../../../tools/evals/double/aimock.json", import.meta.url)), "utf8"));
const memories = aimock.mcp.servers.memories.tools;

test("the eval double's recall answers exactly what the gate gives a voice for a conflicted memory", () => {
  const recalled = JSON.parse(memories.find((t) => t.name === "recall").result);
  const [first, second] = recalled.results;
  const source = (m) => ({ id: m.id, text: m.text, fact_type: m.fact_type, tags: m.tags, mentioned_at: m.mentioned_at });
  const dir = mkdtempSync(join(tmpdir(), "memory-marks-double-"));
  try {
    const store = createConflictStore(dir);
    const id = recalled.open_conflicts[0].id;
    assert.equal(id, pairKey(first.id, second.id), "the double's conflict id is the pair's key");
    store.update("evaldouble-owner", (data) => {
      data.records[id] = { id, a: side({ ...source(first), mentioned_at: recalled.open_conflicts[0].first.date }), b: side({ ...source(second), mentioned_at: recalled.open_conflicts[0].second.date }), class: "real_conflict", reason: recalled.open_conflicts[0].reason, priority: 0, state: "open", source: "scan", eligible: false, createdAt: "2026-12-12T00:00:00.000Z", updatedAt: "2026-12-12T00:00:00.000Z" };
    });
    const payload = { results: [source(first), source(second)], contexts: {} };
    markRecall(payload, store, "evaldouble-owner");
    assert.deepEqual(payload, recalled);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the eval double offers the gate's tools exactly as the gate lists them", () => {
  for (const tool of GATE_TOOLS) {
    const scripted = memories.find((t) => t.name === tool.name);
    assert.deepEqual({ description: scripted.description, inputSchema: scripted.inputSchema }, { description: tool.description, inputSchema: tool.inputSchema }, tool.name);
  }
});

test("each of the gate's tools stays cheap to define: a deferred tool costs nothing until a voice asks for it, but an eager one is priced like any other", () => {
  const perChar = 0.67; // BUDGET_TOKENS_PER_CHAR, src/shared/tool-cost.mjs
  for (const tool of GATE_TOOLS) {
    const chars = JSON.stringify({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }).length;
    assert.ok(chars * perChar < 800, `${tool.name} costs ${Math.round(chars * perChar)} budget tokens`);
  }
});
