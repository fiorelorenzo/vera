// LOR-637: runs belong to the person who started them. Two accounts on one installation (Alice and Bob) each see only
// their own runs, questions and messages; a member with no `dispatch.use` is turned away at the HTTP door; an old run
// file with no stamp is the owner's and nobody else's.
//
// Every path is a fresh $HOME (dispatch.mjs reads its state directory at import), and runs are dry runs
// (`DISPATCH_DRY_RUN=1`), so no worktree, worker or Linear call is ever made.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, USERS, writeTenant, identityHeader } from "./multi-user.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "dispatch-multi-"));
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
const readRun = (identifier) => JSON.parse(readFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), "utf8"));
const writeRun = (identifier, extra = {}) => writeFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), JSON.stringify({ identifier, kind: "task", state: "running", startedAt: "2026-10-15T10:00:00.000Z", ...extra }));
const idsOf = (rows) => rows.map((r) => r.identifier).sort();
/** The detached materializer of a dry run moves it to `running`; wait for it so a later write is not raced. */
const settled = async (identifier) => {
  for (let i = 0; i < 100; i++) {
    if (readRun(identifier).state === "running") return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${identifier} never left starting`);
};

after(() => rmSync(home, { recursive: true, force: true }));

/** Runs `fn` with no other run on record (the cap is global, and the runs the other tests made would fill it), then puts them back. */
function aloneInTheState(fn) {
  const kept = readdirSync(RUNS).map((f) => [f, readFileSync(join(RUNS, f))]);
  for (const [f] of kept) rmSync(join(RUNS, f));
  try {
    fn();
  } finally {
    for (const [f, data] of kept) writeFileSync(join(RUNS, f), data);
  }
}

let a1;
let b1;
before(async () => {
  // One at a time: a reservation marks a dry run that has not yet started `stale` (a dry run never holds a slot).
  a1 = dispatch.dispatchTask({ repo: "any", task: "Alice's job", caller: alice }).identifier;
  await settled(a1);
  b1 = dispatch.dispatchTask({ repo: "any", task: "Bob's job", caller: bob }).identifier;
  await settled(b1);
});

test("a run is stamped with the person who dispatched it, and only a person on a multi-user installation", () => {
  assert.equal(readRun(a1).userId, USERS.alice.uid);
  assert.equal(readRun(b1).userId, USERS.bob.uid);
});

test("list_runs: each person sees their own runs only; the host (no caller) sees all; an administrator does not read another person's", () => {
  assert.deepEqual(idsOf(dispatch.listRuns({ caller: alice })), [a1]);
  assert.deepEqual(idsOf(dispatch.listRuns({ caller: bob })), [b1]);
  assert.deepEqual(idsOf(dispatch.listRuns({ caller: owner })), []);
  assert.deepEqual(idsOf(dispatch.listRuns()), [a1, b1].sort());
});

test("consuming list_runs by one person never touches another's notes", () => {
  const note = { id: "n1", from: "worker", text: "heads up", at: "2026-10-15T10:01:00.000Z", relayedAt: null };
  writeRun("task-note-a", { userId: USERS.alice.uid, messages: [note] });
  dispatch.listRuns({ consume: true, caller: bob });
  assert.equal(readRun("task-note-a").messages[0].relays ?? 0, 0, "Bob's list did not relay Alice's note");
  dispatch.listRuns({ consume: true, caller: alice });
  assert.equal(readRun("task-note-a").messages[0].relays, 1);
});

test("run_output: another person's run is 'no assignment recorded', exactly as one that never existed", () => {
  assert.equal(dispatch.runOutput(a1, { caller: alice }).identifier, a1);
  assert.throws(() => dispatch.runOutput(a1, { caller: bob }), { message: `no assignment recorded for ${a1}` });
  assert.throws(() => dispatch.runOutput("task-nothing", { caller: bob }), { message: "no assignment recorded for task-nothing" });
});

test("the question channel: Bob can neither answer nor read Alice's question; Alice can, and so can the head's tap", () => {
  const q = dispatch.askRun(a1, { text: "which host?", options: ["new", "old"] });
  assert.throws(() => dispatch.answerRun(a1, { answer: "old", caller: bob }), { message: `no assignment recorded for ${a1}` });
  assert.deepEqual(dispatch.answerRunFromHead(a1, { questionId: q.id, optionIndex: 0, idempotencyKey: "tap-bob-0001", caller: bob }), { ok: false, code: "not-found", reason: `no assignment recorded for ${a1}` });
  assert.equal(readRun(a1).question.answer, null, "nothing of Bob's reached the record");
  const done = dispatch.answerRunFromHead(a1, { questionId: q.id, optionIndex: 1, idempotencyKey: "tap-alice-0001", caller: alice });
  assert.equal(done.ok, true);
  assert.equal(readRun(a1).question.answer, "old");
});

test("messages: Bob cannot send to Alice's run or take what it says; Alice can", () => {
  assert.throws(() => dispatch.postToRun(a1, { text: "stop", caller: bob }), { message: `no assignment recorded for ${a1}` });
  assert.equal(readRun(a1).messages, undefined);
  const sent = dispatch.postToRun(a1, { text: "go on", caller: alice });
  assert.equal(sent.text, "go on");
  assert.deepEqual(dispatch.takeMessages(a1, { to: "worker", caller: bob }), []);
  assert.equal(dispatch.takeMessages(a1, { to: "worker", caller: alice }).length, 1);
});

test("a run's gate is read by its person only", () => {
  dispatch.attachGate(a1, { id: "gate-1", kind: "gate", question: "Ship it?", options: ["ship", "hold"] });
  assert.equal(dispatch.readRunGate(a1, { caller: alice }).id, "gate-1");
  assert.equal(dispatch.readRunGate(a1, { caller: bob }), null);
  assert.equal(dispatch.readRunGate(a1).id, "gate-1", "the host reads every run's gate");
  assert.equal(dispatch.runUserOf(a1), USERS.alice.uid);
  assert.equal(dispatch.callerOwnsRun(a1, bob), false);
  assert.equal(dispatch.callerOwnsRun(a1, alice), true);
});

test("a run recorded before the installation had users is the owner's, and nobody else's", () => {
  writeRun("task-old");
  assert.equal("userId" in readRun("task-old"), false);
  assert.ok(idsOf(dispatch.listRuns({ caller: owner })).includes("task-old"));
  assert.equal(idsOf(dispatch.listRuns({ caller: alice })).includes("task-old"), false);
  assert.equal(idsOf(dispatch.listRuns({ caller: bob })).includes("task-old"), false);
  assert.throws(() => dispatch.runOutput("task-old", { caller: bob }), { message: "no assignment recorded for task-old" });
  assert.equal(dispatch.runOutput("task-old", { caller: owner }).identifier, "task-old");
  assert.equal(dispatch.runUserOf("task-old"), null, "its pushes go to the owner");
});

test("a duplicate identifier that is someone else's live run says it is taken and nothing of where or how far", () => {
  const worktree = join(home, "wt-live");
  mkdirSync(worktree, { recursive: true });
  aloneInTheState(() => {
    writeRun("LOR-900", { kind: "issue", state: "running", dryRun: false, worktree, userId: USERS.alice.uid });
    const refusal = (who) => { try { dispatch.dispatchIssue({ identifier: "LOR-900", caller: who }); } catch (e) { return e.message; } return null; };
    assert.equal(refusal(bob), "LOR-900 already has an assignment in progress");
    assert.match(refusal(alice), /already has an assignment in progress \(state=running, worktree=/, "its own person is told what they were told before");
    assert.equal(readRun("LOR-900").userId, USERS.alice.uid, "the refusal wrote nothing");
    rmSync(join(RUNS, "lor-900.json"));
  });
});

test("a dry-run reservation of the same identifier by someone else is not blocked by a record that is not live", () => {
  // Cap stays global and the duplicate rule is unchanged: only a LIVE run holds an identifier.
  aloneInTheState(() => {
    writeRun("LOR-901", { kind: "issue", state: "done", userId: USERS.alice.uid });
    assert.equal(dispatch.dispatchIssue({ identifier: "LOR-901", caller: bob }).identifier, "LOR-901");
    assert.equal(readRun("LOR-901").userId, USERS.bob.uid);
    rmSync(join(RUNS, "lor-901.json"));
  });
});

test("a gate a worker opens for its run (worker-ask --gate) takes the run's stamp; an unstamped run's gate takes none", () => {
  const gates = join(home, "ask-gates");
  const ask = (run) => {
    try {
      execFileSync(process.execPath, [join(HERE, "worker-ask.mjs"), "--run", run, "--gate", "--options", "go,stop", "--timeout-min", "0.003", "--poll-ms", "20", "Go on?"], { env: { ...process.env, ESCALATION_GATES_DIR: gates }, stdio: "ignore" });
    } catch (e) {
      assert.equal(e.status, 3, "it timed out waiting, which is all this test needs of it");
    }
  };
  writeRun("task-ask-a", { userId: USERS.alice.uid });
  writeRun("task-ask-old");
  ask("task-ask-a");
  ask("task-ask-old");
  const made = readdirSync(gates).filter((f) => f.startsWith("gate-") && !f.endsWith(".resolved.json")).map((f) => JSON.parse(readFileSync(join(gates, f), "utf8")));
  assert.equal(made.find((g) => g.runId === "task-ask-a").userId, USERS.alice.uid);
  assert.equal("userId" in made.find((g) => g.runId === "task-ask-old"), false);
});

test("worker-ask with no --gate opens a gate when the run has no conversation to carry its question, and not when it has one (LOR-1196)", () => {
  const gates = join(home, "ask-gates-chat");
  const ask = (run) => {
    try {
      execFileSync(process.execPath, [join(HERE, "worker-ask.mjs"), "--run", run, "--timeout-min", "0.003", "--poll-ms", "20", "Which key?"], { env: { ...process.env, ESCALATION_GATES_DIR: gates }, stdio: "ignore" });
    } catch (e) {
      assert.equal(e.status, 3, "it timed out waiting, which is all this test needs of it");
    }
  };
  writeRun("task-ask-cli");
  writeRun("task-ask-chat", { conversationId: "5e8e4a39-5a3b-4a39-9d37-2f6f0f4b9a10" });
  ask("task-ask-cli");
  ask("task-ask-chat");
  const made = existsSync(gates) ? readdirSync(gates).filter((f) => f.startsWith("gate-") && !f.endsWith(".resolved.json")).map((f) => JSON.parse(readFileSync(join(gates, f), "utf8"))) : [];
  assert.deepEqual(made.map((g) => g.runId), ["task-ask-cli"]);
  assert.equal(made[0].question, "Which key?");
});

// --- the HTTP door -------------------------------------------------------------------------------------

const children = [];
async function startServer({ env }) {
  const { child, base } = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "DISPATCH_PORT", env });
  children.push(child);
  const tokenFile = join(env.ASSISTANT_CLIENTS_DIR, "homebase", "dispatch.token");
  const token = readFileSync(tokenFile, "utf8").trim();
  const rpc = async (path, method, params, { session, headers = {} } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}), ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, session: res.headers.get("mcp-session-id"), body: await res.json().catch(() => null) };
  };
  const open = async (path, headers) => (await rpc(path, "initialize", {}, { headers })).session;
  const list = async (path, headers) => (await rpc(path, "tools/list", {}, { session: await open(path, headers), headers })).body.result.tools.map((t) => t.name);
  const call = async (path, name, args, headers) => {
    const session = await open(path, headers);
    const out = await rpc(path, "tools/call", { name, arguments: args }, { session, headers });
    return out.body?.result ? { status: out.status, isError: out.body.result.isError, data: out.body.result.content[0].text } : out;
  };
  return { base, rpc, open, list, call };
}

let multi;
before(async () => {
  multi = await startServer({ env: { HOME: home, ASSISTANT_CLIENTS_DIR: join(home, "clients") } });
});
after(() => {
  for (const c of children) c.kill("SIGTERM");
});

const as = (who, aud = "dispatch") => identityHeader(who, aud);
const DISPATCH_TOOLS = ["dispatch_issue", "dispatch_repo_task", "dispatch_create_issue", "list_repos", "list_runs", "run_output", "dispatch_answer_run", "dispatch_send_to_run", "dispatch_tracker_counts"];

/**
 * The status of one POST on a connection of its own. Not `fetch`: its pool reuses the connection the 401 before it was answered on,
 * and on CI's loaded runners that reuse failed now and then with "other side closed" before any status was read (LOR-807).
 */
const statusOf = (url, headers, body) =>
  new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: "POST", headers, agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end(body);
  });

test("multi-user: a request that names nobody is a 401 on every surface, before its body is read", async () => {
  for (const path of ["/mcp", "/head", "/handoff/studio"]) {
    const status = await statusOf(`${multi.base}${path}`, { "content-type": "application/json", authorization: `Bearer ${readFileSync(join(home, "clients/homebase/dispatch.token"), "utf8").trim()}` }, "{ not json");
    assert.equal(status, 401, path);
  }
});

test("multi-user: a forged, expired, wrong-audience or unsigned identity is a 401", async () => {
  const forged = identityHeader(USERS.alice, "dispatch", { key: "z".repeat(64) });
  assert.equal((await multi.rpc("/mcp", "initialize", {}, { headers: forged })).status, 401);
  assert.equal((await multi.rpc("/mcp", "initialize", {}, { headers: as(USERS.alice, "escalation") })).status, 401, "a value signed for another service");
  assert.equal((await multi.rpc("/mcp", "initialize", {}, { headers: { "x-assistant-identity": "v1.garbage.garbage" } })).status, 401);
  assert.equal((await multi.rpc("/mcp", "initialize", {}, { headers: as(USERS.alice) })).status, 200);
});

test("multi-user: a member with no capability is a 403 at the door; the worker's own URL stays bearer-only", async () => {
  for (const path of ["/mcp", "/head"]) assert.equal((await multi.rpc(path, "initialize", {}, { headers: as(USERS.carol) })).status, 403, path);
  assert.equal((await multi.rpc("/handoff/studio", "initialize", {}, { headers: as(USERS.carol) })).status, 403);
  const worker = await multi.rpc("/worker/task-nothing", "initialize", {});
  assert.equal(worker.status, 200, "no identity is asked of a worker's URL");
});

test("multi-user: Alice's tools are listed to her, and Bob's list_runs and run_output cannot see her work", async () => {
  const names = await multi.list("/mcp", as(USERS.alice));
  for (const tool of [...DISPATCH_TOOLS, "request_handoff", "end_handoff"]) assert.ok(names.includes(tool), tool);

  const aliceRuns = JSON.parse((await multi.call("/mcp", "list_runs", {}, as(USERS.alice))).data).map((r) => r.identifier);
  assert.ok(aliceRuns.includes(a1));
  assert.equal(aliceRuns.includes(b1), false);
  const bobRuns = JSON.parse((await multi.call("/mcp", "list_runs", {}, as(USERS.bob))).data).map((r) => r.identifier);
  assert.ok(bobRuns.includes(b1));
  assert.equal(bobRuns.includes(a1), false);

  const stolen = await multi.call("/mcp", "run_output", { identifier: a1 }, as(USERS.bob));
  assert.equal(stolen.isError, true);
  assert.equal(stolen.data, `no assignment recorded for ${a1}`);
  const answer = await multi.call("/mcp", "dispatch_answer_run", { identifier: a1, answer: "yes" }, as(USERS.bob));
  assert.equal(answer.data, `no assignment recorded for ${a1}`);
  const send = await multi.call("/mcp", "dispatch_send_to_run", { identifier: a1, message: "stop" }, as(USERS.bob));
  assert.equal(send.data, `no assignment recorded for ${a1}`);
  assert.equal((await multi.call("/mcp", "run_output", { identifier: a1 }, as(USERS.alice))).isError, false);
});

test("multi-user: a person with only browser.use is listed the handoff tools alone, and a dispatch tool is a 403", async () => {
  assert.deepEqual((await multi.list("/mcp", as(USERS.dan))).sort(), ["end_handoff", "list_browser_profiles", "request_handoff"]);
  assert.deepEqual((await multi.list("/head", as(USERS.dan))).sort(), ["head_request_handoff"]);
  const session = await multi.open("/mcp", as(USERS.dan));
  const refused = await multi.rpc("/mcp", "tools/call", { name: "list_runs", arguments: {} }, { session, headers: as(USERS.dan) });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.message, "forbidden", "it does not say whether the tool exists");
  const headRefused = await multi.rpc("/head", "tools/call", { name: "head_list_runs", arguments: {} }, { session: await multi.open("/head", as(USERS.dan)), headers: as(USERS.dan) });
  assert.equal(headRefused.status, 403);
  // The other way round: Alice holds dispatch.use and sees the whole list.
  assert.ok((await multi.list("/mcp", as(USERS.alice))).includes("list_runs"));
});

test("multi-user: /head shows the person their own runs and refuses to read or answer another's", async () => {
  const q = dispatch.askRun(b1, { text: "go?", options: ["go", "stop"] });
  const headList = async (who) => JSON.parse((await multi.call("/head", "head_list_runs", {}, as(who))).data).map((r) => r.identifier);
  assert.ok((await headList(USERS.bob)).includes(b1));
  assert.equal((await headList(USERS.alice)).includes(b1), false);

  const read = await multi.call("/head", "head_run_output", { identifier: b1 }, as(USERS.alice));
  assert.equal(read.data, `no assignment recorded for ${b1}`);
  const tap = (who) => multi.call("/head", "head_answer_run", { identifier: b1, questionId: q.id, optionIndex: 0, idempotencyKey: "tap-http-0001" }, as(who));
  const refused = JSON.parse((await tap(USERS.alice)).data);
  assert.deepEqual([refused.ok, refused.code], [false, "not-found"]);
  assert.equal(readRun(b1).question.answer, null);
  assert.equal(JSON.parse((await tap(USERS.bob)).data).ok, true);
  assert.equal(readRun(b1).question.answer, "go");
});

test("multi-user: a browser profile is its owner's alone: another account, and a profile with no mount, are refused before any handoff is made", async () => {
  // `personal` is the mount `browser` (its identity), owned by Alice; `studio` is `browser-studio`, owned by Bob.
  const refusedFor = async (path, name, args, who) => { const r = await multi.call(path, name, args, as(who)); try { return JSON.parse(r.data); } catch { throw new Error(`${path} ${name} ${JSON.stringify(args)} ${who.email}: ${r.data}`); } };
  for (const path of ["/mcp", "/head"]) {
    const request = path === "/mcp" ? "request_handoff" : "head_request_handoff";
    const args = { profile: "personal", reason: "log in" };
    assert.equal((await refusedFor(path, request, args, USERS.bob)).granted, false, `${request}: Bob asked for Alice's profile`);
    assert.equal((await refusedFor(path, request, { ...args, profile: "studio" }, USERS.alice)).granted, false, `${request}: Alice asked for Bob's`);
    assert.equal((await refusedFor(path, request, { ...args, profile: "nowhere" }, USERS.alice)).granted, false, `${request}: no mount`);
  }
  const scoped = await multi.call("/handoff/personal", "request_handoff", { reason: "log in" }, as(USERS.bob));
  assert.equal(JSON.parse(scoped.data).granted, false, "a voice's own URL does not widen it");
});

