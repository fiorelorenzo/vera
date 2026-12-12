import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FrameDecoder, OmpRpcClient, OmpRpcError } from "./index.mjs";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fake-omp.fixture.mjs");
const client = (fake, options = {}) => new OmpRpcClient({ command: process.execPath, args: [FAKE], env: { FAKE_AGENT: JSON.stringify(fake) }, ...options });
const FILTER = ["message_update", "tool_execution_start", "tool_execution_end"];

test("start negotiates v2, the session is bound to a directory, the turn streams and ends with prompt_result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-rpc-"));
  const logFile = join(dir, "log");
  const c = client({ logFile, scripts: [[{ msg: "hel" }, { msg: "lo" }, { tool: { id: "t1", input: { command: "ls" }, output: "a b" } }, { usage: { used: 5, size: 10, cost: 0.5 } }]] });
  const seen = [];
  c.on("event", (f) => seen.push(f.type === "message_update" ? `${f.type}:${f.assistantMessageEvent.delta}` : f.type));
  try {
    const started = await c.start();
    assert.equal(started.protocolVersion, 2);
    assert.equal(c.readyFrame.supportsBashExcludeFromContext, true);
    const filter = await c.setEventFilter(FILTER);
    assert.deepEqual(filter, { events: FILTER, messageUpdates: "delta" });
    const sessionDir = join(dir, "session");
    const opened = await c.openSession(sessionDir);
    assert.equal(opened.resumed, false);
    assert.equal(opened.sessionId, "sess-1");
    const result = await c.prompt("do it");
    assert.deepEqual(result, { status: "completed", error: null, agentInvoked: true, sessionSettled: true });
    // The turn_end the script sent is not in the filter: omp never forwards it.
    assert.deepEqual(seen, ["message_update:hel", "message_update:lo", "tool_execution_start", "tool_execution_end"]);
    const stats = await c.getSessionStats();
    assert.equal(stats.tokens.total, 15);
    assert.match(readFileSync(logFile, "utf8"), /open_session dir=.*session resumed=false/);
  } finally {
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session directory is reopened by a new process: resumed says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-rpc-"));
  try {
    const first = client({});
    await first.start();
    assert.equal((await first.openSession(dir)).resumed, false);
    await first.close();
    const second = client({});
    await second.start();
    assert.deepEqual((({ resumed, sessionId }) => ({ resumed, sessionId }))(await second.openSession(dir)), { resumed: true, sessionId: "sess-1" });
    await second.close();
    const lost = client({ loseSession: true });
    await lost.start();
    assert.equal((await lost.openSession(dir)).resumed, false, "a place that lost the session starts a fresh one");
    await lost.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a dialog is answered through the callback; without one, or when it throws, it is cancelled", async () => {
  const script = [[{ gate: { id: "p1", tool: "bash", input: { command: "rm -rf x" } } }, { dialog: { method: "select", title: "Allow tool: bash", options: ["Approve", "Deny"] } }]];
  const run = async (options) => {
    const c = client({ scripts: script }, options);
    const messages = [];
    c.on("event", (f) => { if (f.type === "message_update") messages.push(f.assistantMessageEvent.delta); });
    await c.start();
    await c.setEventFilter(FILTER);
    await c.prompt("go");
    await c.close();
    return messages;
  };
  const asked = [];
  const answered = await run({ onDialog: (req) => { asked.push(req); return req.method === "input" ? { value: "allow" } : { value: "Deny" }; } });
  assert.deepEqual(answered, ["permission:allow", 'dialog:{"type":"extension_ui_response","id":"ui-2","value":"Deny"}']);
  assert.equal(JSON.parse(asked[0].title.slice("vera-permission ".length)).input.command, "rm -rf x");
  assert.deepEqual(await run({}), ["permission:cancelled", 'dialog:{"type":"extension_ui_response","id":"ui-2","cancelled":true}'], "a client that cannot ask must not approve");
  assert.deepEqual(await run({ onDialog: () => { throw new Error("policy bug"); } }), ["permission:cancelled", 'dialog:{"type":"extension_ui_response","id":"ui-2","cancelled":true}'], "a policy that throws never reads as a yes");
});

