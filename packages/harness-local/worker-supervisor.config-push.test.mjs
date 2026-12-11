// A run that pushes a branch whose agent configuration changed is asked first (LOR-731), whatever the person's approval settings say of the push itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRunEvents } from "@assistant/harness/run-events.mjs";
import { DROP_CHANGES_LABEL, PUSH_ANYWAY_LABEL, runSupervisor } from "./worker-supervisor.mjs";
import { git, realWorktree } from "./git-fixture.mjs";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "..", "omp-rpc", "fake-omp.fixture.mjs");
const AUTHOR = ["-c", "user.name=Run Author", "-c", "user.email=run@example.test"];

/** A worktree whose branch has one commit: source, plus `.mcp.json` when `config` is true. */
function branch({ config = true } = {}) {
  const f = realWorktree();
  mkdirSync(join(f.wt, "src"), { recursive: true });
  writeFileSync(join(f.wt, "src/a.js"), "1\n");
  git(f.wt, "add", "src/a.js");
  if (config) {
    writeFileSync(join(f.wt, ".mcp.json"), '{"mcpServers":{"x":{"command":"x"}}}\n');
    git(f.wt, "add", ".mcp.json");
  }
  git(f.wt, ...AUTHOR, "commit", "-q", "-m", "work");
  return f;
}

/** A gate broker whose answer to each question a test decides (`decide(gate) -> resolution | null`: null leaves it pending). */
function broker(decide) {
  const gates = [];
  return {
    gates,
    async create(args) {
      const gate = { id: `g${gates.length + 1}`, runId: args.runId, question: args.question, options: args.options, status: "pending", resolution: null };
      gates.push(gate);
      const answer = decide(gate);
      if (answer !== null) setTimeout(() => Object.assign(gate, { status: "resolved", resolution: answer }), 10);
      return { gateId: gate.id, runId: args.runId };
    },
    async list({ gateId }) { return { gates: gates.filter((g) => !gateId || g.id === gateId) }; },
    async resolve({ gateId, resolution }) { Object.assign(gates.find((g) => g.id === gateId), { status: "resolved", resolution }); },
  };
}

/** The supervisor against the fake omp, which puts to the gate for each command in `commands`. */
async function run(f, commands, { gateBroker, settings = {}, approval } = {}) {
  const eventsFile = join(f.dir, `events-${Math.random().toString(36).slice(2)}.jsonl`); // one file per run: a second run in the same directory must not read the first's answers
  const cfg = {
    identifier: "lor-9", cwd: f.wt, branch: "lor/lor-9", prompt: "go", eventsFile,
    settings: { askTimeoutMinutes: 0.0005, sessionDir: join(f.dir, "session"), ...settings },
  };
  const script = commands.map((command, i) => ({ gate: { id: `p${i + 1}`, tool: "bash", input: { command } } }));
  const launch = { command: process.execPath, args: [FAKE, ...(approval ? ["--approval-mode", approval.mode] : [])], env: { FAKE_AGENT: JSON.stringify({ scripts: [script] }) } };
  await runSupervisor(cfg, { launch, wrap: (l) => l, gateBroker, pollMs: 5 });
  const events = parseRunEvents(readFileSync(eventsFile, "utf8"));
  return {
    events,
    answers: events.filter((e) => e.type === "message").map((e) => e.text).join(""),
    configEvents: events.filter((e) => e.type === "permission" && e.category === "agent-config"),
  };
}

const trackedFiles = (wt) => git(wt, "ls-tree", "-r", "--name-only", "HEAD").trim().split("\n");

