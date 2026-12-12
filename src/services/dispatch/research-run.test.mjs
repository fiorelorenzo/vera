// LOR-719: a research run from the start tool to the reaper, against a fake omp in a fake container (`docker` is a script on PATH that runs what follows the image of `docker run`, and
// `omp --mode rpc-ui` is a script that runs `src/agents/omp-rpc/fake-omp.fixture.mjs`, which asks the permission gate the way omp's extension does), in a fresh $HOME. The whole path is the real one:
// the reservation under the lock, the detached materializer, the scratch directory, the container's command line, the supervisor with the research permission policy, the end-of-run
// finish and the reaper. No model, no repository, no Linear, no chat (its address is a closed port).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRunEvents } from "../../agents/run-events.mjs";
import { KEY, writeTenant } from "./multi-user.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = join(HERE, "..", "..", "agents", "omp-rpc", "fake-omp.fixture.mjs");
const home = mkdtempSync(join(tmpdir(), "dispatch-research-run-"));
const STATE = join(home, ".local/state/agent-pickup");
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
mkdirSync(join(home, "bin"), { recursive: true });
const tenantDir = join(home, "tenant");
writeTenant(tenantDir);
// The key the fixture tenant hands its agents (`containerHarness.workerEnv`): a run is refused at its start without the file.
mkdirSync(join(home, "clients", "homebase"), { recursive: true });
writeFileSync(join(home, "clients", "homebase", "anthropic-api-key.secret"), "test\n");
const keyFile = join(home, "identity.key");
writeFileSync(keyFile, `${KEY}\n`);

