// LOR-719: `dispatch_research`, the third way to start an agent. A fresh $HOME and the multi-user fixture tenant; the reservation
// is a dry run where a worker would start (`DISPATCH_DRY_RUN=1`), and the cap is proved against records, so no agent is ever
// launched here (the whole run, against a fake agent, is `research-run.test.mjs`).
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, USERS, writeTenant, identityHeader } from "./multi-user.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "dispatch-research-"));
const STATE = join(home, ".local/state/agent-pickup");
const RUNS = join(STATE, "runs");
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
// What these tests prove is the cap, not the machine: omp counts as ready (the readiness check has its own tests, `pool-reservation.test.mjs`).
dispatch.useAgentProbe(() => ({ installed: true, signedIn: true, state: "ready", detail: "", via: null }));

const caller = (who, isOwner = false) => ({ userId: who.uid, email: who.email, isOwner, via: "identity" });
const alice = caller(USERS.alice);
const bob = caller(USERS.bob);
const readRun = (identifier) => JSON.parse(readFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), "utf8"));
const writeRun = (identifier, extra = {}) => writeFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), JSON.stringify({ identifier, state: "running", startedAt: "2026-10-23T10:00:00.000Z", ...extra }));
const idsOf = (rows) => rows.map((r) => r.identifier).sort();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Whether the detached `--internal-materialize` process of a dry run is still there (it is a child of this process: `spawn` returns once it has exec'd, so it is visible from then on). */
const materializing = (identifier) => readdirSync("/proc").some((pid) => {
  if (!/^\d+$/.test(pid)) return false;
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").includes(`--internal-materialize ${identifier}`); } catch { return false; }
});
/** Waits, bounded, for the dry run's materializer to be done with the run's record: how long a fresh node process takes to start is up to the box, not the test (LOR-908). */
const materialized = async (identifier) => {
  for (const until = Date.now() + 20_000; materializing(identifier); await wait(25)) {
    if (Date.now() > until) throw new Error(`${identifier}: the materializer did not end`);
  }
};
const C1 = "11111111-1111-4111-8111-111111111111";

after(() => rmSync(home, { recursive: true, force: true }));

test("a research reservation has a question, a scratch directory under the state directory, no repo and no branch", async () => {
  const a = dispatch.dispatchResearch({ question: "How do heat pumps age in a damp climate?\nCompare three sources.", context: "Only sources from the last five years.", reason: "the owner is deciding this week", caller: alice, conversationId: C1 });
  assert.match(a.identifier, /^research-[0-9a-f]{8}$/);
  assert.equal(a.scratch, join(STATE, "research", a.identifier), "its scratch directory is under the research root");
  assert.equal(dispatch.researchScratchRoot(), join(STATE, "research"));
  const record = readRun(a.identifier);
  assert.equal(record.kind, "research");
  assert.equal(record.researchQuestion, "How do heat pumps age in a damp climate?\nCompare three sources.");
  assert.equal(record.context, "Only sources from the last five years.");
  assert.equal(record.reason, "the owner is deciding this week");
  assert.equal(record.worktree, a.scratch);
  assert.equal(record.branch, null);
  assert.equal(record.repoName, null);
  assert.equal(record.conversationId, C1);
  assert.equal(record.userId, USERS.alice.uid, "stamped with the person who asked");
  const card = dispatch.startCard(a.identifier);
  assert.deepEqual(Object.keys(card).sort(), ["branch", "conversationId", "identifier", "kind", "repo", "runId", "state", "title"]);
  assert.deepEqual([card.kind, card.title, card.repo, card.branch, card.conversationId], ["research", "How do heat pumps age in a damp climate?", null, null, C1]);
  const row = dispatch.listRuns({ caller: alice }).find((r) => r.identifier === a.identifier);
  assert.deepEqual([row.kind, row.subject, row.repo, row.branch], ["research", "How do heat pumps age in a damp climate?\nCompare three sources.", null, null]);
  // The research question is not a question the run asks the person: a running research run waits on nothing (it once sat in the
  // record's `question`, which is where a worker's own question lives, and every running research card said it was waiting).
  writeFileSync(join(RUNS, `${a.identifier.toLowerCase()}.json`), JSON.stringify({ ...readRun(a.identifier), state: "running" }));
  assert.equal(dispatch.listRuns({ caller: alice }).find((r) => r.identifier === a.identifier).waitingOn, null);
  await materialized(a.identifier); // the dry run's materializer, so a later test finds the state directory quiet
});

test("a research assignment needs a question", () => {
  assert.throws(() => dispatch.dispatchResearch({ question: "   ", caller: alice }), /question is required/);
  assert.throws(() => dispatch.dispatchResearch({ caller: alice }), /question is required/);
});

test("scoping: a research run is its person's alone, in the list, the counts, the transcript and the output", async () => {
  const mine = dispatch.dispatchResearch({ question: "Alice's question", caller: alice, conversationId: C1 }).identifier;
  await materialized(mine);
  const bobs = dispatch.dispatchResearch({ question: "Bob's question", caller: bob }).identifier;
  await materialized(bobs);
  assert.ok(idsOf(dispatch.listRuns({ caller: alice })).includes(mine));
  assert.ok(!idsOf(dispatch.listRuns({ caller: alice })).includes(bobs));
  assert.ok(!idsOf(dispatch.listRuns({ caller: bob })).includes(mine));
  assert.deepEqual(idsOf(dispatch.listRuns({ caller: caller(USERS.owner, true) }).filter((r) => r.kind === "research")), [], "an administrator does not read another person's");
  assert.deepEqual(dispatch.runEvents(mine, { caller: bob }), { ok: false, code: "not-found", reason: `no assignment recorded for ${mine}` });
  assert.throws(() => dispatch.runOutput(mine, { caller: bob }), { message: `no assignment recorded for ${mine}` });
  assert.equal(dispatch.runCounts({ caller: alice }).find((c) => c.conversationId === C1)?.live ?? 0, 0, "a dry run never holds a slot, so it is no live agent");
});

test("the cap is the one cap: live research runs fill it for the other entrances, and live tasks and issues fill it for research", () => {
  // `isLive` wants a state that is live and a worktree that exists; a dry-run record never counts.
  const live = (identifier, kind, extra = {}) => {
    const dir = join(home, "live", identifier);
    mkdirSync(dir, { recursive: true });
    writeRun(identifier, { kind, worktree: dir, ...extra });
  };
  const alone = () => { for (const f of readdirSync(RUNS)) rmSync(join(RUNS, f)); };
  const noDryRun = (fn) => { delete process.env.DISPATCH_DRY_RUN; try { return fn(); } finally { process.env.DISPATCH_DRY_RUN = "1"; } };

  alone();
  live("task-a", "task");
  live("LOR-1", "issue");
  assert.throws(() => noDryRun(() => dispatch.dispatchResearch({ question: "one too many", caller: alice })), /agent limit reached: 2\/2 assignment\(s\) in progress/);

  alone();
  live("research-a", "research", { researchQuestion: "q" });
  live("research-b", "research", { researchQuestion: "q" });
  assert.throws(() => noDryRun(() => dispatch.dispatchTask({ repo: "any", task: "one too many", caller: alice })), /agent limit reached: 2\/2/);
  assert.throws(() => noDryRun(() => dispatch.dispatchResearch({ question: "one too many", caller: alice })), /agent limit reached: 2\/2/);
  assert.equal(readdirSync(RUNS).length, 2, "a refused research run left no record behind");

  // A finished research run frees its slot at once. The reservation alone is run (the spawn of a materializer is not wanted here).
  writeRun("research-b", { kind: "research", state: "finished", worktree: join(home, "live", "research-b") });
  const reserved = JSON.parse(execFileSync(process.execPath, [join(HERE, "dispatch.mjs"), "--internal-reserve", JSON.stringify({ identifier: "research-fits", kind: "research", question: "fits now", max: 2 })], { encoding: "utf8", env: { ...process.env, DISPATCH_DRY_RUN: "" } }).trim());
  assert.equal(reserved.identifier, "research-fits");
  assert.equal(readRun("research-fits").kind, "research");
  assert.equal(readRun("research-fits").state, "starting");
  alone();
});

// --- over HTTP ------------------------------------------------------------------------------------

let child;
let serverOutput = () => "";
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
const call = async (name, args, who, meta) => {
  const session = (await rpc("/mcp", "initialize", {}, { who })).session;
  const out = await rpc("/mcp", "tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, { session, who });
  return out.body?.result ? { status: 200, isError: out.body.result.isError, data: out.body.result.content[0].text, structured: out.body.result.structuredContent } : out;
};
const listTools = async (who) => {
  const session = (await rpc("/mcp", "initialize", {}, { who })).session;
  return (await rpc("/mcp", "tools/list", {}, { session, who })).body.result.tools;
};

before(async () => {
  const started = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "DISPATCH_PORT", env: { HOME: home, ASSISTANT_CLIENTS_DIR: join(home, "clients") } });
  child = started.child;
  serverOutput = started.output;
  base = started.base;
  token = readFileSync(join(home, "clients", "homebase", "dispatch.token"), "utf8").trim();
});
after(() => child?.kill("SIGTERM"));
// A failing test shows what its own server said (LOR-807), so a crash or a refusal reads as that, not as a closed socket.
afterEach((t) => {
  if (!t.passed) console.error(`dispatch server output:\n${serverOutput()}`);
});

