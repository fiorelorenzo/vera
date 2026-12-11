import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { foldRunEvents, parseRunEvents } from "@assistant/harness/run-events.mjs";
import { askResolution, planResolution } from "../core/gate-form.mjs";
import { createGateBroker } from "./gate-broker.mjs";
import { sendControl } from "./run-control.mjs";
import { ALLOW_LABEL, DENY_LABEL, createEventWriter, runSupervisor } from "./worker-supervisor.mjs";
import { approvalOverlay } from "./approval-overlay.mjs";
import { realWorktree } from "./git-fixture.mjs";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "..", "omp-rpc", "fake-omp.fixture.mjs");

/** The stand-in omp is a process of the test, so the container it would be started in is not made (`agent-container.mjs` has its own tests). */
const standIn = (launch) => launch;

/** Runs a supervisor against the fake omp in a fresh directory; returns what a reader of the run would see. */
async function run(fake, { gateBroker, settings, observer, pollMs = 10, abortAfterMs, userId, mode, approval, control = [], cfg: more, starts } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-"));
  const eventsFile = join(dir, "events.jsonl");
  const finishFile = join(dir, "finish.txt");
  const logFile = join(dir, "agent.log");
  const cfg = {
    identifier: "task-test",
    cwd: dir,
    branch: "dispatch/task-test",
    prompt: "do the thing",
    eventsFile,
    controlFile: join(dir, "run.control.jsonl"),
    observer,
    ...(userId ? { userId } : {}),
    ...(mode ? { mode } : {}),
    mcpServers: [{ name: "assistant", url: "http://127.0.0.1:9/worker/task-test", headers: { Authorization: "Bearer t" } }],
    finish: { command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(finishFile)}, process.argv[1])`] },
    settings: { askTimeoutMinutes: 30, sessionDir: join(dir, "session"), ...settings },
    ...more,
  };
  // `approval` is a person's settings (`packages/core/approval.mjs`): the fake omp is started as the real one is, with the mode, the overlay of their commands and folders, and the guard extension,
  // and resolves a `call` step with omp's own approval.
  const overlay = join(dir, "approval.omp.yml");
  if (approval) writeFileSync(overlay, approvalOverlay({ ask: [], allow: [], restrictedFolders: [], ...approval }));
  const argv = approval ? ["--approval-mode", approval.mode, "--config", overlay, "--trusted-extension", "/stage/gate.mjs"] : [];
  if (approval) cfg.approval = { ask: [], allow: [], restrictedFolders: [], ...approval };
  const launch = { command: process.execPath, args: [FAKE, ...argv], env: { FAKE_AGENT: JSON.stringify({ logFile, ...fake }) } };
  if (abortAfterMs) setTimeout(() => process.emit("SIGTERM"), abortAfterMs);
  // What the head asks of the supervisor while the run works, left in the control file as `dispatch.mjs` does. `afterPrompt` holds a request until the fake
  // agent logged its prompt, so a request meant for a running turn is not written before the turn started on a slow runner.
  const reqIds = [];
  const prompted = () => existsSync(logFile) && /^prompt=/m.test(readFileSync(logFile, "utf8"));
  // The wait ends with the run: a fake that never logs its prompt (a failing test) must not keep the file's process alive.
  let over = false;
  const whenPrompted = (then) => {
    if (over) return;
    if (prompted()) then();
    else setTimeout(() => whenPrompted(then), 20).unref();
  };
  for (const { afterMs = 0, afterPrompt = false, command } of control) {
    const send = () => setTimeout(() => reqIds.push(sendControl(cfg.controlFile, command)), afterMs);
    if (afterPrompt) whenPrompted(send);
    else send();
  }
  let ended;
  try {
    // `starts`: the run is started by the supervisor's own `ompLaunch` and each process it would start is recorded, then replaced by the fake.
    const deps = starts ? { wrap: (l) => { starts.push(l.args); return launch; } } : { launch, wrap: standIn };
    ended = await runSupervisor(cfg, { ...deps, gateBroker, pollMs });
  } finally {
    over = true;
  }
  const events = parseRunEvents(readFileSync(eventsFile, "utf8"));
  const result = {
    dir, ended, events, folded: foldRunEvents(events), reqIds,
    types: events.map((e) => e.type),
    finishArg: existsSync(finishFile) ? readFileSync(finishFile, "utf8") : null,
    agentLog: existsSync(logFile) ? readFileSync(logFile, "utf8") : "",
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  return result;
}

/** A gate broker whose answers a test decides. */
function fakeBroker(answer) {
  const gates = new Map();
  return {
    gates,
    async create(args) {
      const gateId = `g${gates.size + 1}`;
      gates.set(gateId, { id: gateId, runId: args.runId, kind: args.kind, ...(args.form ? { form: args.form } : {}), ...("userId" in args ? { userId: args.userId } : {}), question: args.question, options: args.options, status: "pending", resolution: null });
      // `answer` is the resolution, or a function of the gate's number and what it asked (a run that is asked twice answers differently).
      const resolution = typeof answer === "function" ? answer(gates.size, args) : answer;
      if (resolution) setTimeout(() => Object.assign(gates.get(gateId), { status: "resolved", resolution }), 30);
      return { gateId, runId: args.runId };
    },
    async list({ gateId }) { return { gates: [...gates.values()].filter((g) => !gateId || g.id === gateId) }; },
    async resolve({ gateId, resolution }) { Object.assign(gates.get(gateId), { status: "resolved", resolution }); },
  };
}

test("a normal run: typed events in order, one row per tool call, report, usage, finish command", async () => {
  const r = await run({ model: "claude-opus-9", cost: 0.25, scripts: [[
    { thought: "thinking hard" },
    { msg: "I will read the file." },
    { tool: { id: "t1", name: "read", input: { path: "a.txt" }, output: "contents" } },
    { plan: [{ content: "read", status: "completed" }, { content: "fix", status: "pending" }] },
    { usage: { used: 1200, size: 100000, cost: 0.25 } },
    { msg: "All done: fixed." },
  ]] });
  try {
    assert.deepEqual(r.types.filter((t) => t !== "usage"), ["supervisor.started", "run.started", "thought", "message", "tool", "tool", "plan", "message", "run.ended"]);
    assert.deepEqual(r.events.filter((e) => e.type === "tool").map((e) => e.status), ["in_progress", "completed"]);
    assert.equal(r.folded.rows.filter((x) => x.type === "tool").length, 1, "a tool call is one row that changed");
    assert.equal(r.folded.rows.find((x) => x.type === "tool").status, "completed");
    assert.equal(r.folded.rows.find((x) => x.type === "tool").output, "contents");
    assert.deepEqual(r.events.filter((e) => e.type === "thought").map((e) => e.text), ["thinking hard"], "the agent's reasoning is part of the transcript");
    assert.deepEqual(r.events.filter((e) => e.type === "message").map((e) => [e.text, e.final]), [["I will read the file.", false], ["All done: fixed.", true]]);
    assert.deepEqual(r.events.find((e) => e.type === "run.started"), { ...r.events.find((e) => e.type === "run.started"), agent: { name: "omp", version: null }, sessionId: "sess-1", resumed: false });
    assert.equal(r.ended.ok, true);
    assert.equal(r.ended.stopReason, "end_turn");
    assert.equal(r.ended.exitCode, 0);
    assert.equal(r.ended.report, "All done: fixed.");
    assert.equal(r.ended.usage.totalTokens, 15);
    assert.equal(r.ended.usage.costUsd, 0.25);
    assert.deepEqual([r.ended.usage.inputTokens, r.ended.usage.outputTokens, r.ended.usage.cachedTokens, r.ended.usage.model], [10, 5, 0, "claude-opus-9"]);
    assert.equal(r.folded.plan.length, 2);
    assert.equal(r.finishArg, "0", "the finish command gets the exit code");
    assert.match(r.agentLog, /open_session dir=.*\/session resumed=false/, "the run is bound to its session directory");
    assert.equal(r.events.at(-1).type, "run.ended", "run.ended is always the last line");
    assert.deepEqual(r.events.map((e) => e.seq), r.events.map((_, i) => i + 1));
  } finally { r.cleanup(); }
});

test("an eval, a browser or a computer call is denied whatever the person chose, never asked, and the model is told why", async () => {
  for (const approval of [undefined, { mode: "always-ask" }, { mode: "yolo" }]) {
    const r = await run({ scripts: [[{ gate: { id: "e1", tool: "eval", input: { cells: [{ language: "py", code: "import subprocess" }] } } }, { gate: { id: "e2", tool: "computer", input: {} } }]] }, { approval });
    try {
      assert.deepEqual(r.events.filter((e) => e.type === "permission").map((e) => [e.id, e.decision, e.outcome, e.category]), [["e1", "deny", "rejected", "ungated"], ["e2", "deny", "rejected", "ungated"]]);
      assert.match(r.events.find((e) => e.type === "message").text, /^permission:deny: .*outside what the permission gate can see.*permission:deny: /);
    } finally { r.cleanup(); }
  }
});

test("omp is asked for the events the panel shows and nothing else, so what it was not asked for never reaches the log", async () => {
  const r = await run({ scripts: [[{ msg: "hi" }, { usage: { used: 1, size: 2, cost: 0.1 } }]] });
  try {
    assert.match(r.agentLog, /set_event_filter/);
    assert.ok(r.agentLog.indexOf("negotiate_protocol") < r.agentLog.indexOf("set_event_filter") && r.agentLog.indexOf("set_event_filter") < r.agentLog.indexOf("open_session") && r.agentLog.indexOf("open_session") < r.agentLog.indexOf("prompt="), "negotiate, filter, bind the session, then the brief");
  } finally { r.cleanup(); }
});

test("a turn that ends in a provider error is not ok, and says why", async () => {
  const r = await run({ status: "error", errorMessage: "overloaded_error", scripts: [[{ msg: "cut off" }]] });
  try {
    assert.equal(r.ended.ok, false);
    assert.equal(r.ended.stopReason, "error");
    assert.equal(r.ended.exitCode, 1);
    assert.equal(r.finishArg, "1");
    assert.equal(r.ended.error, "overloaded_error");
    assert.equal(r.ended.report, "cut off", "what it last said is still the report");
    assert.ok(r.types.includes("error"));
  } finally { r.cleanup(); }
});

test("calls the guards allow are answered without asking anyone and are not written down: whether omp asks the person is omp's, by their settings", async () => {
  const broker = fakeBroker("never used");
  const r = await run({ scripts: [[
    { gate: { id: "p1", tool: "bash", input: { command: "pnpm test" } } },
    { gate: { id: "p2", tool: "edit", input: { path: "src/a.mjs" } } },
    { gate: { id: "p3", tool: "read", input: { path: "src/a.mjs" } } },
    { gate: { id: "p4", tool: "bash", input: { command: "sudo systemctl restart nginx" } } },
  ]] }, { gateBroker: broker });
  try {
    assert.equal(broker.gates.size, 0);
    assert.equal(r.events.find((e) => e.type === "message").text, "permission:allowpermission:allowpermission:allowpermission:allow", "every answer reaches the agent");
    assert.deepEqual(r.events.filter((e) => e.type === "permission"), [], "the panel does not fill with every command, read and edit of a worktree");
  } finally { r.cleanup(); }
});

test("a research run answers allow or deny from its own guards and never asks the owner", async () => {
  const broker = fakeBroker(ALLOW_LABEL);
  const r = await run({ scripts: [[
    { gate: { id: "r1", tool: "web_search", input: { query: "heat pumps" } } },
    { gate: { id: "r2", tool: "bash", input: { command: "cat /etc/passwd" } } },
    { gate: { id: "r3", tool: "bash", input: { command: "git push origin main" } } },
    { gate: { id: "r4", tool: "edit", input: { path: "notes.md" } } },
  ]] }, { gateBroker: broker, mode: "research" });
  try {
    assert.equal(broker.gates.size, 0, "a research run opens no gate: nobody is watching it");
    assert.deepEqual(r.events.filter((e) => e.type === "permission").map((e) => [e.id, e.status, e.outcome, e.decision]), [["r2", "decided", "rejected", "deny"], ["r3", "decided", "rejected", "deny"]]);
    const answers = r.events.find((e) => e.type === "message").text.split("permission:").slice(1);
    assert.deepEqual([answers[0], answers[3]], ["allow", "allow"]);
    assert.match(answers[1], /^deny: /, "the model is told why");
    assert.match(answers[2], /^deny: /);
  } finally { r.cleanup(); }
});

// --- omp's own approval, answered by the person (LOR-1120) --------------------------------------------------------------

const ASKING = { mode: "always-ask" };
const ask = (id, name, input, extra = {}) => ({ call: { id, name, input, ...extra } });
const said = (r) => r.events.filter((e) => e.type === "message").map((e) => e.text).join("");
const SESSION_LABEL = "Yes, and do not ask again for this in this assignment";

test("omp's approval prompt reaches the owner through the gate broker, in the tenant's words with the command under it, and his yes goes back to omp as its own answer", async () => {
  const broker = fakeBroker(ALLOW_LABEL);
  const r = await run({ scripts: [[ask("c1", "bash", { command: "pnpm test" }, { output: "ok" })]] }, { gateBroker: broker, approval: ASKING });
  try {
    const gate = [...broker.gates.values()][0];
    assert.equal(gate.runId, "task-test", "the gate is keyed by the dispatch run");
    assert.deepEqual(gate.options, [ALLOW_LABEL, SESSION_LABEL, DENY_LABEL], "a yes for this call, a yes for the rest of the assignment where omp offers one, a no");
    assert.equal(gate.question, "A coding agent asks before it runs a command (your approval settings ask before this kind of action).\n\nCommand: pnpm test");
    assert.equal(said(r), "call:c1:ran");
    assert.match(r.folded.rows.find((x) => x.type === "tool").output, /ok$/, "the call ran");
    const perms = r.events.filter((e) => e.type === "permission");
    assert.deepEqual(perms.map((e) => [e.status, e.outcome, e.category, e.toolKind]), [["asked", undefined, "approval-mode", "execute"], ["answered", "allowed", "approval-mode", "execute"]]);
    assert.equal(r.folded.rows.filter((x) => x.type === "permission").length, 1, "one row for the question");
  } finally { r.cleanup(); }
});

test("the question is asked in the tenant's language, in plain words, with no run id and no tool name", async () => {
  const asked = {};
  for (const locale of ["it-IT", "en"]) {
    const broker = fakeBroker(DENY_LABEL);
    const r = await run({ scripts: [[ask("c1", "bash", { command: "pnpm test" })]] }, { gateBroker: broker, approval: ASKING, cfg: { locale } });
    try { asked[locale] = [...broker.gates.values()][0].question; } finally { r.cleanup(); }
  }
  assert.equal(asked["it-IT"], "Un agente di codice chiede prima di eseguire un comando (le tue impostazioni di approvazione chiedono prima di questo tipo di azione).\n\nCommand: pnpm test");
  assert.equal(asked.en, "A coding agent asks before it runs a command (your approval settings ask before this kind of action).\n\nCommand: pnpm test");
  for (const q of Object.values(asked)) assert.doesNotMatch(q, /task-test|Allow tool|bash/, "no run id and no tool");
});

test("a command the person set to always ask, and a folder, say why they are asked about", async () => {
  const broker = fakeBroker(DENY_LABEL);
  const r = await run({ scripts: [[
    ask("c1", "bash", { command: "pnpm publish --access public" }),
    ask("c2", "read", { path: "/secret/keys.txt" }),
  ]] }, { gateBroker: broker, approval: { mode: "yolo", ask: ["pnpm publish*"], restrictedFolders: ["/secret"] } });
  try {
    const [pattern, folder] = [...broker.gates.values()];
    assert.match(pattern.question, /^A coding agent asks before it runs a command \(a command that always asks: pnpm publish\*\)\./);
    assert.match(folder.question, /^A coding agent asks before it reads files \(a folder that always asks: \/secret\)\./);
    assert.match(folder.question, /read: \/secret\/keys\.txt/, "omp's prompt shows no target for a read: the one call waiting says which");
    assert.deepEqual([pattern.options, folder.options], [[ALLOW_LABEL, DENY_LABEL], [ALLOW_LABEL, DENY_LABEL]], "a rule's prompt offers a yes for this call and a no: nothing to remember");
    assert.deepEqual(r.events.filter((e) => e.type === "permission" && e.status === "answered").map((e) => [e.category, e.outcome]), [["approval-pattern", "rejected"], ["approval-restricted", "rejected"]]);
    assert.equal(said(r), "call:c1:blocked: Tool call denied by user: bashcall:c2:blocked: Tool call denied by user: read");
  } finally { r.cleanup(); }
});

test("two people with different settings see different approval behaviour on the same task", async () => {
  const task = [[
    ask("c1", "bash", { command: "pnpm test" }, { output: "ok" }),
    ask("c2", "edit", { path: "src/a.mjs" }, { output: "edited" }),
    ask("c3", "read", { path: "src/a.mjs" }, { output: "text" }),
  ]];
  const people = {
    careful: { approval: { mode: "always-ask" }, userId: "u-careful" },
    editor: { approval: { mode: "write" }, userId: "u-editor" },
    free: { approval: { mode: "yolo" }, userId: "u-free" },
    trusting: { approval: { mode: "always-ask", allow: ["pnpm test*"] }, userId: "u-trusting" },
  };
  const seen = {};
  for (const [name, who] of Object.entries(people)) {
    const broker = fakeBroker(ALLOW_LABEL);
    const r = await run({ scripts: task }, { gateBroker: broker, ...who });
    try {
      seen[name] = { asked: [...broker.gates.values()].map((g) => g.question.split("\n")[0].replace(/^A coding agent asks before it /, "").replace(/ \(.*$/, "")), stamps: [...broker.gates.values()].map((g) => g.userId), said: said(r), ran: r.events.filter((e) => e.type === "tool" && e.status === "completed").length };
    } finally { r.cleanup(); }
  }
  assert.deepEqual(seen.careful.asked, ["runs a command", "changes a file"], "always ask: the command and the write, not the read");
  assert.deepEqual(seen.editor.asked, ["runs a command"], "write: only the command asks");
  assert.deepEqual(seen.free.asked, [], "never ask: nothing asks");
  assert.deepEqual(seen.trusting.asked, ["changes a file"], "a command that never asks is not asked about, and the write still is");
  for (const [name, who] of Object.entries(people)) {
    assert.deepEqual(seen[name].stamps, seen[name].asked.map(() => who.userId), `${name}'s questions are ${name}'s`);
    assert.equal(seen[name].said, "call:c1:rancall:c2:rancall:c3:ran", `${name}: the same task ran, asked where they asked to be`);
    assert.equal(seen[name].ran, 3);
  }
});

test("under never ask nothing is asked, but a push to main is refused all the same, with no question and with the reason", async () => {
  const broker = fakeBroker(ALLOW_LABEL);
  const f = realWorktree();
  const r = await run({ scripts: [[
    ask("p1", "bash", { command: "git push origin main" }),
    ask("p2", "bash", { command: "git push origin HEAD:refs/heads/main" }),
    ask("p3", "bash", { command: "git push --force origin master" }),
    ask("p4", "bash", { command: "gh pr merge 5 --squash" }),
    ask("p5", "read", { path: "~/.ssh/id_ed25519" }),
    ask("p6", "bash", { command: "git push origin lor/lor-9" }, { output: "pushed" }),
    ask("p7", "bash", { command: "pnpm test" }, { output: "ok" }),
  ]] }, { gateBroker: broker, approval: { mode: "yolo", ask: [], allow: [] }, cfg: { cwd: f.wt, branch: "lor/lor-9" } });
  try {
    assert.equal(broker.gates.size, 0, "never ask means nothing is put to the owner");
    const outcome = (id) => new RegExp(`call:${id}:(ran|blocked: [^]*?)(?=call:|$)`).exec(said(r))[1];
    for (const id of ["p1", "p2", "p3"]) assert.match(outcome(id), /^blocked: .*not this run's branch lor\/lor-9/, id);
    assert.match(outcome("p4"), /^blocked: gh pr merge/);
    assert.match(outcome("p5"), /^blocked: .*credentials/);
    assert.equal(outcome("p6"), "ran", "the run's own branch is the one thing a push may name");
    assert.equal(outcome("p7"), "ran");
    assert.deepEqual(r.events.filter((e) => e.type === "permission").map((e) => [e.id, e.category, e.decision, e.outcome]), [
      ["p1", "push", "deny", "rejected"], ["p2", "push", "deny", "rejected"], ["p3", "push", "deny", "rejected"], ["p4", "merge", "deny", "rejected"], ["p5", "secrets", "deny", "rejected"],
    ]);
  } finally { r.cleanup(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("a push to main is refused under every mode, and before omp ever asks the owner", async () => {
  for (const mode of ["always-ask-cached", "always-ask", "write", "yolo"]) {
    const broker = fakeBroker(ALLOW_LABEL);
    const r = await run({ scripts: [[ask("p1", "bash", { command: "git push origin main" })]] }, { gateBroker: broker, approval: { mode } });
    try {
      assert.equal(broker.gates.size, 0, `${mode}: a refused call is never put to the owner`);
      assert.match(said(r), /^call:p1:blocked: .*not this run's branch/, mode);
    } finally { r.cleanup(); }
  }
});

test("a yes for the rest of the assignment is omp's own session answer: the same kind of call is not asked about again", async () => {
  const broker = fakeBroker(SESSION_LABEL);
  const r = await run({ scripts: [[ask("c1", "bash", { command: "pnpm test" }, { output: "a" }), ask("c2", "bash", { command: "pnpm lint" }, { output: "b" }), ask("c3", "edit", { path: "a.mjs" }, { output: "c" })]] }, { gateBroker: broker, approval: ASKING });
  try {
    assert.equal(broker.gates.size, 2, "the command asked once, the write (another kind) asked on its own");
    assert.equal(said(r), "call:c1:rancall:c2:rancall:c3:ran");
    assert.deepEqual(r.events.filter((e) => e.type === "permission" && e.status === "answered").map((e) => e.reason), [`allowed by the owner: ${SESSION_LABEL}`, `allowed by the owner: ${SESSION_LABEL}`]);
  } finally { r.cleanup(); }
});

test("ask and remember: a read asks, and a yes for the folder covers its files; omp's across-sessions answers are never offered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folder-"));
  const broker = fakeBroker(null);
  const create = broker.create;
  broker.create = async (args) => {
    const made = await create(args);
    setTimeout(() => Object.assign(broker.gates.get(made.gateId), { status: "resolved", resolution: args.options.find((o) => /everything in/.test(o)) }), 10);
    return made;
  };
  const r = await run({ scripts: [[ask("c1", "read", { path: `${dir}/a.txt` }, { output: "a" }), ask("c2", "read", { path: `${dir}/b.txt` }, { output: "b" })]] }, { gateBroker: broker, approval: { mode: "always-ask-cached" } });
  try {
    assert.equal(broker.gates.size, 1, "the second file is in the folder the owner said yes to");
    const gate = [...broker.gates.values()][0];
    assert.deepEqual(gate.options, [ALLOW_LABEL, `Yes, for everything in ${dir}`, "Yes, for this file", DENY_LABEL]);
    assert.equal(said(r), "call:c1:rancall:c2:ran");
  } finally { r.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test("a no, a free-text answer and an unrecognised answer all refuse the call", async () => {
  for (const answer of [DENY_LABEL, "yes but only on tuesdays", "sì", "  "]) {
    const broker = fakeBroker(answer);
    const r = await run({ scripts: [[ask("c1", "bash", { command: "pnpm test" })]] }, { gateBroker: broker, approval: ASKING });
    try {
      assert.equal(said(r), "call:c1:blocked: Tool call denied by user: bash", `answer ${JSON.stringify(answer)}`);
      assert.equal(r.events.filter((e) => e.type === "permission").at(-1).outcome, "rejected");
    } finally { r.cleanup(); }
  }
});

test("no answer in time refuses the call and closes the gate so it stops being answerable", async () => {
  const broker = fakeBroker(null);
  const r = await run({ scripts: [[ask("c1", "bash", { command: "pnpm test" })]] }, { gateBroker: broker, approval: ASKING, settings: { askTimeoutMinutes: 0.01 } });
  try {
    assert.equal(said(r), "call:c1:blocked: Tool call denied by user: bash");
    const gate = [...broker.gates.values()][0];
    assert.equal(gate.status, "resolved");
    assert.match(gate.resolution, /^expired/);
    assert.match(r.events.filter((e) => e.type === "permission").at(-1).reason, /no answer in time/);
  } finally { r.cleanup(); }
});

test("a broker that cannot be reached, or none at all, refuses the call", async () => {
  const broken = { create: async () => { throw new Error("escalation is down"); }, list: async () => ({ gates: [] }), resolve: async () => {} };
  for (const gateBroker of [broken, undefined, { create: async () => ({ enabled: false, reason: "not enabled" }) }]) {
    const r = await run({ scripts: [[ask("c1", "bash", { command: "pnpm test" })]] }, { gateBroker, approval: ASKING });
    try {
      assert.equal(said(r), "call:c1:blocked: Tool call denied by user: bash");
    } finally { r.cleanup(); }
  }
});

test("a research run opens no gate for omp's approval either: nobody is watching it", async () => {
  const broker = fakeBroker(ALLOW_LABEL);
  const r = await run({ scripts: [[ask("c1", "bash", { command: "curl https://example.com" })]] }, { gateBroker: broker, mode: "research", approval: ASKING });
  try {
    assert.equal(broker.gates.size, 0);
    assert.equal(said(r), "call:c1:blocked: Tool call denied by user: bash");
    assert.deepEqual(r.events.filter((e) => e.type === "permission").map((e) => [e.status, e.outcome]), [["decided", "rejected"]]);
  } finally { r.cleanup(); }
});

test("an agent that is not signed in ends the run with a clear message, not a hang", async () => {
  const r = await run({ authRequired: true });
  try {
    assert.equal(r.ended.stopReason, "needs-login");
    assert.equal(r.ended.ok, false);
    assert.equal(r.ended.exitCode, 3);
    assert.match(r.ended.error, /no account to spend.*Settings, Models and accounts/);
    assert.match(r.ended.error, /dispatch the run again/);
    assert.equal(r.folded.needsLogin.message, r.ended.error);
    assert.equal(r.finishArg, "3");
  } finally { r.cleanup(); }
});

test("when omp dies, a new one reopens the session and carries on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-state-"));
  const r = await run({ stateFile: join(dir, "starts"), scripts: [
    [{ msg: "step one" }, { tool: { id: "t1", input: { command: "ls" }, output: "x" } }, { die: 1 }],
    [{ msg: "finished after the restart" }],
  ] });
  try {
    assert.ok(r.types.includes("agent.exited"));
    assert.deepEqual(r.events.find((e) => e.type === "agent.resumed"), { ...r.events.find((e) => e.type === "agent.resumed"), via: "open_session", attempt: 1 });
    assert.ok(r.agentLog.includes("open_session dir=") && r.agentLog.match(/resumed=true/), "the second process reopened the session the first had opened");
    assert.equal(r.ended.ok, true);
    assert.equal(r.ended.report, "finished after the restart");
    assert.match(r.agentLog, /prompt=The process you were running in ended unexpectedly/);
    assert.equal(r.events.filter((e) => e.type === "run.started").length, 1, "one session for the whole run");
  } finally { r.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test("a tool call that was running when omp died is closed as failed, not left running for ever", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-state-"));
  const r = await run({ stateFile: join(dir, "starts"), scripts: [[{ toolStart: { id: "t9", input: { command: "sleep 30" } } }, { die: 1 }], [{ msg: "done" }]] });
  try {
    assert.deepEqual(r.events.filter((e) => e.type === "tool").map((e) => [e.id, e.status]), [["t9", "in_progress"], ["t9", "failed"]]);
    assert.equal(r.folded.rows.find((x) => x.type === "tool").status, "failed");
    assert.ok(r.types.indexOf("agent.exited") < r.events.findIndex((e) => e.status === "failed"), "closed when the process ended, before the run went on");
  } finally { r.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test("a new omp that finds no session to reopen (its container went away with it) ends the run instead of starting a blank one on the old brief", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-state-"));
  const r = await run({ stateFile: join(dir, "starts"), loseSession: true, scripts: [[{ msg: "partial" }, { die: 2 }], [{ msg: "must not run" }]] });
  try {
    assert.equal(r.ended.stopReason, "agent-exited");
    assert.equal(r.ended.ok, false);
    assert.equal(r.ended.exitCode, 1);
    assert.equal(r.ended.report, "partial");
    assert.match(r.ended.error, /session could not be reopened/);
    assert.ok(!r.agentLog.includes("must not run") && !/prompt=The process/.test(r.agentLog), "nothing was sent to the blank session");
  } finally { r.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test("an agent that keeps dying is given up on after two restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-state-"));
  const r = await run({ stateFile: join(dir, "starts"), scripts: [[{ die: 1 }]] });
  try {
    assert.equal(r.events.filter((e) => e.type === "agent.resumed").length, 2);
    assert.equal(r.ended.stopReason, "agent-exited");
  } finally { r.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test("SIGTERM cancels the turn and the run ends as cancelled", async () => {
  const r = await run({ scripts: [[{ msg: "starting" }, { waitAbort: true }]] }, { abortAfterMs: 300 });
  try {
    assert.equal(r.ended.stopReason, "cancelled");
    assert.equal(r.ended.exitCode, 130);
    assert.equal(r.ended.ok, false);
  } finally { r.cleanup(); }
});

test("an observer sees every event as it is written; one that throws does not hurt the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-obs-"));
  const seen = join(dir, "seen.txt");
  const good = join(dir, "good.mjs");
  const bad = join(dir, "bad.mjs");
  writeFileSync(good, `import { appendFileSync } from "node:fs"; export function create() { return { onEvent(e) { appendFileSync(${JSON.stringify(seen)}, e.type + "\\n"); }, async flush() { appendFileSync(${JSON.stringify(seen)}, "flushed\\n"); } }; }`);
  writeFileSync(bad, `export function create() { return { onEvent() { throw new Error("boom"); } }; }`);
  try {
    const a = await run({ scripts: [[{ msg: "one" }, { tool: { id: "t", name: "mcp__x_y", input: {} } }, { msg: "two" }]] }, { observer: good });
    const lines = readFileSync(seen, "utf8").trim().split("\n");
    assert.equal(lines[0], "supervisor.started");
    assert.equal(lines.at(-2), "run.ended");
    assert.equal(lines.at(-1), "flushed");
    a.cleanup();
    const b = await run({ scripts: [[{ msg: "one" }]] }, { observer: bad });
    assert.equal(b.ended.ok, true);
    b.cleanup();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// LOR-637: the permission question of a run is the run's person's, and only when the run has one.
test("a permission question takes the run's stamp (two people's runs raise two people's gates), and an unstamped run's carries none", async () => {
  const script = [[ask("p9", "bash", { command: "pnpm test" })]];
  const stamped = fakeBroker(ALLOW_LABEL);
  const a = await run({ scripts: script }, { gateBroker: stamped, userId: "u-alice", approval: ASKING });
  const plain = fakeBroker(ALLOW_LABEL);
  const b = await run({ scripts: script }, { gateBroker: plain, approval: ASKING });
  try {
    assert.equal([...stamped.gates.values()][0].userId, "u-alice");
    assert.equal("userId" in [...plain.gates.values()][0], false, "a one-user run asks exactly as it did");
  } finally { a.cleanup(); b.cleanup(); }
});

// LOR-710: the log of one run is bounded as a whole, and what matters at the end survives the bound.
test("past eventsMaxBytes one truncated marker is written, then only permission, usage, the final answer and the end", async () => {
  const big = { command: `echo ${"x".repeat(400)}` };
  const tools = Array.from({ length: 30 }, (_, i) => ({ tool: { id: `t${i}`, input: big, output: "ok" } }));
  const r = await run({ scripts: [[
    { msg: "starting" },
    ...tools,
    { gate: { id: "p1", tool: "bash", input: { command: "git push origin main" } } },
    { usage: { used: 500, size: 1000, cost: 0.5 } },
    { msg: "All done." },
  ]] }, { settings: { eventsMaxBytes: 4000 }, gateBroker: fakeBroker("never used") });
  try {
    const at = r.types.indexOf("truncated");
    assert.ok(at > 0, "a marker is written");
    assert.equal(r.types.filter((t) => t === "truncated").length, 1, "exactly one");
    assert.equal(r.events[at].maxBytes, 4000);
    assert.deepEqual([...new Set(r.types.slice(at + 1))].sort(), ["message", "permission", "run.ended", "usage"], "after the marker: only what survives the bound");
    assert.equal(r.types.slice(0, at).filter((t) => t === "tool").length > 0, true, "what came before is kept whole");
    assert.deepEqual(r.events.map((e) => e.seq), r.events.map((_, i) => i + 1), "dropped events take no sequence number");
    assert.equal(r.events.at(-1).type, "run.ended");
    assert.match(r.events.filter((e) => e.type === "message" && e.final).map((e) => e.text).join(""), /^permission:deny: .*All done\.$/, "the final answer is still there (the fake agent echoes the permission outcome into it)");
    assert.equal(r.folded.report, r.ended.report);
    assert.equal(r.folded.truncated.maxBytes, 4000);
    const bytes = readFileSync(join(r.dir, "events.jsonl")).length;
    assert.ok(bytes < 4000 + 4000, `the file stays near its bound (${bytes} bytes)`);
  } finally { r.cleanup(); }
});

test("the writer does not count a dropped event, and a reopened file keeps its bound", () => {
  const dir = mkdtempSync(join(tmpdir(), "writer-"));
  const file = join(dir, "e.jsonl");
  try {
    const seen = [];
    const w = createEventWriter(file, { onEvent: (e) => seen.push([e.type, e.seq]) }, { maxBytes: 600 });
    w.emit("tool", { id: "a", input: "x".repeat(300) });
    w.emit("tool", { id: "b", input: "x".repeat(300) });
    w.emit("tool", { id: "c", input: "dropped" });
    w.emit("run.ended", { ok: true });
    assert.deepEqual(parseRunEvents(readFileSync(file, "utf8")).map((e) => [e.type, e.seq]), [["tool", 1], ["truncated", 2], ["run.ended", 3]]);
    assert.deepEqual(seen.map((s) => s[0]), ["tool", "tool", "tool", "run.ended"], "the observer still sees every event");
    assert.deepEqual(seen.map((s) => s[1]), [1, null, null, 3], "a dropped event has no sequence number");
    // The crash path of the supervisor reopens the file: still bounded, still one marker.
    const again = createEventWriter(file, null, { maxBytes: 600 });
    again.emit("tool", { id: "d" });
    again.emit("run.ended", { ok: false });
    assert.deepEqual(parseRunEvents(readFileSync(file, "utf8")).map((e) => e.type), ["tool", "truncated", "run.ended", "run.ended"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// LOR-710: the usage of the run: input is what the cache did not serve, the cache is on top.
test("usage: input is what the cache did not serve, the cache is on top, the model is the agent's own", async () => {
  const r = await run({ model: "claude-opus-9", tokens: { input: 100, output: 7, total: 152, cacheRead: 40, cacheWrite: 5 }, scripts: [[{ msg: "ok" }]] });
  try {
    assert.deepEqual([r.ended.usage.inputTokens, r.ended.usage.cachedTokens, r.ended.usage.cachedWriteTokens, r.ended.usage.outputTokens, r.ended.usage.totalTokens, r.ended.usage.model], [100, 40, 5, 7, 152, "claude-opus-9"], "what omp reports is passed through");
    assert.equal(r.ended.usage.costUsd, null, "no cost reported, no cost");
  } finally { r.cleanup(); }
});

test("a dialog that is not the gate's (a form the ask tool opens, a tool's own prompt) is cancelled, so is an approval prompt that offers no way to say no, and a question that cannot be read is denied", async () => {
  const r = await run({ scripts: [[{ dialog: { method: "select", title: "Which colour?", options: ["red", "blue"] } }, { dialog: { method: "select", title: "Allow tool: bash\nCommand: ls", options: ["Approve"] } }, { dialog: { method: "input", title: "vera-permission {not json" } }]] });
  try {
    const text = r.events.find((e) => e.type === "message").text;
    assert.match(text, /dialog:\{"type":"extension_ui_response","id":"ui-1","cancelled":true\}/);
    assert.match(text, /dialog:\{"type":"extension_ui_response","id":"ui-2","cancelled":true\}/, "an approval prompt without a Deny is not one omp's wording would make: it fails closed");
    assert.match(text, /"value":"deny: the permission question could not be read"/);
  } finally { r.cleanup(); }
});

// --- reads outside the worktree, and the container ----------------------------------------------------

test("a read outside the worktree is not the guards' business (the person's folders and the container's are); a credential path is refused", async () => {
  const broker = fakeBroker("No");
  const r = await run({ scripts: [[
    { gate: { id: "o1", tool: "read", input: { path: "/srv/another-repo/other.txt" } } },
    { gate: { id: "o2", tool: "read", input: { path: "/etc/hosts" } } },
    { gate: { id: "o3", tool: "read", input: { path: "~/.ssh/config" } } },
    { gate: { id: "o4", tool: "bash", input: { command: "ls /srv/another-repo && cat ~/.config/assistant/identity/home.key" } } },
  ]] }, { gateBroker: broker });
  try {
    assert.deepEqual(r.events.filter((e) => e.type === "permission").map((e) => [e.id, e.decision, e.category, e.outcome]), [["o3", "deny", "secrets", "rejected"], ["o4", "deny", "secrets", "rejected"]]);
    assert.deepEqual(r.events.find((e) => e.type === "message").text.split("permission:").slice(1).map((a) => a.split(":")[0]), ["allow", "allow", "deny", "deny"], "the answers, in the order the agent asked");
    assert.equal(broker.gates.size, 0, "nothing was put to the owner");
  } finally { r.cleanup(); }
});

test("a research run denies a read outside its scratch directory, with no gate", async () => {
  const broker = fakeBroker(ALLOW_LABEL);
  const r = await run({ scripts: [[{ gate: { id: "r1", tool: "read", input: { path: "/srv/another-repo/other.txt" } } }]] }, { gateBroker: broker, mode: "research" });
  try {
    assert.equal(broker.gates.size, 0);
    assert.deepEqual(r.events.filter((e) => e.type === "permission").map((e) => [e.decision, e.outcome]), [["deny", "rejected"]]);
  } finally { r.cleanup(); }
});

/** A stand-in for the RPC client that records how it was started and ends the run at once. */
function recordingClient(starts) {
  return class {
    constructor(options) { starts.push(options); this.stderrTail = ""; this.exited = false; }
    on() { return this; }
    async start() { return { protocolVersion: 2 }; }
    async setEventFilter() { return {}; }
    async setSubagentSubscription() { return {}; }
    async openSession() { return { cancelled: false, resumed: false, sessionId: "s1", sessionFile: "/x" }; }
    async getState() { return { model: { id: "m" } }; }
    async getSessionStats() { return { tokens: {}, cost: 0 }; }
    async prompt() { return { status: "completed" }; }
    async abort() {}
    async close() {}
  };
}

test("a run with no worker image ends as an error without starting an agent: nothing is started outside a container", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-nocontainer-"));
  try {
    const starts = [];
    const ended = await runSupervisor({ identifier: "task-x", cwd: dir, branch: "b", prompt: "p", eventsFile: join(dir, "events.jsonl"), settings: { sessionDir: join(dir, "session"), ompGate: "/stage/gate.mjs" } }, { Client: recordingClient(starts) });
    assert.equal(ended.ok, false);
    assert.equal(ended.stopReason, "error");
    assert.match(ended.error, /container could not be made.*no worker image/);
    assert.equal(starts.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a research run in a container of its own starts: the scratch directory and its gate are its only mounts of the host besides the sockets, and a worktree run with no record of its git directory still does not (LOR-817)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-ctr-"));
  try {
    const container = { image: "assistant-worker:dev", network: "assistant-agents", tenantId: "t", sockets: "/srv/assistant/run/sockets/agents" };
    const launch = { command: "omp", args: [], env: {} };
    const base = { identifier: "RES-1", cwd: dir, branch: "b", prompt: "p", settings: { sessionDir: join(dir, "session"), ompGate: "/stage/dispatch-res-1.omp-gate.mjs" }, container, mcpServers: [{ name: "assistant", url: "http://127.0.0.1:8319/worker/x", headers: { Authorization: "Bearer run-token" } }] };
    const starts = [];
    const research = await runSupervisor({ ...base, eventsFile: join(dir, "research.jsonl"), mode: "research" }, { Client: recordingClient(starts), launch });
    assert.equal(research.ok, true, research.error);
    assert.equal(starts[0].command, "docker");
    const mounts = starts[0].args.flatMap((x, i) => (x === "-v" ? [starts[0].args[i + 1]] : []));
    assert.deepEqual(mounts, [`${dir}:${dir}`, "/stage/dispatch-res-1.omp-gate.mjs:/stage/dispatch-res-1.omp-gate.mjs:ro", "/srv/assistant/run/sockets/agents:/run/assistant/agent-sockets:ro"]);
    assert.equal(parseRunEvents(readFileSync(join(dir, "research.jsonl"), "utf8")).find((e) => e.type === "supervisor.started").sandbox, "container");
    // The run's MCP header is in the docker CLI's environment and passed to the container by name: never an argument.
    assert.equal(starts[0].env.RUN_MCP_ASSISTANT_AUTHORIZATION, "Bearer run-token");
    assert.ok(starts[0].args.includes("RUN_MCP_ASSISTANT_AUTHORIZATION"));
    assert.ok(!starts[0].args.join(" ").includes("run-token"));

    // The same directory as a worktree run is refused before an agent exists: nothing records a git directory for it.
    starts.length = 0;
    const task = await runSupervisor({ ...base, eventsFile: join(dir, "task.jsonl") }, { Client: recordingClient(starts), launch });
    assert.equal(task.ok, false);
    assert.match(task.error, /container could not be made.*has no record of its git directory/);
    assert.equal(starts.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a run with a route-out network is started behind its own egress sidecar: made before any agent, its address given to every container of the run, stopped when the run ends (LOR-1170)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-egress-"));
  try {
    const container = { image: "assistant-worker:dev", network: "assistant-agent-runs", tenantId: "t", sockets: "/srv/assistant/run/sockets/agents", egress: { network: "assistant-agents" } };
    const order = [];
    const startEgress = async (args) => {
      order.push("sidecar up");
      assert.equal(args.identifier, "RES-1");
      assert.equal(args.container.egress.network, "assistant-agents");
      return { name: "t--res-1--egress", proxy: "http://run:tok@t--res-1--egress:3128", stop: async () => order.push("sidecar stopped") };
    };
    const starts = [];
    const client = recordingClient(starts);
    const ended = await runSupervisor({ identifier: "RES-1", cwd: dir, branch: "b", prompt: "p", eventsFile: join(dir, "events.jsonl"), mode: "research", settings: { sessionDir: join(dir, "session"), ompGate: "/stage/dispatch-res-1.omp-gate.mjs" }, container }, { Client: class extends client { constructor(o) { order.push("agent starts"); super(o); } }, launch: { command: "omp", args: [], env: {} }, startEgress });
    assert.equal(ended.ok, true, ended.error);
    assert.deepEqual(order, ["sidecar up", "agent starts", "sidecar stopped"], "the way out exists before the agent does, and goes with the run");
    assert.equal(starts[0].env.ASSISTANT_EGRESS_PROXY, "http://run:tok@t--res-1--egress:3128");
    assert.equal(starts[0].args[starts[0].args.indexOf("--network") + 1], "assistant-agent-runs");
    assert.ok(!starts[0].args.join(" ").includes("tok@"), "the address, token included, is by name");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a run whose egress sidecar does not start does not start: no agent, an error that says why, and nothing left running (LOR-1170)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-egress-"));
  try {
    const container = { image: "assistant-worker:dev", network: "assistant-agent-runs", tenantId: "t", sockets: "/srv/assistant/run/sockets/agents", egress: { network: "assistant-agents" } };
    const starts = [];
    const ended = await runSupervisor({ identifier: "RES-2", cwd: dir, branch: "b", prompt: "p", eventsFile: join(dir, "events.jsonl"), mode: "research", settings: { sessionDir: join(dir, "session"), ompGate: "/stage/g.mjs" }, container }, { Client: recordingClient(starts), launch: { command: "omp", args: [], env: {} }, startEgress: async () => { throw new Error("the run's egress proxy could not be started: the sidecar ended before it listened"); } });
    assert.equal(ended.ok, false);
    assert.match(ended.error, /egress proxy could not be started/);
    assert.equal(starts.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- sub-agents (LOR-1116) ---------------------------------------------------------------------------------------------------------------------------------

/** What a run that fans out to three sub-agents does: they start, report, and end; `stop` holds the turn until the person stops one of them. */
const fanOut = (middle = [], tail = []) => [[
  { msg: "I will split this in three." },
  { tool: { id: "task-1", name: "task", input: { tasks: 3 }, output: "" } },
  { subagent: { id: "sub-a", status: "started", agent: "explore", description: "Map the routes", parent: "task-1" } },
  { subagent: { id: "sub-b", status: "started", agent: "task", description: "Rewrite the parser", parent: "task-1" } },
  { subagent: { id: "sub-c", status: "started", agent: "reviewer", description: "Review the diff", parent: "task-1" } },
  { subagent: { id: "sub-a", status: "progress", tool: "grep", toolArgs: "router", intent: "Looking for the route table", toolCount: 3, tokens: 1200, cost: 0.01, durationMs: 4000 } },
  { subagent: { id: "sub-b", status: "progress", tool: "edit", toolArgs: "parser.mjs", toolCount: 1, tokens: 800, cost: 0.02, durationMs: 4000 } },
  ...middle,
  { subagent: { id: "sub-a", status: "completed", result: "Found 12 routes." } },
  { subagent: { id: "sub-c", status: "completed", result: "No findings." } },
  ...tail,
  { msg: "All three are back." },
]];

test("a run that fans out to three sub-agents shows each one while it runs: its kind, what it is doing, its cost and, once it ended, its result", async () => {
  const r = await run({ scripts: fanOut([{ subagent: { id: "sub-b", status: "completed", result: "Parser rewritten." } }]) });
  try {
    assert.match(r.agentLog, /set_subagent_subscription/);
    assert.ok(r.agentLog.indexOf("set_subagent_subscription") < r.agentLog.indexOf("prompt="), "subscribed before the brief is sent");
    const byId = Object.fromEntries(r.folded.subagents.map((a) => [a.id, a]));
    assert.deepEqual(r.folded.subagents.map((a) => [a.id, a.agent, a.status]), [["sub-a", "explore", "completed"], ["sub-b", "task", "completed"], ["sub-c", "reviewer", "completed"]]);
    assert.equal(byId["sub-a"].description, "Map the routes");
    assert.equal(byId["sub-a"].result, "Found 12 routes.", "the result is read from the sub-agent's own transcript");
    assert.equal(byId["sub-b"].result, "Parser rewritten.");
    assert.equal(byId["sub-a"].costUsd, 0.01);
    assert.equal(byId["sub-b"].costUsd, 0.02);
    assert.equal(byId["sub-a"].toolCount, 3);
    assert.equal(byId["sub-a"].parentToolCallId, "task-1");
    const aEvents = r.events.filter((e) => e.type === "subagent" && e.id === "sub-a");
    assert.deepEqual(aEvents.map((e) => e.status), ["running", "running", "completed"]);
    assert.equal(aEvents[1].tool, "grep: router");
    assert.equal(aEvents[1].intent, "Looking for the route table", "what it is doing now, in its own words");
    assert.equal(aEvents.at(-1).result, "Found 12 routes.");
  } finally { r.cleanup(); }
});

test("a sub-agent the person stops ends aborted and the others carry on: stopping one never ends the agent's turn or another sub-agent", async () => {
  const r = await run({ scripts: fanOut([{ awaitSubagentCancel: "sub-b" }]) }, { control: [{ afterMs: 400, command: { type: "subagent.cancel", subagentId: "sub-b" } }] });
  try {
    assert.match(r.agentLog, /cancel_subagent id=sub-b running=true/);
    assert.doesNotMatch(r.agentLog, /cancel_subagent id=sub-(a|c)/, "only the one the person chose");
    assert.deepEqual(Object.fromEntries(r.folded.subagents.map((a) => [a.id, a.status])), { "sub-a": "completed", "sub-b": "aborted", "sub-c": "completed" });
    assert.equal(r.ended.ok, true, "the turn went on to its end");
    assert.equal(r.ended.report, "All three are back.");
    const answer = r.events.find((e) => e.type === "control.result");
    assert.deepEqual([answer.reqId, answer.action, answer.ok, answer.cancelled], [r.reqIds[0], "subagent.cancel", true, true]);
  } finally { r.cleanup(); }
});

test("stopping a sub-agent that already ended is not an error and changes nothing", async () => {
  const r = await run({ scripts: [[{ subagent: { id: "sub-a", status: "started" } }, { subagent: { id: "sub-a", status: "completed", result: "done" } }, { sleep: 500 }]] }, { control: [{ afterMs: 250, command: { type: "subagent.cancel", subagentId: "sub-a" } }] });
  try {
    const answer = r.events.find((e) => e.type === "control.result");
    assert.deepEqual([answer.ok, answer.cancelled], [true, false]);
    assert.equal(r.folded.subagents[0].status, "completed");
  } finally { r.cleanup(); }
});

test("a message to a sub-agent reaches it as its user, and is written down as what the person said to it", async () => {
  const r = await run({ scripts: fanOut([{ awaitSubagentSteer: "sub-b" }]) }, { control: [{ afterMs: 400, command: { type: "subagent.steer", subagentId: "sub-b", text: "Keep the old signature." } }] });
  try {
    assert.match(r.agentLog, /steer_subagent id=sub-b text=Keep the old signature\./);
    const said = r.events.find((e) => e.type === "person");
    assert.deepEqual([said.to, said.text, said.via], ["sub-b", "Keep the old signature.", "subagent"]);
    assert.deepEqual(r.folded.rows.find((x) => x.type === "person").to, "sub-b");
    assert.equal(r.events.find((e) => e.type === "control.result").ok, true);
  } finally { r.cleanup(); }
});

test("a message to a sub-agent that is not running is refused with omp's own words, and nothing is written as said", async () => {
  const r = await run({ scripts: [[{ sleep: 600 }]] }, { control: [{ afterMs: 250, command: { type: "subagent.steer", subagentId: "nobody", text: "hello" } }] });
  try {
    const answer = r.events.find((e) => e.type === "control.result");
    assert.equal(answer.ok, false);
    assert.match(answer.error, /Subagent not running: nobody/);
    assert.ok(!r.types.includes("person"));
  } finally { r.cleanup(); }
});

test("a sub-agent still running when the run ends is closed as aborted: no row stays running for ever", async () => {
  const r = await run({ scripts: [[{ subagent: { id: "sub-z", status: "started", agent: "explore" } }, { msg: "done" }]] });
  try {
    assert.equal(r.folded.subagents[0].status, "aborted");
    assert.ok(r.types.lastIndexOf("subagent") < r.types.lastIndexOf("run.ended"));
  } finally { r.cleanup(); }
});

// --- a note to the agent, at once (the owner's answer of 3 December) ---------------------------------------------------------------------------------

test("the person's note reaches the agent with a steer the moment it is written: it interrupts at the next step, and is shown as said", async () => {
  const r = await run({ scripts: [[{ msg: "working" }, { awaitSteer: true }, { msg: "carrying on" }]] }, { control: [{ afterPrompt: true, afterMs: 100, command: { type: "note", noteId: "n1", text: "Use the staging database." } }] });
  try {
    assert.match(r.agentLog, /steer text=Use the staging database\./);
    assert.doesNotMatch(r.agentLog, /follow_up/);
    const said = r.events.find((e) => e.type === "person");
    assert.deepEqual([said.id, said.to, said.text, said.via], ["n1", "agent", "Use the staging database.", "steer"]);
    const answer = r.events.find((e) => e.type === "control.result");
    assert.deepEqual([answer.ok, answer.via], [true, "steer"]);
    assert.ok(r.events.some((e) => e.type === "message" && /steer:Use the staging database\./.test(e.text)), "the agent took it");
  } finally { r.cleanup(); }
});

test("a note to an agent that is idle waits for it as a follow-up instead of interrupting it", async () => {
  const r = await run({ idle: true, scripts: [[{ awaitSteer: true }, { msg: "ok" }]] }, { control: [{ afterMs: 300, command: { type: "note", noteId: "n2", text: "Also add a test." } }] });
  try {
    assert.match(r.agentLog, /follow_up text=Also add a test\./);
    assert.equal(r.events.find((e) => e.type === "control.result").via, "follow_up");
  } finally { r.cleanup(); }
});

test("a note the agent cannot take is refused, so the head leaves it where the agent reads its notes: nothing is written as said", async () => {
  const r = await run({ refuseSteer: true, scripts: [[{ sleep: 600 }]] }, { control: [{ afterMs: 250, command: { type: "note", noteId: "n3", text: "hello" } }] });
  try {
    const answer = r.events.find((e) => e.type === "control.result");
    assert.equal(answer.ok, false);
    assert.match(answer.error, /cannot take it/);
    assert.ok(!r.types.includes("person"));
  } finally { r.cleanup(); }
});

test("a request is carried out once, in the order it was written, and an empty note or an unknown request is refused", async () => {
  const r = await run({ scripts: [[{ sleep: 700 }]] }, { control: [
    { afterMs: 250, command: { type: "note", noteId: "a", text: "   " } },
    { afterMs: 260, command: { type: "subagent.cancel", subagentId: "x" } },
  ] });
  try {
    const answers = r.events.filter((e) => e.type === "control.result");
    assert.deepEqual(answers.map((a) => [a.action, a.ok]), [["note", false], ["subagent.cancel", true]]);
    assert.deepEqual(answers.map((a) => a.reqId), r.reqIds);
  } finally { r.cleanup(); }
});

// --- a plan the person approves (LOR-1117) -----------------------------------------------------------------------------------------------------------

const proposal = (id, title = "split-the-parser") => ({ gate: { id, tool: "propose", input: { title }, plan: { title, text: "# Split the parser\n\n1. Move the tokenizer.\n2. Add tests." } } });

test("in plan mode the agent's plan waits for the person: it goes to the task panel as a plan gate, and the call is allowed only when they approve it", async () => {
  const broker = fakeBroker(planResolution({ action: "approve" }));
  const r = await run({ scripts: [[proposal("p1")]] }, { gateBroker: broker, cfg: { plan: true } });
  try {
    const [gate] = [...broker.gates.values()];
    assert.equal(gate.kind, "plan");
    assert.deepEqual(gate.form, { title: "split-the-parser", plan: "# Split the parser\n\n1. Move the tokenizer.\n2. Add tests." }, "the plan is what the person reads, whole");
    assert.match(gate.question, /A coding agent has a plan ready: split-the-parser/);
    assert.deepEqual(r.events.filter((e) => e.type === "plan.proposed").map((e) => [e.id, e.status]), [["p1", "asked"], ["p1", "approved"]]);
    assert.equal(r.events.find((e) => e.type === "plan.proposed").gateId, "g1");
    assert.equal(r.events.find((e) => e.type === "message").text, "permission:allow", "approved: the call runs and omp leaves plan mode");
    const row = r.folded.rows.find((x) => x.type === "plan-proposal");
    assert.deepEqual([row.title, row.status], ["split-the-parser", "approved"]);
  } finally { r.cleanup(); }
});

test("a plan the person wants changed blocks the call with their words, the agent revises and proposes again, and the second plan is approved", async () => {
  const answers = [planResolution({ action: "refine", feedback: "Do the tests first, and leave the lexer alone." }), planResolution({ action: "approve" })];
  const broker = fakeBroker((n) => answers[n - 1]);
  const r = await run({ scripts: [[proposal("p1"), proposal("p2")]] }, { gateBroker: broker, cfg: { plan: true } });
  try {
    assert.equal(broker.gates.size, 2);
    const said = r.events.filter((e) => e.type === "message").map((e) => e.text).join("");
    assert.match(said, /permission:deny: The person read the plan and asks for changes before approving it: Do the tests first, and leave the lexer alone\.\s+Revise the plan file, then call propose again\.permission:allow/);
    assert.deepEqual(r.events.filter((e) => e.type === "plan.proposed").map((e) => [e.id, e.status]), [["p1", "asked"], ["p1", "refine"], ["p2", "asked"], ["p2", "approved"]]);
    assert.equal(r.events.find((e) => e.status === "refine").feedback, "Do the tests first, and leave the lexer alone.");
  } finally { r.cleanup(); }
});

test("a long refinement reaches the agent whole: a permission's reason is cut short, the person's words are not", async () => {
  const feedback = `Please ${"reconsider the order of the steps and say why. ".repeat(30)}`.trim();
  const r = await run({ scripts: [[proposal("p1")]] }, { gateBroker: fakeBroker(planResolution({ action: "refine", feedback })), cfg: { plan: true } });
  try {
    assert.ok(r.events.find((e) => e.type === "message").text.includes(feedback.replace(/\s+/g, " ")));
  } finally { r.cleanup(); }
});

test("a plan nobody answers in time is not approved, and the gate is closed so the panel stops asking", async () => {
  const broker = fakeBroker(null);
  const r = await run({ scripts: [[proposal("p1")]] }, { gateBroker: broker, settings: { askTimeoutMinutes: 0.0005 }, cfg: { plan: true } });
  try {
    assert.match(r.events.find((e) => e.type === "message").text, /^permission:deny: .*not approved/);
    assert.equal(broker.gates.get("g1").status, "resolved");
    assert.match(broker.gates.get("g1").resolution, /^expired/);
    assert.equal(r.events.filter((e) => e.type === "plan.proposed").at(-1).status, "expired");
  } finally { r.cleanup(); }
});

test("with no broker to ask through, a plan is not approved: nothing is approved by silence", async () => {
  const r = await run({ scripts: [[proposal("p1")]] }, { cfg: { plan: true } });
  try {
    assert.match(r.events.find((e) => e.type === "message").text, /^permission:deny: .*could not be asked about the plan.*no gate broker/);
  } finally { r.cleanup(); }
});

test("a plan run is started on the model omp itself picks for it: asked of a first omp that is given no prompt, then the run's omp is pinned to it, for the session and for the plan's hand-off", async () => {
  const starts = [];
  const r = await run({ model: "picked-1" }, { starts, settings: { ompGate: "/stage/gate.mjs" }, cfg: { plan: true } });
  try {
    assert.equal(r.ended.stopReason, "end_turn");
    assert.equal(starts.length, 2, "one omp to ask, one to run");
    assert.ok(!starts[0].includes("--plan-yolo") && !starts[0].includes("--model"), "the first is an ordinary omp: it picks its own model");
    const flags = starts[1];
    assert.deepEqual(flags.slice(flags.indexOf("--model"), flags.indexOf("--model") + 2), ["--model", "fake/picked-1"]);
    assert.deepEqual(flags.slice(flags.indexOf("--plan-yolo"), flags.indexOf("--plan-yolo") + 3), ["--plan-yolo", "--plan-yolo-into", "fake/picked-1"]);
    assert.ok(!flags.includes("@default"), "no role the installation may not have set");
    assert.equal(r.agentLog.match(/^prompt=/gm)?.length, 1, "only the run's omp was given the brief");
  } finally { r.cleanup(); }
});

test("a plan run whose omp has no model to start on ends as needs-login, and no run's omp is started", async () => {
  const starts = [];
  const r = await run({ model: null }, { starts, settings: { ompGate: "/stage/gate.mjs" }, cfg: { plan: true } });
  try {
    assert.equal(r.ended.stopReason, "needs-login");
    assert.equal(starts.length, 1);
    assert.ok(r.types.includes("needs-login"));
  } finally { r.cleanup(); }
});

test("a run that is not in plan mode is started once, with no model named: omp picks its own", async () => {
  const starts = [];
  const r = await run({}, { starts, settings: { ompGate: "/stage/gate.mjs" } });
  try {
    assert.equal(starts.length, 1);
    assert.ok(!starts[0].includes("--model") && !starts[0].includes("--plan-yolo"));
  } finally { r.cleanup(); }
});

test("a propose call in a run that is not in plan mode is an ordinary call: no plan gate is made", async () => {
  const broker = fakeBroker(null);
  const r = await run({ scripts: [[proposal("p1")]] }, { gateBroker: broker });
  try {
    assert.equal(broker.gates.size, 0);
    assert.ok(!r.types.includes("plan.proposed"));
  } finally { r.cleanup(); }
});

// --- a question of the agent's own (LOR-1117) --------------------------------------------------------------------------------------------------------

/** What the agent was answered with: the fake writes the reply to the dialog as a message. */
const dialogReply = (r) => JSON.parse(r.events.find((e) => e.type === "message" && e.text.startsWith("dialog:")).text.slice("dialog:".length));
const FORM = '<form><p>Sessions live in memory and are lost on restart.</p><fieldset><legend>Session store</legend><label><input type="radio" name="store" value="sqlite" checked> SQLite</label><label><input type="radio" name="store" value="redis"> Redis</label></fieldset><label>Notes <input type="text" name="note"></label></form>';

test("the agent's ask form goes to the task panel as an ask gate, and the person's answers come back to it as the form's data", async () => {
  const data = { store: "redis", note: "we already run Redis" };
  const broker = fakeBroker(askResolution({ data }));
  const r = await run({ scripts: [[{ dialog: { method: "form", html: FORM } }]] }, { gateBroker: broker });
  try {
    const [gate] = [...broker.gates.values()];
    assert.equal(gate.kind, "ask");
    assert.deepEqual(gate.form, { html: FORM }, "the form travels whole: the panel draws it");
    assert.match(gate.question, /^A coding agent asks: Sessions live in memory and are lost on restart\./);
    assert.deepEqual(dialogReply(r).data, data);
    assert.deepEqual(r.events.filter((e) => e.type === "ask").map((e) => e.status), ["asked", "answered"]);
    assert.match(r.events.find((e) => e.status === "answered").answers, /store: redis\nnote: we already run Redis/);
    const row = r.folded.rows.find((x) => x.type === "ask");
    assert.deepEqual([row.status, row.gateId], ["answered", "g1"]);
  } finally { r.cleanup(); }
});

test("a form the person dismisses is a cancelled dialog: omp reads it as no answer", async () => {
  const r = await run({ scripts: [[{ dialog: { method: "form", html: FORM } }]] }, { gateBroker: fakeBroker(askResolution({ cancel: true })) });
  try {
    assert.equal(dialogReply(r).cancelled, true);
    assert.equal(r.events.filter((e) => e.type === "ask").at(-1).status, "cancelled");
  } finally { r.cleanup(); }
});

test("a form that asks for a secret is never shown: no gate is made, and the dialog is cancelled", async () => {
  const broker = fakeBroker(askResolution({ data: { token: "x" } }));
  const r = await run({ scripts: [[{ dialog: { method: "form", html: '<form><label>Your API key <input type="text" name="api_key"></label></form>' } }]] }, { gateBroker: broker });
  try {
    assert.equal(broker.gates.size, 0);
    assert.equal(dialogReply(r).cancelled, true);
    const refused = r.events.find((e) => e.type === "ask");
    assert.equal(refused.status, "refused");
    assert.match(refused.answers, /never asked in the task panel/);
  } finally { r.cleanup(); }
});

test("a form omp withdraws (its own timeout, the call aborted) closes its gate: the person is not left a question nobody waits for", async () => {
  const broker = fakeBroker(null);
  const r = await run({ scripts: [[{ dialog: { method: "form", html: FORM, cancelAfterMs: 150 } }]] }, { gateBroker: broker });
  try {
    assert.equal(broker.gates.get("g1").status, "resolved");
    assert.match(broker.gates.get("g1").resolution, /^expired: the agent stopped waiting/);
    assert.equal(dialogReply(r).cancelled, true);
  } finally { r.cleanup(); }
});

test("a question of an omp process that ended is closed when the new process takes over: the person is not asked what nobody is waiting for", async () => {
  const broker = fakeBroker(null);
  const r = await run({ stateFile: join(tmpdir(), `fake-state-${process.pid}-${Date.now()}`), scripts: [[{ dialog: { method: "form", html: FORM, dieAfterMs: 150 } }], [{ msg: "back" }]] }, { gateBroker: broker });
  try {
    assert.equal(broker.gates.get("g1").status, "resolved");
    assert.match(broker.gates.get("g1").resolution, /^expired: the agent stopped waiting/);
    assert.equal(r.ended.ok, true, "the run went on in the new process");
    assert.ok(r.types.includes("agent.resumed"));
    assert.equal(r.events.filter((e) => e.type === "ask").at(-1).status, "expired");
  } finally { r.cleanup(); }
});

test("two questions that arrive together are asked one after the other: the run's record holds one open gate at a time", async () => {
  let live = 0;
  let overlap = 0;
  const order = [];
  const broker = {
    gates: new Map(),
    async create(args) {
      const gateId = `g${this.gates.size + 1}`;
      this.gates.set(gateId, { id: gateId, kind: args.kind, status: "pending" });
      live += 1;
      overlap = Math.max(overlap, live);
      order.push(args.kind);
      setTimeout(() => { Object.assign(this.gates.get(gateId), { status: "resolved", resolution: askResolution({ data: { a: gateId } }) }); live -= 1; }, 80);
      return { gateId };
    },
    async list({ gateId }) { return { gates: [...this.gates.values()].filter((g) => g.id === gateId) }; },
    async resolve() {},
  };
  const r = await run({ scripts: [[{ together: [{ method: "form", html: FORM }, { method: "form", html: FORM.replace("Session store", "Cache") }] }]] }, { gateBroker: broker });
  try {
    assert.equal(overlap, 1, "the second is made only when the first was answered");
    assert.deepEqual(order, ["ask", "ask"]);
    assert.equal((r.events.find((e) => e.type === "message").text.match(/dialog:/g) ?? []).length, 2, "both are answered in the end");
    assert.deepEqual(r.events.filter((e) => e.type === "ask").map((e) => e.status), ["asked", "answered", "asked", "answered"]);
  } finally { r.cleanup(); }
});

// --- the gate store keeps what the person has not answered (LOR-1117) ---------------------------------------------------------------------------------

test("a plan waiting for the person is a file in the gate store: a new broker over the same directory (a restarted service) still lists it whole, and the person's answer reaches the run", async () => {
  const gatesDir = mkdtempSync(join(tmpdir(), "gates-"));
  const broker = createGateBroker({ dir: () => gatesDir });
  try {
    const pending = run({ scripts: [[proposal("p1")]] }, { gateBroker: broker, cfg: { plan: true }, pollMs: 20 });
    let gate;
    for (let i = 0; i < 100 && !gate; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      // A service that restarted holds nothing in memory: it reads the store.
      gate = (await createGateBroker({ dir: () => gatesDir }).list({ status: "pending", kind: "plan" })).gates[0];
    }
    assert.ok(gate, "the plan is in the store while the run waits");
    assert.deepEqual([gate.kind, gate.runId, gate.status], ["plan", "task-test", "pending"]);
    assert.equal(gate.form.title, "split-the-parser");
    assert.match(gate.form.plan, /Move the tokenizer/);
    await createGateBroker({ dir: () => gatesDir }).resolve({ gateId: gate.id, resolution: planResolution({ action: "approve" }) });
    const r = await pending;
    try {
      assert.equal(r.events.find((e) => e.type === "message").text, "permission:allow");
      const after = (await createGateBroker({ dir: () => gatesDir }).list({ gateId: gate.id })).gates[0];
      assert.equal(after.status, "resolved");
    } finally { r.cleanup(); }
  } finally { rmSync(gatesDir, { recursive: true, force: true }); }
});

test("an ask waiting for the person survives the same restart, with its form, and a gate with a form is refused for any other kind", async () => {
  const gatesDir = mkdtempSync(join(tmpdir(), "gates-"));
  try {
    const broker = createGateBroker({ dir: () => gatesDir });
    const { gateId } = await broker.create({ runId: "task-test", question: "A coding agent asks: which store?", kind: "ask", form: { html: FORM } });
    const listed = (await createGateBroker({ dir: () => gatesDir }).list({ runId: "task-test", status: "pending" })).gates;
    assert.deepEqual(listed.map((g) => [g.id, g.kind, g.form.html === FORM]), [[gateId, "ask", true]]);
    await assert.rejects(() => broker.create({ runId: "task-test", question: "q", options: ["a"], kind: "gate", form: { html: "x" } }), /only a plan or an ask gate carries a form/);
    await assert.rejects(() => broker.create({ runId: "task-test", question: "q", kind: "ask", form: { html: "x".repeat(90_000) } }), /form is an object of at most/);
  } finally { rmSync(gatesDir, { recursive: true, force: true }); }
});

// --- the approval prompt beside the plan and ask gates (LOR-1120, LOR-1117) -------------------------------------------------

test("a person's approval mode asks about commands only: a plan, an agent's form and a command arriving in one run each go to their own gate, and none is taken for another", async () => {
  const broker = fakeBroker((n, args) => (args.kind === "plan" ? planResolution({ action: "approve" }) : args.kind === "ask" ? askResolution({ data: { choice: "a" } }) : ALLOW_LABEL));
  const form = '<form><label>Which one?<input type="radio" name="choice" value="a"></label></form>';
  const r = await run({ scripts: [[proposal("p1"), { dialog: { method: "form", html: form } }, ask("c1", "bash", { command: "pnpm test" }, { output: "ok" })]] }, { gateBroker: broker, approval: ASKING, cfg: { plan: true } });
  try {
    assert.deepEqual([...broker.gates.values()].map((g) => g.kind), ["plan", "ask", "gate"], "one gate of each kind, none swallowed by the approval mode");
    assert.match(said(r), /permission:allow/, "the plan call was released by the plan gate alone");
    assert.match(said(r), /call:c1:ran/);
    assert.deepEqual(r.events.filter((e) => e.type === "permission").map((e) => [e.status, e.category]), [["asked", "approval-mode"], ["answered", "approval-mode"]], "only the command is an approval");
  } finally { r.cleanup(); }
});

test("a plan proposed as omp mounts it, a bash call of `propose <title>`, is held for the person like a propose tool, and any other bash call is not taken for one", async () => {
  const broker = fakeBroker(planResolution({ action: "approve" }));
  const plan = { title: "split-the-parser", text: "# Split\n\n1. Do it." };
  const r = await run({ scripts: [[{ gate: { id: "p1", tool: "bash", input: { command: "propose split-the-parser" }, plan } }]] }, { gateBroker: broker, approval: { mode: "yolo" }, cfg: { plan: true } });
  try {
    assert.deepEqual([...broker.gates.values()].map((g) => g.kind), ["plan"]);
    assert.deepEqual(r.events.filter((e) => e.type === "plan.proposed").map((e) => [e.id, e.status]), [["p1", "asked"], ["p1", "approved"]]);
  } finally { r.cleanup(); }
  const plain = await run({ scripts: [[{ gate: { id: "b1", tool: "bash", input: { command: "echo hi" } } }]] }, { gateBroker: fakeBroker(planResolution({ action: "approve" })), approval: { mode: "yolo" }, cfg: { plan: true } });
  try {
    assert.equal(plain.events.filter((e) => e.type === "plan.proposed").length, 0, "a payload with no plan is an ordinary call");
  } finally { plain.cleanup(); }
});
