import { test } from "node:test";
import assert from "node:assert/strict";
import { withGateTools } from "./memory-gate-tools.mjs";

const memory = { name: "memory", memory: "personal" };

test("a voice that keeps recall and retain gets the gate's two tools on that mount, under that mount's key, and the group mount's own", () => {
  const keep = ["recall_mcp_memory", "retain_mcp_memory", "invalidate_memory_mcp_memory"];
  assert.deepEqual(withGateTools(keep, memory), [...keep, "answer_memory_conflict_mcp_memory", "correct_memory_mcp_memory"]);
  assert.deepEqual(withGateTools(["recall_mcp_team-memory", "retain_mcp_team-memory"], { name: "team-memory", memory: "group" }), ["recall_mcp_team-memory", "retain_mcp_team-memory", "answer_memory_conflict_mcp_team-memory", "correct_memory_mcp_team-memory"]);
});

test("a voice that only reads gets the answer tool and not the correction; one that holds neither recall nor retain gets nothing", () => {
  assert.deepEqual(withGateTools(["recall_mcp_memory", "list_tags_mcp_memory"], memory), ["recall_mcp_memory", "list_tags_mcp_memory", "answer_memory_conflict_mcp_memory"]);
  assert.deepEqual(withGateTools(["list_tags_mcp_memory"], memory), ["list_tags_mcp_memory"]);
});

test("a list that already names the tools is left as it is, and a mount that is not a memory server or has no allowlist is untouched", () => {
  const named = ["recall_mcp_memory", "answer_memory_conflict_mcp_memory", "retain_mcp_memory", "correct_memory_mcp_memory"];
  assert.equal(withGateTools(named, memory), named);
  const other = ["recall_mcp_notes"];
  assert.equal(withGateTools(other, { name: "notes" }), other);
  assert.equal(withGateTools(undefined, memory), undefined);
});
