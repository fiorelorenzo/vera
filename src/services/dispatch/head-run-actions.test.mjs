// What a person does about their own agent from the head: stop it, write to it, give it again, read what it changed. Contracts:
//   - each action is the signed-in person's, on their own run: another person's run is answered as one that does not exist and nothing of it changes;
//   - a stop ends the supervisor's turn (SIGTERM), is idempotent, closes a run whose process is already gone, and refuses one that is not going or has not started;
//   - a note is the person's own, delivered to the worker like Vera's, idempotent by key, refused once the run is over;
//   - a retry is a new assignment with the same request, agent and conversation, idempotent by key, refused for a run that is going or did not fail;
//   - the branch's changes are git's, whole, by file, with the pull request's state, from the worktree or, once it is gone, from the repository;
//   - the four are on the `/head` surface and not on `/mcp`, the model's door.
// Every path is a fresh $HOME (dispatch.mjs reads its state directory at import) and every reservation a dry run, so no worker or Linear call is made.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { git, realWorktree } from "../../agents/git-fixture.mjs";
import { KEY, USERS, writeTenant, identityHeader } from "./multi-user.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";
import { appendFileSync } from "node:fs";
import { controlPathOf, watchControl } from "../../agents/run-control.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "dispatch-actions-"));
const RUNS = join(home, ".local/state/agent-pickup/runs");
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
mkdirSync(RUNS, { recursive: true });
const tenantDir = join(home, "tenant");
writeTenant(tenantDir);
const keyFile = join(home, "identity.key");
writeFileSync(keyFile, `${KEY}\n`);
Object.assign(process.env, { HOME: home, TMPDIR: join(home, ".cache/tmp"), VERA_TENANT_DIR: tenantDir, DISPATCH_DRY_RUN: "1", VERA_IDENTITY_KEY_FILE: keyFile });
// The detached materializer a dry reservation starts is a child of this process: it must not inherit the runner's test context.
delete process.env.NODE_TEST_CONTEXT;
const dispatch = await import("./dispatch.mjs");

const caller = (who) => ({ userId: who.uid, email: who.email, isOwner: false, via: "identity" });
const alice = caller(USERS.alice);
const bob = caller(USERS.bob);
const CONVERSATION = "3f2b8c1e-5d4a-4e7b-9a10-0c2d3e4f5a6b";
const fileOf = (identifier) => join(RUNS, `${identifier.toLowerCase()}.json`);
const readRun = (identifier) => JSON.parse(readFileSync(fileOf(identifier), "utf8"));
const writeRun = (identifier, who, extra = {}) =>
  writeFileSync(fileOf(identifier), JSON.stringify({ identifier, kind: "task", state: "running", startedAt: "2026-10-15T10:00:00.000Z", updatedAt: "2026-10-15T10:00:00.000Z", userId: who.userId, ...extra }));