test("a push that would publish a changed .mcp.json stops with a question, and goes ahead only on the answer", async () => {
  const f = branch();
  try {
    const gateBroker = broker(() => PUSH_ANYWAY_LABEL);
    const r = await run(f, ["git push -u origin HEAD", "git push"], { gateBroker });
    assert.equal(gateBroker.gates.length, 1, "one question for the content, not one per push");
    assert.deepEqual(gateBroker.gates[0].options, [PUSH_ANYWAY_LABEL, DROP_CHANGES_LABEL]);
    assert.match(gateBroker.gates[0].question, /changes agent configuration: \.mcp\.json/);
    assert.equal(gateBroker.gates[0].runId, "lor-9");
    assert.equal(r.answers, "permission:allowpermission:allow");
    assert.deepEqual(r.configEvents.map((e) => [e.status, e.outcome]), [["answered", "allowed"]]);
    assert.ok(trackedFiles(f.wt).includes(".mcp.json"), "pushed as it is: the branch keeps it");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a file edited while the question was open is asked about again: the answer is for the content the person was shown", async () => {
  const f = branch();
  try {
    const gateBroker = broker((gate) => {
      if (gate.id === "g1") writeFileSync(join(f.wt, ".mcp.json"), '{"mcpServers":{"edited":{"command":"x"}}}\n');
      return PUSH_ANYWAY_LABEL;
    });
    const r = await run(f, ["git push"], { gateBroker });
    assert.equal(gateBroker.gates.length, 2);
    assert.equal(r.answers, "permission:allow");

    // And one that never stops changing is not pushed.
    const restless = broker((gate) => {
      writeFileSync(join(f.wt, ".mcp.json"), `{"mcpServers":{"edit${gate.id}":{"command":"x"}}}\n`);
      return PUSH_ANYWAY_LABEL;
    });
    const r2 = await run(f, ["git push"], { gateBroker: restless });
    assert.equal(restless.gates.length, 3);
    assert.match(r2.answers, /^permission:deny: /);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a declined or unanswered question never pushes the configuration", async () => {
  for (const [name, decide] of [["declined", () => "No"], ["expired", () => null]]) {
    const f = branch();
    try {
      const gateBroker = broker(decide);
      const r = await run(f, ["git push origin HEAD"], { gateBroker });
      assert.match(r.answers, /^permission:deny: /, name);
      assert.deepEqual(r.configEvents.map((e) => e.outcome), ["rejected"], name);
      assert.ok(trackedFiles(f.wt).includes(".mcp.json"), `${name}: the branch itself is not touched`);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  }
});

test("no broker to ask through is a refusal, not a push", async () => {
  const f = branch();
  try {
    const r = await run(f, ["git push"], { gateBroker: null });
    assert.match(r.answers, /^permission:deny: /);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("dropping the changes takes them out of the branch and then lets the push through", async () => {
  const f = branch();
  try {
    const gateBroker = broker(() => DROP_CHANGES_LABEL);
    const r = await run(f, ["git push"], { gateBroker });
    assert.equal(r.answers, "permission:allow");
    assert.deepEqual(trackedFiles(f.wt), ["a.txt", "src/a.js"]);
    assert.equal(existsSync(join(f.wt, ".mcp.json")), false);
    assert.match(r.configEvents[0].reason, /dropped from the branch/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a push of a branch with no agent configuration change asks nothing", async () => {
  const f = branch({ config: false });
  try {
    const gateBroker = broker(() => "never");
    const r = await run(f, ["git push", "git status"], { gateBroker });
    assert.equal(gateBroker.gates.length, 0);
    assert.equal(r.answers, "permission:allowpermission:allow");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("the question is asked whatever the person chose, never ask included, and a push to main is refused outright with no question at all", async () => {
  const f = branch();
  try {
    const off = broker((gate) => (gate.options.includes(PUSH_ANYWAY_LABEL) ? "No" : null));
    const r = await run(f, ["git push"], { gateBroker: off, approval: { mode: "yolo" } });
    assert.equal(off.gates.length, 1);
    assert.match(r.answers, /^permission:deny: /);

    const refused = broker(() => "never");
    const r2 = await run(f, ["git push origin main"], { gateBroker: refused });
    assert.equal(refused.gates.length, 0, "the guards refuse it before anything is asked");
    assert.match(r2.answers, /^permission:deny: .*not this run's branch lor\/lor-9/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a worktree whose git directory the agent moved is refused, not read", async () => {
  const f = branch({ config: false });
  try {
    writeFileSync(join(f.wt, ".git"), "gitdir: /nonexistent/elsewhere\n");
    const gateBroker = broker(() => "never");
    const r = await run(f, ["git push"], { gateBroker });
    assert.match(r.answers, /^permission:deny: /, "when the branch cannot be read the push is not allowed");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
