// An omp that is a script: it speaks enough of the RPC mode for the runner's supervision, keeps a session as a file, and does on each prompt
// what the next entry of its plan says. `node scripted-omp.fixture.mjs <dir>`: the plan is `<dir>/plan.json`, one of `done`, `ask`,
// `handoff`, `crash`, `die-first` (gone before it takes the prompt), `handoff-hang`, `hang`, `deaf` (ignores abort, its own end included) or `cost` for each prompt of every life; what it was prompted is
// appended to `<dir>/prompts.jsonl`.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [dir] = process.argv.slice(2);
const session = join(dir, "session");
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const answer = (message, data) => send({ id: message.id, type: "response", command: message.type, success: true, data });
const take = () => {
  const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"));
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan.slice(1)));
  return plan[0] ?? "done";
};
let running = null;
let deaf = false;
const end = (id, status, error) => send({ type: "prompt_result", id, status, error, agentInvoked: true, sessionSettled: true });

send({ type: "ready", supportedProtocolVersions: [1] });
createInterface({ input: process.stdin })
  .on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "open_session") return answer(message, { resumed: existsSync(session) });
    if (message.type === "abort") {
      // A turn that does not answer its abort after a handoff.
      if (deaf || existsSync(join(dir, "stuck"))) return;
      answer(message);
      if (running) end(running, "aborted");
      running = null;
      return;
    }
    if (message.type === "host_tool_result") return;
    if (message.type !== "prompt") return answer(message);
    // Gone before the prompt is even taken.
    if (JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"))[0] === "die-first") {
      take();
      process.exit(1);
    }
    answer(message);
    writeFileSync(session, "");
    appendFileSync(join(dir, "prompts.jsonl"), `${JSON.stringify(message.message)}\n`);
    running = message.id;
    send({ type: "agent_start" });
    const step = take();
    if (step === "handoff-hang") writeFileSync(join(dir, "stuck"), "");
    if (step === "crash") setImmediate(() => process.exit(1));
    else if (step === "ask") {
      send({ type: "host_tool_call", id: "h1", toolName: "ask_owner", arguments: { question: "Which colour?" } });
      setTimeout(() => end(running, "completed"), 50);
    } else if (step === "handoff-hang") send({ type: "host_tool_call", id: "h3", toolName: "handoff_ready", arguments: { summary: "done", validation: [] } });
    else if (step === "handoff") send({ type: "host_tool_call", id: "h2", toolName: "handoff_ready", arguments: { summary: "done", validation: [] } });
    else if (step === "cost") end(running, "error", { code: "cost_cap", message: "the cost cap was reached" });
    else if (step === "done") end(running, "completed");
    else if (step === "deaf") {
      deaf = true;
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    }
  })
  .on("close", () => {
    if (!deaf) process.exit(0);
  });