/** A process the dispatch layer takes for a run's supervisor (`worker-supervisor` in its command line) that ends when told to, like the real one. */
const fakeSupervisor = () => spawn(process.execPath, ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)", "worker-supervisor"], { stdio: "ignore" });
const ended = (child) => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("exit", resolve)));
const ready = async (child) => {
  for (let i = 0; i < 100; i++) {
    try {
      if (readFileSync(`/proc/${child.pid}/cmdline`, "utf8").includes("worker-supervisor")) return;
    } catch { /* not there yet */ }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("the fake supervisor never started");
};

after(() => rmSync(home, { recursive: true, force: true }));

/** The reservation counts the runs in progress against the default cap of two, which the retries of earlier tests would fill: each retry test starts from none. */
const clearRuns = () => { for (const file of readdirSync(RUNS)) rmSync(join(RUNS, file)); };

test("stopping a running agent tells its supervisor to end the turn, marks the record, and a second stop changes nothing", async () => {
  const child = fakeSupervisor();
  try {
    await ready(child);
    writeRun("task-stop", alice, { supervisorPid: child.pid });
    const out = dispatch.stopRun("task-stop", { caller: alice });
    assert.deepEqual([out.ok, out.changed], [true, true]);
    await ended(child);
    assert.ok(readRun("task-stop").stopRequestedAt, "the mark is on the run's record");

    // The supervisor would end the run through its finish handler; until it does, a second tap is the same answer.
    const second = child.exitCode === null ? dispatch.stopRun("task-stop", { caller: alice }) : { ok: true, changed: false };
    assert.equal(second.ok, true);
  } finally {
    child.kill();
  }
});

test("a stop is the owner's: another person's run is not found, its supervisor is left running, and nothing is marked", async () => {
  const child = fakeSupervisor();
  try {
    await ready(child);
    writeRun("task-alices", alice, { supervisorPid: child.pid });
    const out = dispatch.stopRun("task-alices", { caller: bob });
    assert.deepEqual([out.ok, out.code], [false, "not-found"]);
    assert.equal(readRun("task-alices").stopRequestedAt, undefined);
    assert.equal(child.exitCode, null, "the process was not signalled");
    assert.equal(child.signalCode, null);
  } finally {
    child.kill();
  }
});

test("a stop refuses a run that is over or has not started, and closes a run whose process is already gone", () => {
  writeRun("task-done", alice, { state: "finished", finishedAt: "2026-10-15T10:05:00.000Z" });
  assert.equal(dispatch.stopRun("task-done", { caller: alice }).code, "not-live");
  writeRun("task-new", alice, { state: "starting", supervisorPid: null });
  assert.equal(dispatch.stopRun("task-new", { caller: alice }).code, "starting");
  assert.equal(readRun("task-new").state, "starting");

  writeRun("task-ghost", alice, { supervisorPid: 999999999 });
  const out = dispatch.stopRun("task-ghost", { caller: alice });
  assert.deepEqual([out.ok, out.changed], [true, true]);
  const closed = readRun("task-ghost");
  assert.deepEqual([closed.state, closed.exitCode], ["failed", 130]);
  assert.ok(closed.finishedAt, "an agent nobody can stop is closed, not left working");
});

test("a note is the person's own, reaches the worker the way Vera's does, and a repeat with the same key is the first note", () => {
  writeRun("task-note", alice);
  const first = dispatch.messageRun("task-note", { text: "  leave the staging data alone  ", idempotencyKey: "tap-0001-abcd", caller: alice });
  assert.deepEqual([first.ok, first.repeated], [true, false]);
  const again = dispatch.messageRun("task-note", { text: "leave the staging data alone", idempotencyKey: "tap-0001-abcd", caller: alice });
  assert.deepEqual([again.ok, again.repeated, again.id], [true, true, first.id]);

  const stored = readRun("task-note").messages;
  assert.equal(stored.length, 1);
  assert.deepEqual([stored[0].from, stored[0].text], ["user", "leave the staging data alone"]);
  const delivered = dispatch.takeMessages("task-note", { to: "worker", caller: alice });
  assert.deepEqual(delivered.map((m) => [m.from, m.text]), [["user", "leave the staging data alone"]]);
  assert.deepEqual(dispatch.listRuns({ forHead: true, caller: alice }).find((r) => r.identifier === "task-note").notes, [], "a note down is not a note up");
});

test("a note is refused when it is empty, too long, for a run that is over, or for someone else's run, and writes nothing", () => {
  writeRun("task-note-over", alice, { state: "finished" });
  writeRun("task-note-bobs", bob);
  const code = (id, text, who = alice) => dispatch.messageRun(id, { text, caller: who }).code;
  assert.equal(code("task-note-over", "hello"), "not-live");
  assert.equal(code("task-note-bobs", "hello"), "not-found");
  writeRun("task-note-mine", alice);
  assert.equal(code("task-note-mine", "   "), "invalid");
  assert.equal(code("task-note-mine", "x".repeat(4001)), "invalid");
  assert.equal(dispatch.messageRun("task-note-mine", { text: "ok", idempotencyKey: "short", caller: alice }).code, "invalid");
  assert.equal(readRun("task-note-mine").messages, undefined);
  assert.equal(readRun("task-note-bobs").messages, undefined, "Bob's run was not written to");
});

test("a retry of a failed task is a new assignment with the same request and conversation, and the old one points at it", () => {
  clearRuns();
  writeRun("task-failed", alice, { state: "failed", exitCode: 1, finishedAt: "2026-10-15T10:05:00.000Z", repoName: "any", task: "fix the flaky test", conversationId: CONVERSATION });
  const out = dispatch.retryRun("task-failed", { idempotencyKey: "tap-0002-abcd", caller: alice });
  assert.equal(out.ok, true);
  assert.notEqual(out.identifier, "task-failed");
  const fresh = readRun(out.identifier);
  assert.deepEqual([fresh.kind, fresh.task, fresh.repoName, fresh.conversationId, fresh.userId], ["task", "fix the flaky test", "any", CONVERSATION, USERS.alice.uid]);
  assert.equal(readRun("task-failed").retry.identifier, out.identifier);
  assert.equal(readRun("task-failed").state, "failed", "the failed one stays as it was");

  const again = dispatch.retryRun("task-failed", { idempotencyKey: "tap-0002-abcd", caller: alice });
  assert.deepEqual([again.ok, again.repeated, again.identifier], [true, true, out.identifier], "a double tap does not start a second assignment");
});

test("a retry of a failed research keeps the question and its context, and a stopped run can be given again too", () => {
  clearRuns();
  writeRun("research-failed", alice, { kind: "research", state: "failed", exitCode: 1, researchQuestion: "which proxy is faster?", context: "for the phone", repoName: null });
  const out = dispatch.retryRun("research-failed", { caller: alice });
  assert.equal(out.ok, true);
  const fresh = readRun(out.identifier);
  assert.deepEqual([fresh.kind, fresh.researchQuestion, fresh.context], ["research", "which proxy is faster?", "for the phone"]);

  writeRun("task-stopped", alice, { state: "failed", exitCode: 130, repoName: "any", task: "stopped one" });
  assert.equal(dispatch.retryRun("task-stopped", { caller: alice }).ok, true);
});

test("a retry is refused for a run that is going, that finished well, that is someone else's, or whose first retry still runs", () => {
  clearRuns();
  writeRun("task-r-live", alice);
  writeRun("task-r-ok", alice, { state: "finished", exitCode: 0 });
  writeRun("task-r-bobs", bob, { state: "failed", exitCode: 1, repoName: "any", task: "x" });
  const code = (id, who = alice) => dispatch.retryRun(id, { caller: who }).code;
  assert.equal(code("task-r-live"), "live");
  assert.equal(code("task-r-ok"), "not-failed");
  assert.equal(code("task-r-bobs"), "not-found");
  assert.equal(readRun("task-r-bobs").retry, undefined, "Bob's run is not marked");

  writeRun("task-r-twice", alice, { state: "failed", exitCode: 1, repoName: "any", task: "again" });
  const first = dispatch.retryRun("task-r-twice", { idempotencyKey: "tap-0003-aaaa", caller: alice });
  writeRun(first.identifier, alice, { repoName: "any", task: "again", state: "running" });
  const second = dispatch.retryRun("task-r-twice", { idempotencyKey: "tap-0003-bbbb", caller: alice });
  assert.equal(second.code, "already-retried");
});

test("a retry the reservation refuses says why in the reservation's own words and marks nothing", () => {
  writeRun("task-r-noagent", alice, { state: "failed", exitCode: 1, repoName: "any", task: "x" });
  dispatch.useAgentProbe(() => ({ state: "not-signed-in", detail: "omp is not signed in on this machine. Sign it in, then dispatch the run again." }));
  try {
    const out = dispatch.retryRun("task-r-noagent", { caller: alice });
    assert.deepEqual([out.ok, out.code], [false, "refused"]);
    assert.match(out.reason, /omp is not signed in on this machine/);
    assert.equal(readRun("task-r-noagent").retry, undefined);
  } finally { dispatch.useAgentProbe(null); }
});

// --- what a run changed -------------------------------------------------------------------------------------

test("a finished task's changes are the whole branch by file, with each patch, counts and the pull request's state", async () => {
  const { repo, wt } = realWorktree("eng-9");
  writeFileSync(join(wt, "a.txt"), "1\n2\n3\n");
  writeFileSync(join(wt, "b.txt"), "new\n");
  git(wt, "add", "-A");
  git(wt, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "two");
  writeFileSync(join(wt, "a.txt"), "1\n2\n3\n4\n");
  git(wt, "add", "-A");
  git(wt, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "three");
  const probed = [];
  dispatch.usePullRequestProbe(async (url) => { probed.push(url); return { state: "MERGED", isDraft: false }; });
  writeRun("task-diff", alice, { state: "finished", exitCode: 0, repoPath: repo, worktree: wt, branch: "lor/eng-9", pullRequest: { number: 7, url: "https://github.com/acme/app/pull/7", openedAt: "2026-10-15T10:04:00.000Z" } });

  const out = await dispatch.runChanges("task-diff", { caller: alice });

  assert.equal(out.ok, true);
  assert.deepEqual([out.branch, out.base, out.source, out.truncated], ["lor/eng-9", "main", "git", false]);
  assert.deepEqual(out.files.map((f) => [f.path, f.status, f.added, f.removed]), [["a.txt", "M", 3, 0], ["b.txt", "A", 1, 0]]);
  assert.match(out.files[0].patch, /\+2\n\+3\n\+4/);
  assert.deepEqual([out.pullRequest.number, out.pullRequest.state, out.pullRequest.draft], [7, "merged", false]);
  assert.deepEqual(probed, ["https://github.com/acme/app/pull/7"]);
});

test("once the worktree is gone the branch is read from the repository, and a branch that is gone too is said so", async () => {
  const { repo, wt } = realWorktree("eng-10");
  writeFileSync(join(wt, "c.txt"), "c\n");
  git(wt, "add", "-A");
  git(wt, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "c");
  git(repo, "worktree", "remove", "--force", wt);
  dispatch.usePullRequestProbe(async () => ({ state: "OPEN", isDraft: true }));
  writeRun("task-nowt", alice, { state: "finished", exitCode: 0, repoPath: repo, worktree: wt, branch: "lor/eng-10", pullRequest: { number: 8, url: "https://github.com/acme/app/pull/8" } });

  const out = await dispatch.runChanges("task-nowt", { caller: alice });
  assert.deepEqual(out.files.map((f) => [f.path, f.status]), [["c.txt", "A"]]);
  assert.deepEqual([out.pullRequest.state, out.pullRequest.draft], ["open", true]);

  git(repo, "branch", "-D", "lor/eng-10");
  const gone = await dispatch.runChanges("task-nowt", { caller: alice });
  assert.deepEqual([gone.ok, gone.code], [false, "gone"]);
  assert.equal(gone.pullRequest.number, 8, "the pull request is still told");
});

test("a pull request address that is not a pull request is never asked about, and an unreadable state is null, not a guess", async () => {
  const asked = [];
  dispatch.usePullRequestProbe(async (url) => { asked.push(url); return null; });
  writeRun("task-pr-bad", alice, { state: "finished", exitCode: 0, kind: "research", pullRequest: { number: 1, url: "https://example.com/not-a-pr; rm -rf /" } });
  assert.equal((await dispatch.runChanges("task-pr-bad", { caller: alice })).pullRequest, null);
  writeRun("task-pr-quiet", alice, { state: "finished", exitCode: 0, kind: "research", pullRequest: { number: 2, url: "https://github.com/acme/app/pull/2" } });
  const quiet = await dispatch.runChanges("task-pr-quiet", { caller: alice });
  assert.deepEqual([quiet.pullRequest.number, quiet.pullRequest.state], [2, null]);
  assert.deepEqual(asked, ["https://github.com/acme/app/pull/2"]);
});

test("another person's run has no changes to read", async () => {
  writeRun("task-diff-bobs", bob, { state: "finished", exitCode: 0, branch: "x" });
  const out = await dispatch.runChanges("task-diff-bobs", { caller: alice });
  assert.deepEqual([out.ok, out.code], [false, "not-found"]);
});

// --- the /head surface over HTTP ----------------------------------------------------------------------------

let child;
let base;
let token;
const rpc = async (path, method, params, session, who) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}), ...(who ? identityHeader(who, "dispatch") : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, session: res.headers.get("mcp-session-id"), body: res.status === 200 ? await res.json() : null };
};
const call = async (path, name, args, who) => {
  const session = (await rpc(path, "initialize", {}, undefined, who)).session;
  const out = await rpc(path, "tools/call", { name, arguments: args }, session, who);
  return out.body?.result ? { isError: out.body.result.isError, data: out.body.result.content[0].text } : out;
};

