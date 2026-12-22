// Runs one scenario and returns its transcript: against a real omp (a loopback model stub behind it, and a proxy that records and refuses everything else it asks for), or
// against the fake omp replaying a transcript.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchSpec } from "../launch.mjs";
import { STUB_KEY_ENV, STUB_MODEL, STUB_PROVIDER, startModelStub, stubModelsYml } from "../model-stub.mjs";
import { OmpRpcClient } from "../rpc.mjs";
import { SCENARIOS } from "./scenarios.mjs";
import { createRecorder } from "./transcript.mjs";

const FAKE = fileURLToPath(new URL("../fake-omp.fixture.mjs", import.meta.url));

export const goldenPath = (name) => fileURLToPath(new URL(`./transcripts/${name}.jsonl`, import.meta.url));

/** A proxy that lets nothing through: `calls` holds what was asked of it. Loopback never goes through a proxy, so the stub is not among them. */
export async function startSinkProxy() {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.writeHead(502);
    res.end();
  });
  server.on("connect", (req, socket) => {
    calls.push(`CONNECT ${req.url}`);
    socket.on("error", () => {});
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [[name, url], [name.toLowerCase(), url]]));
  return {
    calls,
    env: { ...env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

/**
 * `target` is `{ binary, nativesDir }` for a real omp, or `{ fake: <transcript path> }`. `scenario` defaults to the one named `name`.
 * Resolves with the recorded entries; rejects when the scenario's own assertions do not hold.
 */
export async function runScenario(name, target, { scenario = SCENARIOS[name] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vera-omp-contract-"));
  const recorder = createRecorder(dir);
  const clients = [];
  const stub = target.binary ? await startModelStub(scenario.reply) : null;
  const proxy = target.binary ? await startSinkProxy() : null;
  const sessionDir = join(dir, "sessions");
  const worktree = join(dir, "work");
  mkdirSync(worktree);
  const start = (launch) => {
    if (!target.binary) return { command: process.execPath, args: [FAKE, target.fake, String(launch)], env: {}, cwd: dir };
    return launchSpec({
      binary: target.binary,
      nativesDir: target.nativesDir,
      runDir: dir,
      worktree,
      model: `${STUB_PROVIDER}/${STUB_MODEL}`,
      modelsYml: stubModelsYml(stub.url),
      maxCostUsd: scenario.maxCostUsd,
      env: { [STUB_KEY_ENV]: "stub", ...proxy.env },
    });
  };
  const ctx = {
    sessionDir,
    requests: stub?.requests ?? null,
    outbound: () => proxy.calls,
    async launch() {
      const spec = start(clients.length + 1);
      const client = new OmpRpcClient(spec);
      recorder.attach(client, clients.push(client));
      return client;
    },
    async kill(client) {
      recorder.killed(clients.indexOf(client) + 1);
      await client.kill();
    },
  };
  try {
    await scenario.run(ctx);
    return recorder.entries;
  } finally {
    // Closing is not part of the case: what a closing omp still says is not recorded.
    for (const client of clients) client.removeAllListeners("received");
    await Promise.all(clients.map((client) => client.close()));
    await stub?.close();
    await proxy?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
