import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTINUE_PROMPT, MAX_NUDGES, NUDGE_PROMPT, runCard } from "./card-run.mjs";
import { hostTools } from "./host-tools.mjs";
import { OmpRpcClient } from "./rpc.mjs";

const OMP = fileURLToPath(new URL("./scripted-omp.fixture.mjs", import.meta.url));

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "card-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clients = [];
  /** A runner's life with one claim: `plan` is what omp does on each prompt. */
  const run = (plan, { claim = {}, stale, ...options } = {}) => {
    writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
    const service = { ask: async () => ({ ok: true, say: "sent" }), handoff: async () => ({ ok: true, say: "handed off" }) };
    const tools = hostTools({ service, observe: async () => ({}) });
    const start = async () => {
      const client = new OmpRpcClient({ command: process.execPath, args: [OMP, dir], env: { PATH: process.env.PATH } });
      clients.push(client);
      await client.start();
      const session = await client.openSession(dir, "s");
      await client.setHostTools(tools.tools);
      return { client, session, stale: stale?.shift() };
    };
    return runCard({ start, claim: { session: "s1", ...claim }, brief: "Do the card.", tools, stateFile: join(dir, "run.json"), closeGraceMs: 200, abortGraceMs: 200, ...options });
  };
  const prompts = () => (existsSync(join(dir, "prompts.jsonl")) ? readFileSync(join(dir, "prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const gone = () => clients.every((client) => client.exited);
  return { dir, run, prompts, gone };
}

test("a handoff ends the run, the brief given once", async (t) => {
  const { run, prompts, gone } = setup(t);
  assert.deepEqual(await run(["handoff"]), { status: "handed-off" });
  assert.deepEqual(prompts(), ["Do the card."]);
  assert.ok(gone(), "the process is closed");
});

test("an omp that dies is started again on its session and not briefed twice, and gives up after two", async (t) => {
  const { run, prompts } = setup(t);
  assert.deepEqual(await run(["crash", "handoff"]), { status: "handed-off" });
  assert.deepEqual(prompts(), ["Do the card.", CONTINUE_PROMPT]);
  const other = setup(t);
  assert.deepEqual(await other.run(["crash", "crash", "crash", "handoff"]), { status: "failed", reason: "crash" });
  assert.deepEqual(other.prompts(), ["Do the card.", CONTINUE_PROMPT, CONTINUE_PROMPT]);
});

test("a runner killed half way goes on in the next life, and a session that was lost is not briefed again", async (t) => {
  const { dir, run, prompts } = setup(t);
  const stop = new AbortController();
  const first = run(["hang"], { signal: stop.signal });
  while (!prompts().length) await new Promise((resolve) => setTimeout(resolve, 10));
  stop.abort();
  assert.deepEqual(await first, { status: "stopped" });
  assert.deepEqual(await run(["handoff"]), { status: "handed-off" });
  assert.deepEqual(prompts(), ["Do the card.", CONTINUE_PROMPT]);
  rmSync(join(dir, "session"));
  assert.deepEqual(await run(["handoff"]), { status: "failed", reason: "session-lost" });
  assert.equal(prompts().length, 2);
});

test("a process whose key is running out is replaced on the same session, and that is no broken one", async (t) => {
  const { dir, run, prompts, gone } = setup(t);
  let renew;
  const running = run(["hang", "crash", "crash", "handoff"], { stale: [new Promise((resolve) => (renew = resolve))] });
  while (!existsSync(join(dir, "prompts.jsonl"))) await new Promise((resolve) => setTimeout(resolve, 10));
  renew();
  // Two crashes are still allowed after the renewal.
  assert.deepEqual(await running, { status: "handed-off" });
  assert.deepEqual(prompts(), ["Do the card.", CONTINUE_PROMPT, CONTINUE_PROMPT, CONTINUE_PROMPT]);
  assert.ok(gone());
});

test("a question parks the run, and its answer is the next message of the same session", async (t) => {
  const { run, prompts } = setup(t);
  assert.deepEqual(await run(["ask"]), { status: "asked" });
  let heard = 0;
  const claim = { answer: { question: "Which colour?", answer: "blue" } };
  assert.deepEqual(await run(["handoff"], { claim, heard: () => (heard += 1) }), { status: "handed-off" });
  assert.match(prompts()[1], /^The owner answered your question\.[\s\S]*Answer: blue$/);
});

test("a turn that ends with nothing done is reminded, then given up", async (t) => {
  const { run, prompts } = setup(t);
  assert.deepEqual(await run(["done", "done", "done", "done"]), { status: "failed", reason: "no-handoff" });
  assert.deepEqual(prompts(), ["Do the card.", ...Array(MAX_NUDGES).fill(NUDGE_PROMPT)]);
});

test("omp gone before it takes the prompt is started again, not an error", async (t) => {
  const { run, prompts } = setup(t);
  assert.deepEqual(await run(["die-first", "handoff"]), { status: "handed-off" });
  assert.deepEqual(prompts(), ["Do the card."], "the one it never took is not counted as given");
});

test("a run stopped after its handoff went through was handed off", async (t) => {
  const { run, dir } = setup(t);
  const stop = new AbortController();
  const running = run(["handoff-hang"], { signal: stop.signal });
  while (!existsSync(join(dir, "stuck"))) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 100));
  stop.abort();
  assert.deepEqual(await running, { status: "handed-off" });
});

test("the limits stop a run: cost as omp reports it, running time across lives, and a process deaf to abort and SIGTERM is killed", async (t) => {
  assert.deepEqual(await setup(t).run(["cost"]), { status: "failed", reason: "cost-cap" });
  const timed = setup(t);
  assert.deepEqual(await timed.run(["deaf"], { wallClockMs: 1500 }), { status: "failed", reason: "time-limit" });
  assert.ok(timed.gone(), "killed");
  assert.deepEqual(await timed.run(["handoff"], { wallClockMs: 1500 }), { status: "failed", reason: "time-limit" }, "a restart buys no time");
  assert.equal(timed.prompts().length, 1, "and starts nothing");
});

test("the hours a question waits are not the run's", async (t) => {
  const { run } = setup(t);
  let clock = 1_000_000;
  const now = () => clock;
  assert.deepEqual(await run(["ask"], { wallClockMs: 60_000, now }), { status: "asked" });
  clock += 3 * 3600_000;
  assert.deepEqual(await run(["handoff"], { wallClockMs: 60_000, now, claim: { answer: { question: "q", answer: "a" } } }), { status: "handed-off" });
});
