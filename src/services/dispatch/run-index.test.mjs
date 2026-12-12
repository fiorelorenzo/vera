// LOR-711: the conversation index is a cache over the run files, and the files stay the truth. What matters: a change
// made by ANOTHER process (the reservation under flock, the supervisor's finish, the reaper) shows up, a file that goes
// away is forgotten, and a record that moves to another conversation moves with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunIndex } from "./run-index.mjs";

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "run-index-"));
  mkdirSync(dir, { recursive: true });
  const put = (name, record) => writeFileSync(join(dir, `${name}.json`), JSON.stringify(record));
  return { dir, put, index: createRunIndex({ dir }), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};
const ids = (records) => records.map((r) => r.identifier).sort();

test("it is built from the files, grouped by conversation, and a run with no conversation is in none", () => {
  const s = setup();
  try {
    s.put("a", { identifier: "a", conversationId: "c1", state: "running" });
    s.put("b", { identifier: "b", conversationId: "c1", state: "finished" });
    s.put("c", { identifier: "c", conversationId: "c2", state: "running" });
    s.put("d", { identifier: "d", conversationId: null, state: "running" });
    s.put("e", { identifier: "e", state: "running" });
    writeFileSync(join(s.dir, "a.events.jsonl"), "{}\n");
    writeFileSync(join(s.dir, "x.json.123.tmp"), "{ torn");
    writeFileSync(join(s.dir, "broken.json"), "{ torn");
    s.index.refresh();
    assert.deepEqual(ids(s.index.runsOf("c1")), ["a", "b"]);
    assert.deepEqual(ids(s.index.runsOf("c2")), ["c"]);
    assert.deepEqual(s.index.runsOf("nope"), []);
    assert.deepEqual(s.index.conversations().map((c) => c.conversationId).sort(), ["c1", "c2"]);
  } finally { s.cleanup(); }
});

test("a change another process made is seen at the next refresh: a state change, a move to another conversation, a new run, a removal", () => {
  const s = setup();
  try {
    s.put("a", { identifier: "a", conversationId: "c1", state: "running" });
    s.index.refresh();
    assert.equal(s.index.runsOf("c1")[0].state, "running");

    s.put("a", { identifier: "a", conversationId: "c1", state: "finished", finishedAt: "2026-10-22T10:00:00Z" });
    s.index.refresh();
    assert.equal(s.index.runsOf("c1")[0].state, "finished");

    s.put("a", { identifier: "a", conversationId: "c2", state: "finished" });
    s.put("n", { identifier: "n", conversationId: "c1", state: "starting" });
    s.index.refresh();
    assert.deepEqual([ids(s.index.runsOf("c1")), ids(s.index.runsOf("c2"))], [["n"], ["a"]], "the run followed its conversation");

    rmSync(join(s.dir, "n.json"));
    s.index.refresh();
    assert.deepEqual(s.index.runsOf("c1"), []);
    assert.deepEqual(s.index.conversations().map((c) => c.conversationId), ["c2"], "a conversation with no run is gone");
  } finally { s.cleanup(); }
});

test("a rewrite of the same size in the same millisecond is still seen: the writer renames a new file over the old one, so its inode changes", () => {
  const s = setup();
  try {
    s.put("a", { identifier: "a", conversationId: "c1", state: "running" });
    s.index.refresh();
    for (const state of ["finished", "failed  ", "running "]) {
      writeFileSync(join(s.dir, "a.json.1.tmp"), JSON.stringify({ identifier: "a", conversationId: "c1", state }));
      renameSync(join(s.dir, "a.json.1.tmp"), join(s.dir, "a.json"));
      s.index.refresh();
      assert.equal(s.index.runsOf("c1")[0].state, state);
    }
  } finally { s.cleanup(); }
});

test("a write made in this process is visible at once through note()", () => {
  const s = setup();
  try {
    s.index.refresh();
    s.put("a", { identifier: "a", conversationId: "c1", state: "starting" });
    s.index.note("a.json", { identifier: "a", conversationId: "c1", state: "starting" });
    assert.deepEqual(ids(s.index.runsOf("c1")), ["a"], "before any refresh");
    s.index.note("gone.json", { identifier: "gone", conversationId: "c1" });
    assert.deepEqual(ids(s.index.runsOf("c1")), ["a"], "a file that is not there is not indexed");
  } finally { s.cleanup(); }
});

test("a directory that does not exist yet is an empty index", () => {
  const index = createRunIndex({ dir: join(tmpdir(), "run-index-missing-dir-xyz") });
  index.refresh();
  assert.deepEqual(index.conversations(), []);
});
