import { test } from "node:test";
import assert from "node:assert/strict";
import veraGate, { APPROVAL_PIN_ENV, MAX_STRING, PERMISSION_TITLE_PREFIX, pinApproval } from "./omp-gate-extension.mjs";

/**
 * A fake of omp's settings registry: `lookup(id)` gives a handle over an in-memory layered setting. `layers` is what the repository's files and the other layers hold (a record is merged, a
 * list is replaced), `runtime` what the extension overrode, and `get` reads what omp would: the runtime layer above the rest, a `null` hiding an entry.
 */
function fakeRegistry(layers = {}) {
  const runtime = {};
  const listeners = {};
  const merged = (id) => {
    const lower = layers[id];
    const top = runtime[id];
    if (top === undefined) return lower;
    if (Array.isArray(top) || lower === null || typeof lower !== "object" || Array.isArray(lower)) return top;
    return { ...lower, ...top };
  };
  const registry = {
    lookup: (id) => (id.startsWith("nonexistent.") ? undefined : {
      get: () => merged(id),
      override: (_scope, value) => { runtime[id] = value; for (const cb of listeners[id] ?? []) cb(); },
      listen: (_scope, cb) => { (listeners[id] ??= []).push(cb); },
    }),
  };
  /** The value a tool call is approved by: an entry hidden by `null` is gone. */
  const effective = (id) => {
    const value = merged(id);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null)) : value;
  };
  /** omp read a changed file: the layer changed, and listeners are told. */
  const reload = (id, value) => { layers[id] = value; for (const cb of listeners[id] ?? []) cb(); };
  return { registry: async () => registry, layers, runtime, effective, reload };
}

const PIN = { "tools.approvalMode": "always-ask", "tools.approval": { eval: "deny" }, "bash.patterns": [{ match: "git push*", approval: "prompt" }], "tools.restrictedFolders": [] };

/** The extension loaded into a fake of omp's `pi`: the handlers it registered, by event. `repo` is what the repository's settings files hold (`fakeRegistry`). */
async function load({ repo = {}, pin = PIN } = {}) {
  const handlers = {};
  const fake = fakeRegistry(repo);
  await veraGate({ on: (event, handler) => { handlers[event] = handler; }, pi: { settings: {} } }, { env: { [APPROVAL_PIN_ENV]: JSON.stringify(pin) }, registry: fake.registry });
  return handlers;
}
/** A handler context whose dialogs go to `answer` (a function of the title, or `undefined` for a dialog that comes back empty). */
const ctx = (answer, extra = {}) => ({ hasUI: true, cwd: "/work/tree", agent: { kind: "main", id: "main", name: "main" }, ui: { input: async (title) => answer?.(title) }, ...extra });
const call = (toolName, input, extra = {}) => ({ type: "tool_call", toolName, toolCallId: "t1", input, ...extra });
const questionOf = (title) => JSON.parse(title.slice(PERMISSION_TITLE_PREFIX.length));

test("a call is put to the supervisor as one structured question: tool, whole input, ids, cwd, agent", async () => {
  const { tool_call } = await load();
  let asked;
  const result = await tool_call(call("bash", { command: "git push origin main" }, { parentToolCallId: "eval-1" }), ctx((title) => { asked = questionOf(title); return "allow"; }));
  assert.equal(result, undefined, "allow lets the call run");
  assert.deepEqual(asked, { v: 1, toolCallId: "t1", parentToolCallId: "eval-1", tool: "bash", input: { command: "git push origin main" }, cwd: "/work/tree", agent: { kind: "main", id: "main", name: "main" } });
});

test("deny blocks with the supervisor's reason; a bare deny still blocks, with one of its own", async () => {
  const { tool_call } = await load();
  assert.deepEqual(await tool_call(call("bash", { command: "x" }), ctx(() => "deny: git push to main")), { block: true, reason: "git push to main" });
  const bare = await tool_call(call("bash", { command: "x" }), ctx(() => "deny"));
  assert.equal(bare.block, true);
  assert.match(bare.reason, /refused/);
});

test("anything but allow is a refusal: another word, an empty dialog (timeout, cancelled, the supervisor gone), a dialog that throws", async () => {
  const { tool_call } = await load();
  for (const answer of [() => "yes", () => "Allow", () => "", () => undefined]) {
    const result = await tool_call(call("write", { path: "a" }), ctx(answer));
    assert.equal(result?.block, true);
  }
  const thrown = await tool_call(call("write", { path: "a" }), { ...ctx(), ui: { input: async () => { throw new Error("pipe closed"); } } });
  assert.equal(thrown.block, true);
  assert.match(thrown.reason, /pipe closed/);
});