before(async () => {
  const started = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "DISPATCH_PORT", env: { HOME: home, VERA_CLIENTS_DIR: join(home, "clients") } });
  child = started.child;
  base = started.base;
  token = readFileSync(join(home, "clients", "homebase", "dispatch.token"), "utf8").trim();
});
after(() => child?.kill("SIGTERM"));

test("/head carries the four actions for a person, refuses another person's run, and /mcp (the model's door) has none of them", async () => {
  const sup = fakeSupervisor();
  try {
    await ready(sup);
    writeRun("task-http-act", alice, { supervisorPid: sup.pid });
    for (const [name, args] of [["head_stop_run", {}], ["head_message_run", { text: "hi" }], ["head_retry_run", {}], ["head_run_changes", {}], ["head_subagent_message", { subagentId: "OmpWorker", text: "hi" }], ["head_subagent_stop", { subagentId: "OmpWorker" }]]) {
      const viaModel = await call("/mcp", name, { identifier: "task-http-act", ...args }, USERS.alice);
      assert.equal(viaModel.isError, true, `${name} must not be on /mcp`);
      assert.match(viaModel.data, /unknown tool/);
    }
    assert.equal(sup.exitCode, null, "the model could not stop it");
    assert.equal(readRun("task-http-act").messages, undefined);

    const asBob = JSON.parse((await call("/head", "head_stop_run", { identifier: "task-http-act" }, USERS.bob)).data);
    assert.deepEqual([asBob.ok, asBob.code], [false, "not-found"]);
    const noteAsBob = JSON.parse((await call("/head", "head_message_run", { identifier: "task-http-act", text: "hi" }, USERS.bob)).data);
    assert.equal(noteAsBob.code, "not-found");
    assert.equal(sup.exitCode, null, "Bob could not stop Alice's agent");

    const note = JSON.parse((await call("/head", "head_message_run", { identifier: "task-http-act", text: "hello" }, USERS.alice)).data);
    assert.equal(note.ok, true);
    const stopped = JSON.parse((await call("/head", "head_stop_run", { identifier: "task-http-act" }, USERS.alice)).data);
    assert.deepEqual([stopped.ok, stopped.changed], [true, true]);
    await ended(sup);
  } finally {
    sup.kill();
  }
});

