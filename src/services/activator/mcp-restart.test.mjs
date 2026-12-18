// The head's MCP client does not start a new session on a 404 for a stale `mcp-session-id` (it logs "session lost" and fails the next call), so the request-only MCP servers issue no session at all:
// after an idle stop and a start on the next request, the client that never reconnected gets its answer. This drives the real SDK client (`@modelcontextprotocol/sdk`, the head's version) through the real
// activator against the real servers, started and stopped as processes by a stand-in daemon, and checks that the client initialised once and its second call was answered by a new process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { freePort } from "../../../guard/free-port.fixture.mjs";
import { createActivator } from "./activator.mjs";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const IDLE_MS = 15 * 60_000;
const KEY = `restart-${"k".repeat(40)}`;

/** What each server is started with, as `service-spec.mjs` starts it (a backend port of its own), and the tool the test calls. */
const SERVERS = {
  pages: { script: "pages/server.mjs", args: (port) => ["--port", String(port)], env: (dir) => ({ PAGES_TOKEN_FILE: join(dir, "key"), VERA_STATE_DIR: join(dir, "pages") }), tool: "page_list", names: ["page_create", "page_list"] },
  artifacts: { script: "artifacts/server.mjs", args: (port) => ["--port", String(port)], env: (dir) => ({ ARTIFACTS_DIR: join(dir, "artifacts"), ARTIFACTS_TOKEN_FILE: join(dir, "key") }), tool: "list_artifacts", names: ["publish_artifact", "list_artifacts"] },
  websearch: { script: "websearch/server.mjs", args: () => [], env: (dir, port) => ({ WEBSEARCH_PORT: String(port), WEBSEARCH_TOKEN_FILE: join(dir, "key") }), tool: "web_fetch", names: ["web_search", "web_fetch"] },
};

/** A daemon whose one container is a server process: start spawns it, stop ends it. */
function processDaemon({ command, args, env }) {
  const state = { child: null, starts: 0, pids: [] };
  // A process ended by a signal has no exit code: it is gone all the same.
  const alive = () => state.child !== null && state.child.exitCode === null && state.child.signalCode === null;
  return {
    state,
    docker: {
      async inspect() {
        return { running: alive(), restarting: false, health: null, exitCode: state.child?.exitCode ?? 0, error: "" };
      },
      async start() {
        state.child = spawn(command, args, { env: { ...process.env, ...env }, stdio: "ignore" });
        state.starts += 1;
        state.pids.push(state.child.pid);
      },
      async stop() {
        const child = state.child;
        if (!alive()) return;
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
      },
    },
  };
}

for (const [name, server] of Object.entries(SERVERS)) {
  test(`${name}: the real MCP client that never reconnects is answered by a process started after an idle stop, with no session to lose`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `mcp-restart-${name}-`));
    writeFileSync(join(dir, "key"), `${KEY}\n`, { mode: 0o600 });
    const backendPort = await freePort();
    const daemon = processDaemon({ command: process.execPath, args: [join(SRC, server.script), ...server.args(backendPort)], env: server.env(dir, backendPort) });
    const clock = { now: 1_000_000 };
    const activator = createActivator({ targets: [{ name, port: 0, backendPort, containers: [`vera-${name}`] }], docker: daemon.docker, idleMs: IDLE_MS, now: () => clock.now, pollMs: 25, startTimeoutMs: 30_000, tickMs: 3_600_000 });
    await activator.start();
    const sent = [];
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${activator.portOf(name)}/mcp`), { requestInit: { headers: { authorization: `Bearer ${KEY}` } } });
    const send = transport.send.bind(transport);
    transport.send = (message, options) => (sent.push(message.method ?? "response"), send(message, options));
    const client = new Client({ name: "head", version: "1" });
    try {
      assert.equal(daemon.state.starts, 0, "nothing runs before the first request");
      await client.connect(transport);
      assert.equal(transport.sessionId, undefined, "the server issued no session");
      assert.equal(daemon.state.starts, 1, "the client's own first request started it");
      const first = (await client.listTools()).tools.map((t) => t.name);
      for (const tool of server.names) assert.ok(first.includes(tool), `${name} lists ${tool}`);

      // Idle: the activator stops the process.
      clock.now += IDLE_MS;
      await activator.tick();
      assert.equal(daemon.state.child.exitCode !== null || daemon.state.child.signalCode !== null, true, "the process was stopped");
      assert.equal(activator.status().targets[0].phase, "stopped");

      // The same client, the same transport, no reconnect: the next calls are answered by a new process.
      const again = (await client.listTools()).tools.map((t) => t.name);
      assert.deepEqual(again, first);
      assert.equal(daemon.state.starts, 2, "started again by that request");
      assert.notEqual(daemon.state.pids[0], daemon.state.pids[1], "a different process answered it");
      const called = await client.callTool({ name: server.tool, arguments: name === "websearch" ? { url: "http://127.0.0.1:1/" } : {} });
      assert.ok(Array.isArray(called.content) && called.content.length > 0 && typeof called.content[0].text === "string", "a real tool answer, not a transport error");

      // A third time after another idle period: still the one initialisation of the whole test.
      clock.now += IDLE_MS;
      await activator.tick();
      assert.equal((await client.listTools()).tools.length, first.length);
      assert.equal(daemon.state.starts, 3);
      assert.equal(sent.filter((method) => method === "initialize").length, 1, "the client initialised once and never had to start a new session");
    } finally {
      await client.close().catch(() => {});
      await activator.close();
      await daemon.docker.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