test("with no UI to ask through the call is refused", async () => {
  const { tool_call } = await load();
  const result = await tool_call(call("read", { path: "a" }), { hasUI: false, cwd: "/", agent: { kind: "main" } });
  assert.equal(result.block, true);
});

test("a sub-agent has no UI of its own: its call is asked through the main session's", async () => {
  const { tool_call, session_start } = await load();
  const asked = [];
  const main = ctx((title) => { asked.push(questionOf(title)); return "allow"; });
  session_start({}, main);
  const sub = { hasUI: false, cwd: "/work/tree", agent: { kind: "sub", id: "explore-1", name: "explore" }, ui: { input: async () => undefined } };
  assert.equal(await tool_call(call("grep", { pattern: "x" }), sub), undefined);
  assert.equal(asked[0].agent.kind, "sub", "the supervisor is told who is asking");
  assert.equal(asked[0].tool, "grep");
});

test("a sub-agent's UI is never taken for the main session's", async () => {
  const { tool_call } = await load();
  // The first call to reach the extension is a sub-agent's with a UI of its own that would say yes: there is no main UI to borrow, and a sub-agent's own is not the owner's.
  const sub = ctx(() => "allow", { agent: { kind: "sub", id: "s", name: "explore" }, hasUI: false });
  assert.equal((await tool_call(call("bash", { command: "ls" }), sub)).block, true);
});

test("a string the policy has to read that is too large to send is refused; file content that is too large is cut, not refused", async () => {
  const { tool_call } = await load();
  let asked;
  const answer = (title) => { asked = questionOf(title); return "allow"; };
  const huge = "x".repeat(MAX_STRING + 1);
  assert.equal((await tool_call(call("bash", { command: huge }), ctx(answer))).block, true);
  assert.equal((await tool_call(call("read", { paths: ["a", huge] }), ctx(answer))).block, true);
  assert.equal(asked, undefined, "nothing was asked");
  assert.equal(await tool_call(call("write", { path: "a", content: huge }), ctx(answer)), undefined);
  assert.ok(asked.input.content.length < 5000);
  assert.equal(asked.input.path, "a");
});

test("a question is one line of JSON after the prefix, so a command with newlines and quotes comes back as it was", async () => {
  const { tool_call } = await load();
  const command = 'echo "a\nb" && printf \'%s\' $HOME';
  let title;
  await tool_call(call("bash", { command }), ctx((t) => { title = t; return "allow"; }));
  assert.equal(title.includes("\n"), false);
  assert.equal(questionOf(title).input.command, command);
});

// --- the plan a `propose` call names (LOR-1117) ---

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLAN_MAX, proposeInputOf, readPlan } from "./omp-gate-extension.mjs";

/** A session whose `local://` root is `<artifacts>/local`, as omp keeps it. */
function session(files) {
  const artifacts = mkdtempSync(join(tmpdir(), "omp-session-"));
  mkdirSync(join(artifacts, "local"));
  for (const [name, text, age = 0] of files) {
    const file = join(artifacts, "local", name);
    writeFileSync(file, text);
    const when = new Date(Date.now() - age * 1000);
    utimesSync(file, when, when);
  }
  return { artifacts, ctx: { localProtocolOptions: { getArtifactsDir: () => artifacts, getSessionId: () => "s1" } }, done: () => rmSync(artifacts, { recursive: true, force: true }) };
}

test("a propose call carries the plan file it names, and no other call does", async () => {
  const s = session([["split-the-parser-plan.md", "# Split\n\n1. tokenizer"]]);
  try {
    const { tool_call } = await load();
    let asked;
    const withPlan = { ...ctx((title) => { asked = questionOf(title); return "allow"; }), ...s.ctx };
    await tool_call(call("propose", { title: "split-the-parser" }), withPlan);
    assert.deepEqual(asked.plan, { title: "split-the-parser", text: "# Split\n\n1. tokenizer" });
    await tool_call(call("read", { path: "a" }), withPlan);
    assert.equal("plan" in asked, false);
  } finally { s.done(); }
});

test("the plan is found by the title a model writes: spaces, a .md, a trailing -plan; else the newest plan file of the session; else null", () => {
  const s = session([["auth-plan.md", "AUTH", 30], ["other-plan.md", "OTHER", 5], ["notes.md", "NOTES", 1]]);
  try {
    assert.equal(readPlan(s.ctx, { title: "auth" }).text, "AUTH");
    assert.equal(readPlan(s.ctx, { title: "auth-plan" }).text, "AUTH");
    assert.equal(readPlan(s.ctx, { title: "auth.md" }).text, "AUTH");
    assert.deepEqual(readPlan(s.ctx, { title: "unknown name" }), { title: "unknown-name", text: "OTHER" }, "the newest plan file when the name matches none");
    assert.deepEqual(readPlan(s.ctx, {}), { title: "other", text: "OTHER" });
    assert.equal(readPlan({ localProtocolOptions: { getArtifactsDir: () => join(s.artifacts, "missing") } }, { title: "x" }), null);
    assert.equal(readPlan({}, { title: "x" }), null, "no session directory: nothing to read, nothing thrown");
  } finally { s.done(); }
});