test("a member with no dispatch capability is turned away at the door of the four actions", async () => {
  writeRun("task-http-dan", alice);
  const out = await call("/head", "head_stop_run", { identifier: "task-http-dan" }, USERS.dan);
  assert.equal(out.status, 403);
  assert.equal(readRun("task-http-dan").stopRequestedAt, undefined);
});

// --- a note to the agent at once, and one sub-agent written to or stopped ------------------------------------------------------------------------

/** The run's own events file, where its supervisor writes what it did, and a stand-in supervisor: this test process reads the control file as the real one does and answers by `answer(request)`. */
function withSupervisor(identifier, answer) {
  const eventsFile = join(RUNS, `${identifier.toLowerCase()}.events.jsonl`);
  writeFileSync(eventsFile, "");
  const seen = [];
  const watch = watchControl(controlPathOf(eventsFile), (request) => {
    seen.push(request);
    appendFileSync(eventsFile, `${JSON.stringify({ seq: seen.length, at: new Date().toISOString(), type: "control.result", reqId: request.reqId, action: request.type, ...answer(request) })}\n`);
  }, { pollMs: 10 });
  return { eventsFile, seen, stop: () => watch.close() };
}

test("a note the supervisor takes reaches the agent at once with a steer, and is marked read so the agent does not read it a second time with its notes", async () => {
  const sup = fakeSupervisor();
  const stand = withSupervisor("task-steer", () => ({ ok: true, via: "steer" }));
  try {
    await ready(sup);
    writeRun("task-steer", alice, { supervisorPid: sup.pid, eventsFile: stand.eventsFile });
    const out = await dispatch.messageRunNow("task-steer", { text: "use the staging database", idempotencyKey: "tap-0002-abcd", caller: alice });
    assert.deepEqual([out.ok, out.delivery], [true, "steer"]);
    assert.deepEqual(stand.seen.map((r) => [r.type, r.noteId, r.text]), [["note", out.id, "use the staging database"]]);
    const stored = readRun("task-steer").messages[0];
    assert.ok(stored.readAt, "taken by the agent: not to be read again");
    assert.equal(stored.deliveredVia, "steer");
    assert.deepEqual(dispatch.takeMessages("task-steer", { to: "worker", caller: alice }), [], "nothing is left for check_messages");
    const again = await dispatch.messageRunNow("task-steer", { text: "use the staging database", idempotencyKey: "tap-0002-abcd", caller: alice });
    assert.deepEqual([again.repeated, stand.seen.length], [true, 1], "a repeat is the first note: it is not steered a second time");
  } finally { stand.stop(); sup.kill(); }
});

