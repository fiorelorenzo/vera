// LOR-710 and LOR-711: the head reads one conversation's agents, counts them for the sidebar and reads a run's whole
// transcript in pages. Contracts:
//   - a person's list and counts hold their own runs only: another person's run is never listed, counted or readable,
//     even in a conversation both of them have runs in, and a run with no stamp is the owner's;
//   - `live`, `waiting` and `unseenEnded` follow the tray's own rules, and the sidebar order is waiting, working, unseen;
//   - `dispatch.use` gates the three head tools exactly as it gates `head_list_runs`;
// Every path is a fresh $HOME (dispatch.mjs reads its state directory at import).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, USERS, writeTenant, identityHeader } from "./multi-user.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "dispatch-conv-"));
const RUNS = join(home, ".local/state/agent-pickup/runs");
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
mkdirSync(RUNS, { recursive: true });
const tenantDir = join(home, "tenant");
writeTenant(tenantDir);
const keyFile = join(home, "identity.key");
writeFileSync(keyFile, `${KEY}\n`);
Object.assign(process.env, { HOME: home, TMPDIR: join(home, ".cache/tmp"), ASSISTANT_TENANT_DIR: tenantDir, DISPATCH_DRY_RUN: "1", ASSISTANT_IDENTITY_KEY_FILE: keyFile });
// The detached materializer a dry run starts is a child of this test process: it must not inherit the runner's test context.
delete process.env.NODE_TEST_CONTEXT;
const dispatch = await import("./dispatch.mjs");

const caller = (who, isOwner = false) => ({ userId: who.uid, email: who.email, isOwner, via: "identity" });
const alice = caller(USERS.alice);
const bob = caller(USERS.bob);
const owner = caller(USERS.owner, true);

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const C3 = "33333333-3333-4333-8333-333333333333";
const C4 = "44444444-4444-4444-8444-444444444444";
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const DAY = 24 * 3600_000;
const fileOf = (identifier) => join(RUNS, `${identifier.toLowerCase()}.json`);
const writeRun = (identifier, who, extra = {}) =>
  writeFileSync(fileOf(identifier), JSON.stringify({ identifier, kind: "task", state: "running", startedAt: ago(3600_000), updatedAt: ago(60_000), ...(who ? { userId: who.userId } : {}), ...extra }));
const ended = (extra = {}) => ({ state: "finished", finishedAt: ago(600_000), updatedAt: ago(600_000), ...extra });
const idsOf = (rows) => rows.map((r) => r.identifier).sort();

after(() => rmSync(home, { recursive: true, force: true }));

before(() => {
  // Alice: C1 has two live runs (one asks her something) and one unseen ended; C2 one live; C3 only ended runs she
  // already dealt with or that are older than the tray's week; C4 one unseen ended run only.
  writeRun("a-live", alice, { conversationId: C1 });
  writeRun("a-asks", alice, { conversationId: C1, question: { id: "q1", text: "which host?", askedAt: ago(1000) } });
  writeRun("a-ended", alice, ended({ conversationId: C1 }));
  writeRun("a-c2", alice, { conversationId: C2, updatedAt: ago(10_000) });
  writeRun("a-seen", alice, ended({ conversationId: C3, seenAt: ago(1000) }));
  writeRun("a-dismissed", alice, ended({ conversationId: C3, dismissedAt: ago(1000) }));
  writeRun("a-old", alice, ended({ conversationId: C3, finishedAt: ago(8 * DAY), updatedAt: ago(8 * DAY), startedAt: ago(8 * DAY) }));
  writeRun("a-unseen", alice, ended({ conversationId: C4, finishedAt: ago(2 * DAY), updatedAt: ago(2 * DAY) }));
  writeRun("a-none", alice, { conversationId: null });
  // Bob has runs in the same conversation as Alice's (a shared id must not let one see the other's) and one of his own.
  writeRun("b-live", bob, { conversationId: C1 });
  writeRun("b-asks", bob, { conversationId: C1, question: { id: "q2", text: "secret?", askedAt: ago(1000) } });
  writeRun("b-own", bob, { conversationId: "55555555-5555-4555-8555-555555555555" });
  // A run from before the stamp existed is the owner's.
  writeRun("o-legacy", null, { conversationId: C2 });
});