test("multi-user: a machine named on the handoff surface is checked like the person it acts for, and a name that is no machine is a 400 (LOR-946)", async () => {
  const fromMachine = (who, id = "ada-laptop") => ({ ...as(who), "x-assistant-machine": id });
  const unavailable = /not available to this account/;
  const mine = JSON.parse((await multi.call("/handoff/personal", "end_handoff", {}, fromMachine(USERS.alice))).data);
  assert.equal(mine.closed, false);
  assert.doesNotMatch(mine.reason, unavailable, "the owner's own profile is let through to the handoff itself");
  const theirs = JSON.parse((await multi.call("/handoff/personal", "request_handoff", { reason: "sign in" }, fromMachine(USERS.bob))).data);
  assert.equal(theirs.granted, false);
  assert.match(theirs.reason, unavailable, "a machine of another person never reaches the profile");
  for (const id of ["Not A Machine", "../x", "x".repeat(41)]) {
    assert.equal((await multi.rpc("/handoff/personal", "initialize", {}, { headers: fromMachine(USERS.alice, id) })).status, 400, id);
  }
  assert.equal((await multi.rpc("/mcp", "initialize", {}, { headers: fromMachine(USERS.alice, "Not A Machine") })).status, 200, "only the handoff surface reads it");
});

test("multi-user: a profile Settings made is its owner's through request_handoff, as the panel lists it (LOR-749)", async () => {
  mkdirSync(join(home, ".local/state/assistant/homebase/settings"), { recursive: true });
  writeFileSync(join(home, ".local/state/assistant/homebase/settings/browser-profiles.json"), JSON.stringify({ scratch: { createdBy: USERS.alice.email, owner: USERS.alice.email } }));
  const closing = async (path, who, profile) => JSON.parse((await multi.call(path, "end_handoff", { profile }, as(who))).data);
  const unavailable = /not available to this account/;
  assert.doesNotMatch((await closing("/mcp", USERS.alice, "scratch")).reason, unavailable, "the owner's made profile is let through to the handoff itself");
  assert.match((await closing("/mcp", USERS.bob, "scratch")).reason, unavailable, "another person's is refused");
  assert.match((await closing("/mcp", USERS.alice, "studio")).reason, unavailable, "so is another person's mount");
  const asked = async (who, profile) => JSON.parse((await multi.call("/mcp", "request_handoff", { profile, reason: "log in" }, as(who))).data);
  assert.match((await asked(USERS.bob, "scratch")).reason, unavailable);
  assert.doesNotMatch((await closing("/mcp", USERS.alice, "personal")).reason, unavailable, "a mount is reached by its identity, the profile the panel calls it");
});