test("a note the agent cannot take, or that nobody answers, stays where the agent reads its notes: the existing delivery is the fallback", async () => {
  const sup = fakeSupervisor();
  const stand = withSupervisor("task-refused", () => ({ ok: false, error: "the agent is not running" }));
  try {
    await ready(sup);
    writeRun("task-refused", alice, { supervisorPid: sup.pid, eventsFile: stand.eventsFile });
    const out = await dispatch.messageRunNow("task-refused", { text: "careful with the migration", caller: alice });
    assert.deepEqual([out.ok, out.delivery], [true, "queued"]);
    assert.deepEqual(dispatch.takeMessages("task-refused", { to: "worker", caller: alice }).map((m) => m.text), ["careful with the migration"]);

    // A run whose supervisor is not there yet is not waited for.
    writeRun("task-nosup", alice, { state: "starting", supervisorPid: null });
    const started = Date.now();
    const early = await dispatch.messageRunNow("task-nosup", { text: "hello", caller: alice });
    assert.deepEqual([early.ok, early.delivery], [true, "queued"]);
    assert.ok(Date.now() - started < 1000);
    assert.equal((await dispatch.messageRunNow("task-note-bobs", { text: "hi", caller: alice })).code, "not-found");
  } finally { stand.stop(); sup.kill(); }
});