test("(the earlier tests' records are gone)", () => {
  for (const f of readdirSync(RUNS)) rmSync(join(RUNS, f));
});

test("dispatch_research returns its text and a structured card of kind research, in the conversation it was asked in", async () => {
  const out = await call("dispatch_research", { question: "Which heat pump brands have the lowest failure rates?", context: "Europe only." }, USERS.alice, { "librechat/conversationId": C1 });
  assert.equal(out.isError, false, out.data);
  const text = JSON.parse(out.data);
  assert.equal(text.identifier, out.structured.identifier);
  assert.equal(out.structured.kind, "research");
  assert.deepEqual([out.structured.title, out.structured.repo, out.structured.branch, out.structured.conversationId, out.structured.state], ["Which heat pump brands have the lowest failure rates?", null, null, C1, "starting"]);
  const mine = JSON.parse((await rpcHead("head_list_runs", { conversationId: C1 }, USERS.alice)).data);
  assert.ok(mine.some((r) => r.identifier === text.identifier && r.kind === "research"), "it is in the conversation's list at once");
  assert.deepEqual(JSON.parse((await rpcHead("head_list_runs", { conversationId: C1 }, USERS.bob)).data), []);
});

/** A tools/call on the head's own surface (`/head`). */
async function rpcHead(name, args, who) {
  const session = (await rpc("/head", "initialize", {}, { who })).session;
  const out = await rpc("/head", "tools/call", { name, arguments: args }, { session, who });
  return { data: out.body.result.content[0].text };
}

