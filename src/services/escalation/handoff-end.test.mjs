// LOR-494: `endHandoff` decides who may close the one open handoff on the box. It reads the
// same `current.json` a real request writes, so the test plants one in a fresh $HOME and runs
// with no browser to touch: what is under test is the decision and the record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "handoff-end-"));
process.env.HOME = home;
const stateDir = join(home, ".local/state/agent-handoff");
const currentFile = join(stateDir, "current.json");
const { endHandoff, currentHandoff } = await import("./handoff.mjs");

function plant(overrides = {}) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    currentFile,
    JSON.stringify({
      id: "11111111-1111-1111-1111-111111111111",
      profile: "outpost",
      reason: "Login su Buffer",
      requestedBy: "assistant",
      pid: process.pid,
      status: "open",
      url: "http://box.example/x/vnc.html",
      gateId: "gate_x",
      runId: "run_x",
      deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
      ...overrides,
    }),
  );
}

test.after(() => rmSync(home, { recursive: true, force: true }));

test("nothing open: refused with the reason, nothing written", async () => {
  rmSync(currentFile, { force: true });
  assert.deepEqual(await endHandoff(), { closed: false, reason: "no handoff is open" });
});

test("a handoff a worker asked for is not closed on the assistant's word", async () => {
  plant({ requestedBy: "task-4f2a1c" });
  const result = await endHandoff();
  assert.equal(result.closed, false);
  assert.match(result.reason, /requested by task-4f2a1c/);
  assert.equal(currentHandoff().status, "open");
});

test("a takeover the person started from the browser panel is not closed on the assistant's word", async () => {
  plant({ requestedBy: "person" });
  const result = await endHandoff();
  assert.equal(result.closed, false);
  assert.match(result.reason, /requested by person/);
  assert.equal(currentHandoff().status, "open");
});

test("a client voice cannot close a handoff on another profile", async () => {
  plant({ profile: "main" });
  const result = await endHandoff({ profile: "acme" });
  assert.equal(result.closed, false);
  assert.match(result.reason, /another profile \(main\)/);
  assert.equal(currentHandoff().status, "open");
});

test("the assistant's own handoff closes, the record says who closed it, and a second call is refused", async () => {
  plant();
  assert.deepEqual(await endHandoff({ profile: "outpost" }), { closed: true, profile: "outpost" });
  const cur = JSON.parse(readFileSync(currentFile, "utf8"));
  assert.equal(cur.status, "closed");
  assert.equal(cur.note, "closed by the assistant");
  assert.equal((await endHandoff()).closed, false);
});

test("the panel's 'I am done' (requester: person) closes a handoff the person started, and says so in the record", async () => {
  plant({ requestedBy: "person" });
  assert.deepEqual(await endHandoff({ profile: "outpost", requester: "person" }), { closed: true, profile: "outpost" });
  assert.equal(JSON.parse(readFileSync(currentFile, "utf8")).note, "closed by the person");
});

test("requester: person never closes the assistant's or a worker's handoff", async () => {
  for (const requestedBy of ["assistant", "task-4f2a1c"]) {
    plant({ requestedBy });
    const result = await endHandoff({ requester: "person" });
    assert.equal(result.closed, false, requestedBy);
    assert.equal(result.reason, "this handoff was not started from the panel");
    assert.doesNotMatch(JSON.stringify(result), /task-4f2a1c|assistant|T\d\d:/, "no requester and no deadline reach the panel");
    assert.equal(currentHandoff().status, "open");
  }
});