test("a conversation's list holds that conversation's runs of the caller, and nobody else's, even in a shared conversation", () => {
  const forHead = (who, conversationId) => dispatch.listRuns({ forHead: true, caller: who, conversationId });
  assert.deepEqual(idsOf(forHead(alice, C1)), ["a-asks", "a-ended", "a-live"]);
  assert.deepEqual(idsOf(forHead(bob, C1)), ["b-asks", "b-live"]);
  assert.deepEqual(idsOf(forHead(alice, C2)), ["a-c2"], "the owner's unstamped run in the same conversation is not hers");
  assert.deepEqual(idsOf(forHead(owner, C2)), ["o-legacy"]);
  assert.deepEqual(forHead(bob, C4), [], "a conversation of someone else's is an empty list, not a refusal");
  assert.deepEqual(forHead(alice, "99999999-9999-4999-8999-999999999999"), []);
  assert.deepEqual(forHead(alice, C1).find((r) => r.identifier === "a-asks").waitingOn.question, "which host?");
  assert.equal(forHead(alice, C1).every((r) => r.conversationId === C1), true);
});

test("without a conversation the list is what it was: every run of the caller, in or out of a conversation", () => {
  assert.ok(idsOf(dispatch.listRuns({ forHead: true, caller: alice })).includes("a-none"));
  assert.equal(idsOf(dispatch.listRuns({ forHead: true, caller: alice })).some((id) => id.startsWith("b-")), false);
});

test("counts: live, waiting and unseen-ended per conversation, in the order the sidebar shows them", () => {
  assert.deepEqual(dispatch.runCounts({ caller: alice }), [
    { conversationId: C1, live: 2, waiting: 1, unseenEnded: 1 },
    { conversationId: C2, live: 1, waiting: 0, unseenEnded: 0 },
    { conversationId: C4, live: 0, waiting: 0, unseenEnded: 1 },
  ]);
});

test("counts never include another person's runs, and a conversation with nothing to show is left out", () => {
  const bobs = dispatch.runCounts({ caller: bob });
  assert.deepEqual(bobs.map((c) => c.conversationId).sort(), [C1, "55555555-5555-4555-8555-555555555555"].sort());
  assert.deepEqual(bobs.find((c) => c.conversationId === C1), { conversationId: C1, live: 2, waiting: 1, unseenEnded: 0 });
  assert.deepEqual(dispatch.runCounts({ caller: owner }), [{ conversationId: C2, live: 1, waiting: 0, unseenEnded: 0 }]);
  assert.equal(dispatch.runCounts({ caller: alice }).some((c) => c.conversationId === C3), false, "seen, dismissed and a week old are nothing to show");
});

test("a conversation with a waiting agent comes before one with a newer working agent", () => {
  const first = dispatch.runCounts({ caller: alice })[0];
  assert.equal(first.conversationId, C1, "C1 waits on her; C2's run is newer");
});

test("what another process writes is counted at the next read: a run ending, a run being opened", () => {
  writeRun("a-live", alice, ended({ conversationId: C1 }));
  assert.deepEqual(dispatch.runCounts({ caller: alice }).find((c) => c.conversationId === C1), { conversationId: C1, live: 1, waiting: 1, unseenEnded: 2 });
  writeRun("a-live", alice, ended({ conversationId: C1, seenAt: ago(10) }));
  assert.deepEqual(dispatch.runCounts({ caller: alice }).find((c) => c.conversationId === C1), { conversationId: C1, live: 1, waiting: 1, unseenEnded: 1 });
  writeRun("a-live", alice, { conversationId: C1 });
});

test("a change this process makes is counted at once: clearing an ended run", () => {
  assert.equal(dispatch.clearRun("a-unseen", { as: "seen", caller: alice }).ok, true);
  assert.equal(dispatch.runCounts({ caller: alice }).some((c) => c.conversationId === C4), false);
});

test("a run's transcript is the caller's alone", () => {
  writeFileSync(join(RUNS, "a-live.events.jsonl"), `${[1, 2, 3].map((i) => JSON.stringify({ seq: i, at: ago(1000), type: "message", text: `m${i}`, final: false })).join("\n")}\n`);
  assert.deepEqual(dispatch.runEvents("a-live", { caller: alice }).events.map((e) => e.text), ["m1", "m2", "m3"]);
  assert.deepEqual(dispatch.runEvents("a-live", { caller: bob }), { ok: false, code: "not-found", reason: "no assignment recorded for a-live" });
  assert.equal(dispatch.runEvents("a-live", { caller: owner }).ok, false, "even the owner reads only what is theirs on a multi-user installation");
});

// --- the /head surface and the start tools, over HTTP --------------------------------------------