test("multi-user: a voice is told its own person's browser profiles and accounts, and the list follows what the browser detects (LOR-776)", async () => {
  const records = join(home, ".local/state/assistant/homebase/settings/browser-profiles.json");
  mkdirSync(join(home, ".local/state/assistant/homebase/settings"), { recursive: true });
  const signIn = (key, name, account) => ({ key, name, site: `${key}.example`, account, known: true, expiresAt: null, since: "2026-10-30T10:00:00Z" });
  const write = (personal, studio) => writeFileSync(records, JSON.stringify({ personal: { accounts: { items: personal } }, studio: { accounts: { items: studio } } }));
  const told = async (who) => (await multi.call("/mcp", "list_browser_profiles", {}, as(who))).data;

  write([signIn("google", "Google", "alice@example.com")], [signIn("github", "GitHub", "bobs-team")]);
  const alice = await told(USERS.alice);
  assert.match(alice, /personal \(browser\): .*Google \(alice@example\.com\)/);
  assert.doesNotMatch(alice, /studio|GitHub|bobs-team/, "Alice is never told a profile of Bob's");
  const bob = await told(USERS.bob);
  assert.match(bob, /studio \(browser-studio\): .*GitHub \(bobs-team\)/);
  assert.doesNotMatch(bob, /personal|Google|alice@example/, "Bob is never told a profile of Alice's");

  write([signIn("google", "Google", "alice@example.com"), signIn("linear", "Linear", "acme")], []);
  assert.match(await told(USERS.alice), /Linear \(acme\)/, "a sign-in detected since is in the next answer");
  assert.match(await told(USERS.dan), /no browser profile you can use/, "a person with a browser capability and no profile of their own is told so");
  assert.equal((await multi.rpc("/mcp", "tools/call", { name: "list_browser_profiles", arguments: {} }, { session: await multi.open("/mcp", as(USERS.carol)), headers: as(USERS.carol) })).status, 403);
});