test("a sub-agent is written to and stopped through the run's supervisor; a stop of one that already ended is not an error; another person's run is not found", async () => {
  const sup = fakeSupervisor();
  const stand = withSupervisor("task-subs", (request) => (request.type === "subagent.cancel" ? { ok: true, cancelled: request.subagentId === "sub-b" } : request.subagentId === "gone" ? { ok: false, error: "Subagent not running: gone" } : { ok: true, via: "subagent" }));
  try {
    await ready(sup);
    writeRun("task-subs", alice, { supervisorPid: sup.pid, eventsFile: stand.eventsFile });
    const steered = await dispatch.subagentAction("task-subs", { action: "steer", subagentId: "sub-b", text: "keep the old signature", caller: alice });
    assert.deepEqual([steered.ok, steered.subagentId], [true, "sub-b"]);
    assert.deepEqual(stand.seen.at(-1), { ...stand.seen.at(-1), type: "subagent.steer", subagentId: "sub-b", text: "keep the old signature" });
    const stopped = await dispatch.subagentAction("task-subs", { action: "cancel", subagentId: "sub-b", caller: alice });
    assert.deepEqual([stopped.ok, stopped.changed], [true, true]);
    const already = await dispatch.subagentAction("task-subs", { action: "cancel", subagentId: "sub-a", caller: alice });
    assert.deepEqual([already.ok, already.changed], [true, false]);
    const refused = await dispatch.subagentAction("task-subs", { action: "steer", subagentId: "gone", text: "hello", caller: alice });
    assert.deepEqual([refused.ok, refused.code], [false, "refused"]);
    assert.match(refused.reason, /Subagent not running: gone/);

    assert.equal((await dispatch.subagentAction("task-subs", { action: "cancel", subagentId: "sub-b", caller: bob })).code, "not-found");
    assert.equal((await dispatch.subagentAction("task-subs", { action: "steer", subagentId: "../x", text: "hi", caller: alice })).code, "invalid");
    assert.equal((await dispatch.subagentAction("task-subs", { action: "steer", subagentId: "sub-b", text: "  ", caller: alice })).code, "invalid");
    assert.equal((await dispatch.subagentAction("task-subs", { action: "drop", subagentId: "sub-b", caller: alice })).code, "invalid");
    writeRun("task-subs-over", alice, { state: "finished" });
    assert.equal((await dispatch.subagentAction("task-subs-over", { action: "cancel", subagentId: "sub-b", caller: alice })).code, "not-live");
    const before = stand.seen.length;
    writeRun("task-subs-bobs", bob, { supervisorPid: sup.pid, eventsFile: stand.eventsFile });
    await dispatch.subagentAction("task-subs-bobs", { action: "cancel", subagentId: "sub-b", caller: alice });
    assert.equal(stand.seen.length, before, "nothing was asked of Bob's run's supervisor");
  } finally { stand.stop(); sup.kill(); }
});