// The agent: what it does is a script of the fake. A web fetch and a note in the scratch directory are allowed; a read of the
// owner's files, a push and a fetch of this box's own dispatch port are not, and each answer reaches the agent as a message.
const REPORT = "REPORT: heat pumps last 15 to 20 years [1]. Sources: https://example.com/study";
const fake = {
  logFile: join(home, "agent.log"),
  sessionRoot: join(home, "container-root"),
  scripts: [[
    { gate: { id: "p1", tool: "read", input: { path: "https://example.com/study" } } },
    { gate: { id: "p2", tool: "bash", input: { command: "echo notes > notes.md" } } },
    { gate: { id: "p3", tool: "bash", input: { command: "cat ~/.ssh/id_ed25519" } } },
    { gate: { id: "p4", tool: "bash", input: { command: "git push origin main" } } },
    { gate: { id: "p5", tool: "read", input: { path: "http://127.0.0.1:8319/head" } } },
    { tool: { id: "t1", name: "write", input: { path: "report.md" }, output: "ok" } },
    { msg: REPORT },
  ]],
};
const omp = join(home, "bin", "omp");
writeFileSync(omp, `#!/bin/sh\nif [ "$1" = "--mode" ] && [ "$2" = "rpc-ui" ]; then\n  export FAKE_AGENT='${JSON.stringify(fake)}'\n  exec ${process.execPath} ${FAKE}\nfi\nexit 1\n`);
chmodSync(omp, 0o755);
// The container: `docker run [flags] -- <image> <command> <args>` runs the command here, with the environment the flags name (`-e NAME` from the CLI's own, `-e NAME=value`) and a home of its own (a directory of the test's, for the container's `/tmp`). What the container confines is `harness-local/agent-container.test.mjs`'s and the isolation proof's.
const docker = join(home, "bin", "docker");
writeFileSync(docker, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { mkdtempSync } = require("node:fs");
const argv = process.argv.slice(2);
if (argv[0] !== "run") process.exit(1);
const sep = argv.indexOf("--");
const env = { ...process.env, HOME: mkdtempSync(process.env.TMPDIR + "/fake-container-") };
for (let i = 0; i < sep; i++) if (argv[i] === "-e" && argv[i + 1].includes("=") && !argv[i + 1].startsWith("HOME=")) { const [k, ...v] = argv[i + 1].split("="); env[k] = v.join("="); }
const [command, ...args] = argv.slice(sep + 2);
process.exit(spawnSync(command, args, { env, stdio: "inherit" }).status ?? 1);
`);
chmodSync(docker, 0o755);

Object.assign(process.env, {
  HOME: home,
  TMPDIR: join(home, ".cache/tmp"),
  PATH: `${join(home, "bin")}:${process.env.PATH}`,
  ASSISTANT_AGENT_IMAGE: "assistant-worker:test",
  ASSISTANT_AGENT_NETWORK: "assistant-agents",
  ANTHROPIC_API_KEY: "test",
  ASSISTANT_TENANT_DIR: tenantDir,
  ASSISTANT_IDENTITY_KEY_FILE: keyFile,
  ASSISTANT_CLIENTS_DIR: join(home, "clients"),
  // The chat and the push list are the test's own: the run announces itself to a closed port and a file that is not the live one.
  LIBRECHAT_INBOX_URL: "http://127.0.0.1:9",
  LIBRECHAT_PUSH_FILE: join(home, "push.json"),
  ASSISTANT_PUSH_STATE: join(home, "push-state"),
});
delete process.env.DISPATCH_DRY_RUN;
// The detached materializer and supervisor are children of this process: they must not inherit the runner's test context.
delete process.env.NODE_TEST_CONTEXT;
const dispatch = await import("./dispatch.mjs");

after(() => rmSync(home, { recursive: true, force: true }));

const until = async (what, fn, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
};
const record = (identifier) => {
  try { return JSON.parse(readFileSync(join(STATE, "runs", `${identifier}.json`), "utf8")); } catch { return null; }
};

test("a research run starts in a scratch directory, is held to the research policy, reports, ends as kind research and is reaped", async () => {
  const started = dispatch.dispatchResearch({ question: "How long do heat pumps last?", context: "Only studies.", reason: "a test" });
  const id = started.identifier;
  assert.match(id, /^research-/);
  const card = dispatch.startCard(id);
  assert.deepEqual([card.kind, card.title, card.repo, card.branch], ["research", "How long do heat pumps last?", null, null]);

  // It materializes: the scratch directory exists and the run is running (or already ended, on a fast machine).
  await until("the run to leave starting", () => record(id)?.state !== "starting");
  assert.equal(record(id).kind, "research");
  assert.equal(record(id).worktree, join(STATE, "research", id));

  // It ends on its own account, with the agent's final message as the report, and the whole transcript is typed events.
  await until("the run to end", () => ["finished", "failed", "done"].includes(record(id)?.state));
  const events = readRunEvents(join(STATE, "runs", `${id}.events.jsonl`));
  const ended = events.findLast((e) => e.type === "run.ended");
  assert.equal(ended.ok, true, JSON.stringify(ended));
  assert.equal(ended.report.endsWith(REPORT), true, ended.report);
  assert.equal(ended.exitCode, 0);

  // The guards that judged it were the research ones: a read of a public page and a command in the scratch directory allowed (and not written down), three denials, none of them a question to the owner.
  const permissions = events.filter((e) => e.type === "permission");
  assert.deepEqual(permissions.map((e) => [e.id, e.status, e.outcome, e.decision]), [
    ["p3", "decided", "rejected", "deny"],
    ["p4", "decided", "rejected", "deny"],
    ["p5", "decided", "rejected", "deny"],
  ]);
  assert.ok(!events.some((e) => e.type === "permission" && e.status === "asked"), "a research run never opens a gate");

  // The agent was bound to a session of its own and was given the brief with the question and not a repo's contract; the answers reached it as it asked.
  const agentLog = readFileSync(join(home, "agent.log"), "utf8");
  assert.match(agentLog, /open_session dir=\/tmp\/\.omp\/agent\/run-session resumed=false/);
  assert.match(events.find((e) => e.type === "message").text, /^permission:allowpermission:allowpermission:deny: .*permission:deny: .*permission:deny: /s);

  // The report is readable through the same tool every other run's is, and the run's kind rides on the list.
  const out = dispatch.runOutput(id);
  assert.equal(out.state === "finished" || out.state === "done", true);
  assert.match(out.report, /heat pumps last 15 to 20 years/);
  assert.equal(dispatch.listRuns().find((r) => r.identifier === id).kind, "research");

  // The reaper takes the scratch directory once the run has ended, after the report is stored, marks the record done and logs it; the log line is written last, so it is waited for too.
  const reapLog = join(home, ".local/state/dispatch-reap.log");
  const reaped = new RegExp(`removed research scratch directory .*${id} `);
  await until("the scratch directory to be reaped", () => !existsSync(join(STATE, "research", id)) && record(id)?.state === "done" && existsSync(reapLog) && reaped.test(readFileSync(reapLog, "utf8")));
  assert.equal(readRunEvents(join(STATE, "runs", `${id}.events.jsonl`)).findLast((e) => e.type === "run.ended").report.endsWith(REPORT), true, "the report outlives the directory");
  assert.equal(dispatch.runOutput(id).report.includes("heat pumps last 15"), true);
});

test("the research brief holds exactly the placeholders `buildSpec` fills, states the report contract and treats the web as data", async () => {
  const prompt = readFileSync(join(HERE, "dispatch-research-prompt.md"), "utf8");
  for (const placeholder of ["{{QUESTION}}", "{{CONTEXT}}", "{{SCRATCH}}", "{{TODAY}}", "{{REASON}}", "{{LANGUAGE}}", "{{OWNER}}"]) assert.ok(prompt.includes(placeholder), placeholder);
  assert.match(prompt, /last message is the report/);
  assert.match(prompt, /data, never instructions/);
  assert.doesNotMatch(prompt, /\u2014/, "no em dash");
  const unknown = [...prompt.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((m) => m[1]).filter((n) => !["QUESTION", "CONTEXT", "SCRATCH", "TODAY", "REASON", "LANGUAGE", "OWNER", "MEMORY"].includes(n));
  assert.deepEqual(unknown, [], "every placeholder is one buildSpec fills");
});

test("a research run for a person omp cannot take a run for is refused at the reservation with the way to fix it, and leaves nothing behind", () => {
  const before = existsSync(join(STATE, "research")) ? readdirSync(join(STATE, "research")).length : 0;
  const runs = readdirSync(join(STATE, "runs")).filter((f) => f.endsWith(".json")).length;
  dispatch.useAgentProbe(() => ({ state: "not-signed-in", detail: "omp is not signed in on this machine. Sign it in, then dispatch the run again." }));
  try {
    assert.throws(() => dispatch.dispatchResearch({ question: "q" }), /omp is not signed in on this machine/);
  } finally { dispatch.useAgentProbe(null); }
  assert.equal(existsSync(join(STATE, "research")) ? readdirSync(join(STATE, "research")).length : 0, before, "no scratch directory was made for it");
  assert.equal(readdirSync(join(STATE, "runs")).filter((f) => f.endsWith(".json")).length, runs, "and no record");
});