test("multi-user: a browser mount added to the tenant file after start is accepted without a restart (LOR-776)", async () => {
  const live = await startServer({ env: { HOME: home, ASSISTANT_CLIENTS_DIR: join(home, "clients"), DISPATCH_TENANT_CACHE_MS: "0" } });
  const file = join(tenantDir, "tenant.yaml");
  const before = readFileSync(file, "utf8");
  const unavailable = /not available to this account/;
  const closing = async () => JSON.parse((await live.call("/mcp", "end_handoff", { profile: "late" }, as(USERS.alice))).data);
  try {
    assert.match((await closing()).reason, unavailable, "no mount drives it yet");
    const mount = `  - name: browser-late\n    transport:\n      kind: stdio\n      command: node\n      args: [x, --browserUrl, "http://127.0.0.1:9477"]\n    auth:\n      kind: none\n    chatMenu: false\n    timeout: 1000\n    identity: late\n    owner: ${USERS.alice.email}\n\n`;
    assert.ok(before.includes("  - name: browser-studio\n"));
    writeFileSync(file, before.replace("  - name: browser-studio\n", `${mount}  - name: browser-studio\n`));
    assert.doesNotMatch((await closing()).reason ?? "", unavailable, "a mount added after start is the owner's at once");
  } finally {
    writeFileSync(file, before);
  }
});