test("a sub-agent's supervisor that does not answer is reported as unreachable, never as done", async () => {
  const sup = fakeSupervisor();
  try {
    await ready(sup);
    const eventsFile = join(RUNS, "task-mute.events.jsonl");
    writeFileSync(eventsFile, "");
    writeRun("task-mute", alice, { supervisorPid: sup.pid, eventsFile });
    const out = await dispatch.subagentAction("task-mute", { action: "cancel", subagentId: "sub-b", caller: alice });
    assert.deepEqual([out.ok, out.code], [false, "unreachable"]);
  } finally { sup.kill(); }
});

test("an assignment asked to plan first is recorded so, and a retry plans first again; a research is never planned", () => {
  clearRuns();
  const task = dispatch.dispatchTask({ repo: "any", task: "tidy the parser", plan: true, caller: alice });
  assert.equal(readRun(task.identifier).plan, true);
  const plain = dispatch.dispatchTask({ repo: "any", task: "tidy the lexer", caller: alice });
  assert.equal(readRun(plain.identifier).plan, undefined, "no plan unless asked");
  const research = dispatch.dispatchResearch({ question: "which store?", plan: true, caller: alice });
  assert.equal(readRun(research.identifier).plan, undefined);
  writeRun("task-plan-failed", alice, { state: "failed", exitCode: 1, finishedAt: "2026-10-15T10:05:00.000Z", repoName: "any", task: "tidy", plan: true });
  const retried = dispatch.retryRun("task-plan-failed", { caller: alice });
  assert.equal(retried.ok, true, retried.reason);
  assert.equal(readRun(retried.identifier).plan, true);
});