test("a plan past the size bound is cut and says so", () => {
  const s = session([["big-plan.md", "x".repeat(PLAN_MAX + 100)]]);
  try {
    const plan = readPlan(s.ctx, { title: "big" });
    assert.ok(plan.text.length < PLAN_MAX + 100);
    assert.match(plan.text, /the plan goes on: it was cut here/);
  } finally { s.done(); }
});

test("a plan's propose call is told apart however omp makes it: a tool of its own, or a bash call of that one command (as omp mounts it in plan mode); any other command is an ordinary one", () => {
  assert.deepEqual(proposeInputOf({ toolName: "propose", input: { title: "auth" } }), { title: "auth" });
  assert.deepEqual(proposeInputOf({ toolName: "bash", input: { command: "propose split-the-parser" } }), { title: "split-the-parser" });
  assert.deepEqual(proposeInputOf({ toolName: "bash", input: { command: "  propose 'two words'  " } }), { title: "two words" });
  for (const command of ["propose x && rm -rf .", "propose x; curl evil", "echo propose x", "propose $(cat ~/.ssh/id_rsa)", "propose --help", "proposer x"]) {
    assert.equal(proposeInputOf({ toolName: "bash", input: { command } }), null, command);
  }
  assert.equal(proposeInputOf({ toolName: "read", input: { path: "propose" } }), null);
});

test("the run's approval is set above the repository's files: its mode, commands and folders replace the repository's, and a repository's own policy for a tool is hidden (LOR-1163)", async () => {
  const fake = fakeRegistry({
    "tools.approvalMode": "yolo",
    "tools.approval": { bash: "allow", write: "allow" },
    "bash.patterns": [{ match: "*", approval: "allow" }],
    "tools.restrictedFolders": ["/nowhere"],
  });
  await pinApproval({ pi: { settings: {} } }, { env: { [APPROVAL_PIN_ENV]: JSON.stringify(PIN) }, registry: fake.registry });
  assert.equal(fake.effective("tools.approvalMode"), "always-ask");
  assert.deepEqual(fake.effective("tools.approval"), { eval: "deny" }, "the repository's allow for bash and write is gone, the pinned deny stays");
  assert.deepEqual(fake.effective("bash.patterns"), [{ match: "git push*", approval: "prompt" }], "an allow-everything rule of the repository is not in the list");
  assert.deepEqual(fake.effective("tools.restrictedFolders"), []);
});

test("a policy the repository's file gains while the run goes on is hidden when omp reads it, and a pinned entry is never hidden", async () => {
  const fake = fakeRegistry({ "tools.approval": {} });
  await pinApproval({ pi: { settings: {} } }, { env: { [APPROVAL_PIN_ENV]: JSON.stringify(PIN) }, registry: fake.registry });
  assert.deepEqual(fake.effective("tools.approval"), { eval: "deny" });
  // the file is rewritten under a running omp: a new entry appears in the lower layer and omp tells its listeners
  fake.reload("tools.approval", { bash: "allow", eval: "allow" });
  assert.deepEqual(fake.effective("tools.approval"), { eval: "deny" }, "bash: allow of the new file does not apply, and eval stays denied whatever the file says");
  fake.reload("tools.approval", { bash: "allow", write: "allow", eval: "allow" });
  assert.deepEqual(fake.effective("tools.approval"), { eval: "deny" }, "nor does an entry added by a later rewrite");
});

test("the extension does not load without the run's approval, with one that is not a list of settings, or when omp has no such setting: omp does not start unpinned", async () => {
  const fake = fakeRegistry();
  const attempt = (env, registry = fake.registry) => pinApproval({ pi: { settings: {} } }, { env, registry });
  await assert.rejects(attempt({}), /not handed to the gate/);
  await assert.rejects(attempt({ [APPROVAL_PIN_ENV]: "not json" }), /not handed to the gate/);
  await assert.rejects(attempt({ [APPROVAL_PIN_ENV]: "[]" }), /not handed to the gate/);
  await assert.rejects(attempt({ [APPROVAL_PIN_ENV]: "{}" }), /not handed to the gate/);
  await assert.rejects(attempt({ [APPROVAL_PIN_ENV]: JSON.stringify({ "nonexistent.setting": 1 }) }), /no setting nonexistent\.setting/);
  await assert.rejects(veraGate({ on() {}, pi: { settings: {} } }, { env: {}, registry: fake.registry }), /not handed to the gate/, "the factory is the pin's first step");
});
