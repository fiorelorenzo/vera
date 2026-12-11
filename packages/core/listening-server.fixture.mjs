// Starts one of the repo's servers as a child process on port 0 and reads the port it actually bound from its
// "listening on http://127.0.0.1:<port>" line. A test never asks for a free port first and starts the server on it
// later: another process on the shared runner can take that number in between (LOR-966).
import { spawn } from "node:child_process";
import { createServer } from "node:net";

const LISTENING = /listening on https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/;

/**
 * `portEnv` is the variable the server reads its port from (`DISPATCH_PORT`, `ESCALATION_PORT`, `WEBSEARCH_PORT`); it is set to 0.
 * Resolves `{ child, port, base, output() }` once the server has said which port it listens on. Rejects with the server's own
 * output if it exits first or says nothing within `timeoutMs`, so a crashed server shows its error, not a refused connection.
 */
export function startListeningServer({ script, env = {}, portEnv, timeoutMs = 30_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, ...env, [portEnv]: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const onData = (d) => {
      out += d;
      const match = LISTENING.exec(out);
      if (match) finish(resolve, { child, port: Number(match[1]), base: `http://127.0.0.1:${match[1]}`, output: () => out });
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const fail = (why) => {
      child.kill("SIGKILL");
      finish(reject, new Error(`${script}: ${why}\n${out}`));
    };
    child.on("error", (e) => fail(e.message));
    child.on("exit", (code, signal) => fail(`exited (${code ?? signal}) before it listened`));
    const timer = setTimeout(() => fail(`did not say which port it listens on within ${timeoutMs} ms`), timeoutMs);
  });
}

/**
 * A port that never answers, for a test of "that service is down": a listener of the test's own that resets every connection, so no other process can be given the number
 * between a probe and its use (a probed-and-released port could be). Resolves `{ port, close }`.
 */
export async function startDeadPort() {
  const server = createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}