let child;
let base;
let token;
const rpc = async (path, method, params, { session, who } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}), ...(who ? identityHeader(who, "dispatch") : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, session: res.headers.get("mcp-session-id"), body: res.status === 200 ? await res.json() : null };
};
/** A tools/call as `who`; `meta` is the call's own `_meta` (LibreChat sends the conversation there). */
const call = async (path, name, args, who, meta) => {
  const session = (await rpc(path, "initialize", {}, { who })).session;
  const out = await rpc(path, "tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, { session, who });
  return out.body?.result ? { status: 200, isError: out.body.result.isError, data: out.body.result.content[0].text, structured: out.body.result.structuredContent } : out;
};

before(async () => {
  const started = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "DISPATCH_PORT", env: { HOME: home, ASSISTANT_CLIENTS_DIR: join(home, "clients") } });
  child = started.child;
  base = started.base;
  token = readFileSync(join(home, "clients", "homebase", "dispatch.token"), "utf8").trim();
});
after(() => child?.kill("SIGTERM"));

test("/head lists the three conversation tools to a person with dispatch.use, and /mcp does not carry them", async () => {
  const names = async (path, who) => (await rpc(path, "tools/list", {}, { session: (await rpc(path, "initialize", {}, { who })).session, who })).body.result.tools.map((t) => t.name);
  const head = await names("/head", USERS.alice);
  for (const tool of ["head_list_runs", "head_run_counts", "head_run_events"]) assert.ok(head.includes(tool), tool);
  assert.equal((await names("/mcp", USERS.alice)).some((n) => n === "head_run_counts" || n === "head_run_events"), false);
  assert.equal((await names("/head", USERS.dan)).some((n) => n.startsWith("head_run") || n === "head_list_runs"), false, "a person without dispatch.use is not shown them");
});

test("a session id the server does not know is 404, a missing one 400, and a new initialize works again", async () => {
  for (const path of ["/mcp", "/head"]) {
    assert.equal((await rpc(path, "tools/list", {}, { session: "stale-123", who: USERS.alice })).status, 404, `${path} stale`);
    assert.equal((await rpc(path, "tools/list", {}, { who: USERS.alice })).status, 400, `${path} missing`);
    const session = (await rpc(path, "initialize", {}, { who: USERS.alice })).session;
    assert.equal((await rpc(path, "tools/list", {}, { session, who: USERS.alice })).status, 200, `${path} after initialize`);
  }
});

test("a person without dispatch.use is refused all three at the door, as head_list_runs is", async () => {
  for (const [name, args] of [["head_list_runs", {}], ["head_run_counts", {}], ["head_run_events", { runId: "a-live" }]]) {
    const session = (await rpc("/head", "initialize", {}, { who: USERS.dan })).session;
    const refused = await rpc("/head", "tools/call", { name, arguments: args }, { session, who: USERS.dan });
    assert.equal(refused.status, 403, name);
  }
});

test("head_list_runs with a conversation, head_run_counts and head_run_events answer the signed-in person only", async () => {
  const list = JSON.parse((await call("/head", "head_list_runs", { conversationId: C1 }, USERS.alice)).data);
  assert.deepEqual(idsOf(list), ["a-asks", "a-ended", "a-live"]);
  const counts = JSON.parse((await call("/head", "head_run_counts", {}, USERS.bob)).data);
  assert.deepEqual(counts.find((c) => c.conversationId === C1), { conversationId: C1, live: 2, waiting: 1, unseenEnded: 0 });
  const page = JSON.parse((await call("/head", "head_run_events", { runId: "a-live", cursor: 1, limit: 1 }, USERS.alice)).data);
  assert.deepEqual([page.ok, page.events.map((e) => e.text), page.nextCursor, page.more, page.finished], [true, ["m2"], 2, true, false]);
  const stolen = JSON.parse((await call("/head", "head_run_events", { runId: "a-live" }, USERS.bob)).data);
  assert.deepEqual([stolen.ok, stolen.code], [false, "not-found"]);
});

test("malformed arguments are refused in words, before anything is read", async () => {
  const bad = await call("/head", "head_list_runs", { conversationId: "../../etc" }, USERS.alice);
  assert.equal(bad.isError, true);
  assert.match(bad.data, /not a conversation id/);
  for (const args of [{ runId: "a-live", cursor: -1 }, { runId: "a-live", cursor: "x" }, { runId: "a-live", limit: 0 }, { runId: "a-live", limit: 5000 }, { runId: "a-live", limit: 1.5 }]) {
    const out = JSON.parse((await call("/head", "head_run_events", args, USERS.alice)).data);
    assert.deepEqual([out.ok, out.code], [false, "invalid"], JSON.stringify(args));
  }
  assert.equal((await call("/head", "head_run_events", {}, USERS.alice)).isError, true);
});
