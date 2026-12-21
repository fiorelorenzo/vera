// `endHandoff` decides which open handoff to close and who may. It reads the same per-profile
// records a real request writes, so the test plants them in a fresh $HOME and runs
// with no browser to touch: what is under test is the decision and the record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "handoff-end-"));
process.env.HOME = home;
const stateDir = join(home, ".local/state/agent-handoff");
const recordsDir = join(stateDir, "by-profile");
const { endHandoff, handoffRecordFor, listOpenHandoffs } = await import("./handoff.mjs");

function plant(overrides = {}) {
  mkdirSync(recordsDir, { recursive: true });
  const record = {
    id: `id-${overrides.profile ?? "outpost"}`,
    profile: "outpost",
    reason: "Login su Buffer",
    requestedBy: "vera",
    pid: process.pid,
    status: "open",
    gateId: "gate_x",
    runId: "run_x",
    deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
    ...overrides,
  };
  writeFileSync(join(recordsDir, `${record.profile}.json`), JSON.stringify(record));
}
const clear = () => rmSync(recordsDir, { recursive: true, force: true });
const open = () => listOpenHandoffs().map((h) => h.profile).sort();
test.beforeEach(clear);

test.after(() => rmSync(home, { recursive: true, force: true }));

test("nothing open: refused with the reason, nothing written", async () => {
  assert.deepEqual(await endHandoff(), { closed: false, reason: "no handoff is open" });
});

test("a handoff a worker asked for is not closed on Vera's word", async () => {
  plant({ requestedBy: "task-4f2a1c" });
  const result = await endHandoff();
  assert.equal(result.closed, false);
  assert.match(result.reason, /requested by task-4f2a1c/);
  assert.equal(handoffRecordFor(open()[0]).status, "open");
});

test("a takeover the person started from the browser panel is not closed on Vera's word", async () => {
  plant({ requestedBy: "person" });
  const result = await endHandoff();
  assert.equal(result.closed, false);
  assert.match(result.reason, /requested by person/);
  assert.equal(handoffRecordFor(open()[0]).status, "open");
});

test("a client voice cannot close a handoff on another profile", async () => {
  plant({ profile: "main" });
  const result = await endHandoff({ profile: "acme" });
  assert.equal(result.closed, false);
  assert.equal(result.reason, "no handoff is open on this profile (acme)");
  assert.deepEqual(open(), ["main"]);
});

test("with no profile named: the one open, whatever conversation asked for it", async () => {
  plant({ conversationId: "other" });
  assert.deepEqual(await endHandoff({ conversationId: "mine" }), { closed: true, profile: "outpost" });
});

test("with no profile named and several open: the one this conversation asked for", async () => {
  plant({ conversationId: "mine" });
  plant({ profile: "main", conversationId: "other" });
  assert.deepEqual(await endHandoff({ conversationId: "mine" }), { closed: true, profile: "outpost" });
  assert.deepEqual(open(), ["main"]);
});

test("several in the same conversation are not guessed at: they are listed", async () => {
  plant({ conversationId: "mine" });
  plant({ profile: "main", conversationId: "mine" });
  plant({ profile: "acme", conversationId: "other" });
  const result = await endHandoff({ conversationId: "mine" });
  assert.equal(result.closed, false);
  assert.match(result.reason, /\(main, outpost\)/);
  assert.deepEqual(open(), ["acme", "main", "outpost"]);
});

test("several, none of this conversation: nothing is closed and all are listed", async () => {
  plant({ conversationId: "one" });
  plant({ profile: "main", conversationId: "two" });
  for (const conversationId of ["mine", null]) {
    const result = await endHandoff({ conversationId });
    assert.equal(result.closed, false);
    assert.match(result.reason, /\(main, outpost\)/);
  }
  assert.deepEqual(await endHandoff({ profile: "main" }), { closed: true, profile: "main" });
});

test("Vera's own handoff closes, the record says who closed it, and a second call is refused", async () => {
  plant();
  assert.deepEqual(await endHandoff({ profile: "outpost" }), { closed: true, profile: "outpost" });
  const cur = handoffRecordFor("outpost");
  assert.equal(cur.status, "closed");
  assert.equal(cur.note, "closed by Vera");
  assert.equal((await endHandoff()).closed, false);
});

test("the panel's 'I am done' (requester: person) closes a handoff the person started, and says so in the record", async () => {
  plant({ requestedBy: "person" });
  assert.deepEqual(await endHandoff({ profile: "outpost", requester: "person" }), { closed: true, profile: "outpost" });
  assert.equal(handoffRecordFor("outpost").note, "closed by the person");
});

test("requester: person never closes Vera's or a worker's handoff", async () => {
  for (const requestedBy of ["vera", "task-4f2a1c"]) {
    plant({ requestedBy });
    const result = await endHandoff({ requester: "person" });
    assert.equal(result.closed, false, requestedBy);
    assert.equal(result.reason, "this handoff was not started from the panel");
    assert.doesNotMatch(JSON.stringify(result), /task-4f2a1c|vera|T\d\d:/, "no requester and no deadline reach the panel");
    assert.equal(handoffRecordFor(open()[0]).status, "open");
  }
});
