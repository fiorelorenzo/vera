import { test } from "node:test";
import assert from "node:assert/strict";
import { withGateTools } from "./memory-gate-tools.mjs";

const memory = { name: "memory", memory: "personal" };

test("a voice that keeps recall gets the answer tool on that mount, under that mount's key, and on the group mount its own", () => {
  const keep = ["recall_mcp_memory", "retain_mcp_memory", "invalidate_memory_mcp_memory"];
  assert.deepEqual(withGateTools(keep, memory), [...keep, "answer_memory_conflict_mcp_memory"]);
  assert.deepEqual(withGateTools(["recall_mcp_team-memory"], { name: "team-memory", memory: "group" }), ["recall_mcp_team-memory", "answer_memory_conflict_mcp_team-memory"]);
});

test("a voice that holds no recall gets nothing", () => {
  assert.deepEqual(withGateTools(["list_tags_mcp_memory"], memory), ["list_tags_mcp_memory"]);
});

test("a list that already names the tool is left as it is, and a mount that is not a memory server or has no allowlist is untouched", () => {
  const named = ["recall_mcp_memory", "answer_memory_conflict_mcp_memory"];
  assert.equal(withGateTools(named, memory), named);
  const other = ["recall_mcp_notes"];
  assert.equal(withGateTools(other, { name: "notes" }), other);
  assert.equal(withGateTools(undefined, memory), undefined);
});