/** The fake omp started with the flags and overlay a run gets, running `calls` as one turn; returns what the host was asked (selects) and what the agent said. */
async function approvals(argv, calls, answer, { gate = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omp-rpc-"));
  const overlay = join(dir, "overlay.yml");
  writeFileSync(overlay, argv.overlay ?? "");
  const c = new OmpRpcClient({ command: process.execPath, args: [FAKE, "--approval-mode", argv.mode, "--config", overlay, ...(gate ? ["--trusted-extension", "/gate.mjs"] : [])], env: { FAKE_AGENT: JSON.stringify({ scripts: [calls.map((call) => ({ call }))] }) }, onDialog: (req) => (req.method === "input" ? { value: "allow" } : { value: answer(req) }) });
  const selects = [];
  const said = [];
  const dialog = c.onDialog;
  c.onDialog = (req) => { if (req.method === "select") selects.push(req); return dialog(req); };
  c.on("event", (f) => { if (f.type === "message_update") said.push(f.assistantMessageEvent.delta); });
  try {
    await c.start();
    await c.setEventFilter(FILTER);
    await c.prompt("go");
    return { selects, said };
  } finally {
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the fake resolves a call's approval the way omp 19.4.1 does: by mode and tier, by bash.patterns, by restricted folders and tools.approval, worded as omp words its prompt", async () => {
  const yes = (req) => req.options[0];
  const bash = (id, command) => ({ id, name: "bash", input: { command } });
  const edit = { id: "e1", name: "edit", input: { path: "a.txt" } };
  const read = { id: "r1", name: "read", input: { path: "a.txt" } };
  // always-ask: a read goes through, a write and a command ask, with omp's own prompt and choices
  const asked = await approvals({ mode: "always-ask" }, [read, edit, bash("b1", "pnpm test")], yes);
  assert.deepEqual(asked.selects.map((r) => r.title.split("\n")[0]), ["Allow tool: edit", "Allow tool: bash"]);
  assert.deepEqual(asked.selects[1].options, ["Approve", "Approve bash for this session", "Deny"]);
  assert.equal(asked.selects[1].title, "Allow tool: bash\nCommand: pnpm test");
  assert.deepEqual(asked.said, ["call:r1:ran", "call:e1:ran", "call:b1:ran"]);
  // write: only the command asks; yolo: nothing does
  assert.equal((await approvals({ mode: "write" }, [read, edit, bash("b1", "ls")], yes)).selects.length, 1);
  assert.equal((await approvals({ mode: "yolo" }, [read, edit, bash("b1", "ls")], yes)).selects.length, 0);
  // a no, or no answer, is omp's own denial
  assert.deepEqual((await approvals({ mode: "always-ask" }, [bash("b1", "ls")], () => "Deny")).said, ["call:b1:blocked: Tool call denied by user: bash"]);
  // a session answer is remembered for that tool and tier only
  const session = await approvals({ mode: "always-ask" }, [bash("b1", "ls"), bash("b2", "pwd"), edit], (req) => req.options.find((o) => /for this session/.test(o)) ?? req.options[0]);
  assert.equal(session.selects.length, 2, "the second command is not asked about; the write is another kind");
  // bash.patterns: prompt asks even in yolo, allow skips the prompt in always-ask for a simple command only, the first matching rule wins
  const rules = 'tools:\n  approval: {"eval":"deny"}\nbash:\n  patterns: [{"match":"pnpm publish*","approval":"prompt"},{"match":"pnpm test*","approval":"allow"}]\n';
  const patterned = await approvals({ mode: "yolo", overlay: rules }, [bash("b1", "pnpm publish --access public"), bash("b2", "pnpm test")], yes);
  assert.deepEqual(patterned.selects.map((r) => [r.title.split("\n")[1], r.options]), [["Reason: Prompt required by bash pattern: pnpm publish*", ["Approve", "Deny"]]], "a rule's prompt offers no session answer");
  const allowed = await approvals({ mode: "always-ask", overlay: rules }, [bash("b1", "pnpm test"), bash("b2", "pnpm test && rm -rf x"), bash("b3", "pnpm publish")], yes);
  assert.deepEqual(allowed.selects.map((r) => r.title.split("\n").at(-1)), ["Command: pnpm test && rm -rf x", "Command: pnpm publish"], "an allow rule vouches for a whole simple command only; a prompt rule is read by segment");
  // restricted folders ask in every mode, with omp's own reason; tools.approval deny blocks in every mode
  const folder = await approvals({ mode: "yolo", overlay: 'tools:\n  restrictedFolders: ["/secret"]\n' }, [{ id: "r1", name: "read", input: { path: "/secret/k" } }, read], yes);
  assert.deepEqual(folder.selects.map((r) => r.title.split("\n")[1]), ["Reason: Restricted folder: /secret"]);
  assert.deepEqual((await approvals({ mode: "yolo", overlay: rules }, [{ id: "x1", name: "eval", input: {} }], yes)).said, ['call:x1:blocked: Tool "eval" is blocked by user policy.']);
  // the guard hook is asked first when the extension is loaded, and a refusal never reaches the approval
  const guarded = await approvals({ mode: "always-ask" }, [bash("b1", "ls")], yes, { gate: true });
  assert.equal(guarded.selects.length, 1);
});

test("abort ends a running turn with status aborted", async () => {
  const c = client({ scripts: [[{ msg: "working" }, { waitAbort: true }]] });
  await c.start();
  await c.setEventFilter(FILTER);
  await c.openSession(mkdtempSync(join(tmpdir(), "omp-rpc-")));
  const turn = c.prompt("long");
  setTimeout(() => void c.abort(), 150);
  const res = await turn;
  await c.close();
  assert.equal(res.status, "aborted");
});

test("a turn that ends in a provider error reports it; a missing login rejects prompt as authRequired", async () => {
  const failed = client({ status: "error", errorMessage: "overloaded" });
  await failed.start();
  const res = await failed.prompt("go");
  await failed.close();
  assert.deepEqual([res.status, res.error.message], ["error", "overloaded"]);

  const noLogin = client({ authRequired: true });
  await noLogin.start();
  await assert.rejects(noLogin.prompt("go"), (e) => e instanceof OmpRpcError && e.authRequired && /No model selected/.test(e.message));
  await noLogin.close();
});

test("a process that dies mid-turn ends the prompt as exited, and later requests are refused with exited", async () => {
  const c = client({ scripts: [[{ msg: "a" }, { die: 3 }]] });
  c.on("error", () => {});
  await c.start();
  const res = await c.prompt("go");
  assert.equal(res.exited, true);
  assert.equal(res.status, "error");
  await assert.rejects(c.getState(), (e) => e.exited === true);
  await c.close();
});

test("a process that never says ready is an error with a deadline, not a hung run", async () => {
  const c = client({ hang: true }, { timeouts: { ready: 200 } });
  await assert.rejects(c.start(), (e) => e instanceof OmpRpcError && e.timedOut && e.command === "ready");
  await c.close();
});

test("a frame over 1 MiB arrives as rpc_chunk frames and is rebuilt whole", async () => {
  const c = client({ bigState: true });
  await c.start();
  const state = await c.getState();
  await c.close();
  assert.equal(state.filler.length, 1_300_000);
  assert.equal(state.model.id, "fake-1");
});

test("the decoder refuses a chunk sequence that is interrupted, out of order or short", () => {
  const chunk = (index, count, data = "AAAA", byteLength = 1024 * 1024 + 100) => ({ type: "rpc_chunk", chunkId: "c", index, count, byteLength, data });
  const d = new FrameDecoder();
  assert.deepEqual(d.push({ type: "response" }), { type: "response" });
  assert.equal(d.push(chunk(0, 2)), undefined);
  assert.throws(() => d.push({ type: "notice" }), /interrupted/);
  assert.throws(() => new FrameDecoder().push(chunk(1, 2)), /index 0/);
  const e = new FrameDecoder();
  e.push(chunk(0, 2));
  assert.throws(() => e.push(chunk(0, 2)), /mismatch/);
  assert.throws(() => new FrameDecoder().push({ ...chunk(0, 2), byteLength: 10 }), /invalid rpc chunk metadata/);
  const f = new FrameDecoder();
  f.push(chunk(0, 2));
  assert.throws(() => f.push(chunk(1, 2)), /length mismatch/, "the bytes received must add up to the declared length");
});

test("a recall step asks the gate named by the hindsight block of the --config files omp was started with, as its memory backend does, with the run's token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-rpc-"));
  const asked = [];
  const gate = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      asked.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(req.headers.authorization === "Bearer run-token" ? 200 : 403).end('{"results":[]}');
    });
  });
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
  const config = join(dir, "config.yml");
  writeFileSync(config, `memory:\n  backend: hindsight\nhindsight:\n  apiUrl: http://127.0.0.1:${gate.address().port}\n  apiToken: run-token\n  bankId: bank/one\n  scoping: global\n`);
  const events = [];
  const run = async (args, script) => {
    const c = new OmpRpcClient({ command: process.execPath, args: [FAKE, ...args], env: { FAKE_AGENT: JSON.stringify({ scripts: [script] }) } });
    c.on("event", (f) => events.push(f));
    try {
      await c.start();
      await c.setEventFilter(FILTER);
      await c.openSession(join(dir, "session"));
      await c.prompt("go");
    } finally {
      await c.close();
    }
  };
  try {
    await run(["--mode", "rpc", "--config", config], [{ recall: "where is the sentinel" }]);
    assert.deepEqual(asked, [{ method: "POST", url: "/v1/default/banks/bank%2Fone/memories/recall", auth: "Bearer run-token", body: { query: "where is the sentinel", max_tokens: 500 } }]);
    const end = events.find((f) => f.type === "tool_execution_end");
    assert.equal(end.toolName, "recall");
    assert.equal(end.isError, false);
    assert.match(end.result.content[0].text, /^200 /);
    events.length = 0;
    await run(["--mode", "rpc"], [{ recall: "no memory configured" }]);
    const none = events.find((f) => f.type === "tool_execution_end");
    assert.equal(none.isError, true, "a run with no memory configured fails the call instead of passing it");
    assert.equal(asked.length, 1);
  } finally {
    gate.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sub-agents: subscribe, read the frames, steer one, stop one, read what it ended with; a message to the agent is a steer or a follow-up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-rpc-"));
  const logFile = join(dir, "log");
  const c = client({ logFile, scripts: [[
    { subagent: { id: "a", status: "started", agent: "explore", description: "map" } },
    { subagent: { id: "b", status: "started", agent: "task" } },
    { subagent: { id: "a", status: "completed", result: "twelve routes" } },
    { awaitSteer: true },
    { awaitSubagentCancel: "b" },
  ]] });
  const frames = [];
  c.on("frame", (f) => frames.push(f.type === "subagent_lifecycle" ? `${f.payload.id}:${f.payload.status}` : f.type));
  try {
    await c.start();
    await c.openSession(join(dir, "session"));
    assert.deepEqual(await c.setSubagentSubscription("progress"), { level: "progress" });
    await assert.rejects(() => c.setSubagentSubscription("everything"), /Invalid subagent subscription level/);
    const turn = c.prompt("go");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(frames, ["a:started", "b:started", "a:completed"], "sub-agent frames reach `frame`, not `event`");
    assert.deepEqual((await c.getSubagents()).subagents.map((s) => s.id), ["b"], "only the one still running is listed");
    assert.equal((await c.getSubagentMessages("a")).messages.at(-1).content[0].text, "twelve routes", "what an ended sub-agent said is still readable");
    await c.steerSubagent("b", "keep it small");
    await assert.rejects(() => c.steerSubagent("a", "too late"), /Subagent not running: a/);
    assert.deepEqual(await c.cancelSubagent("zzz"), { cancelled: false }, "an unknown one is not an error");
    assert.equal((await c.getState()).isStreaming, true);
    await c.steer("use staging");
    assert.deepEqual(await c.cancelSubagent("b"), { cancelled: true });
    assert.equal((await turn).status, "completed", "stopping one sub-agent leaves the turn going");
    await c.followUp("and add a test");
    const log = readFileSync(logFile, "utf8");
    assert.match(log, /steer_subagent id=b text=keep it small/);
    assert.match(log, /steer text=use staging/);
    assert.match(log, /follow_up text=and add a test/);
  } finally {
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