test("dispatch_research needs a question, and needs dispatch.use", async () => {
  const empty = await call("dispatch_research", { question: " " }, USERS.alice);
  assert.equal(empty.isError, true);
  assert.match(empty.data, /question is required/);
  // Dan holds `browser.use` alone and Carol nothing: both are turned away at the door, as for every dispatch tool.
  assert.equal((await call("dispatch_research", { question: "A question" }, USERS.dan)).status, 403);
  assert.equal((await rpc("/mcp", "initialize", {}, { who: USERS.carol })).status, 403);
  assert.ok((await listTools(USERS.alice)).some((t) => t.name === "dispatch_research"));
  assert.ok(!(await listTools(USERS.dan)).some((t) => t.name === "dispatch_research"), "it is not even listed for them");
});

test("the tool says what it is for: a broad question goes here, a quick lookup does not, and the report is the final message", async () => {
  const tool = (await listTools(USERS.alice)).find((t) => t.name === "dispatch_research");
  assert.match(tool.description, /broad or multi-source question/);
  assert.match(tool.description, /`web_search` is only for a quick lookup/);
  assert.match(tool.description, /never answer a broad question by searching inline/);
  assert.match(tool.description, /final message is a written report with the sources/);
  assert.deepEqual(tool.inputSchema.required, ["question"]);
});

test("a worker never sees dispatch_research on its own surface", async () => {
  const session = (await (await fetch(`${base}/worker/task-x`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) })).headers.get("mcp-session-id"));
  const res = await fetch(`${base}/worker/task-x`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "mcp-session-id": session }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) });
  const names = (await res.json()).result.tools.map((t) => t.name);
  assert.ok(names.includes("tell_owner"));
  assert.ok(!names.includes("dispatch_research") && !names.includes("dispatch_repo_task") && !names.includes("dispatch_issue"));
});
