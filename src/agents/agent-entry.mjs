// The command a coding agent's container runs before the agent (`agent-container.mjs`, LOR-816): `node agent-entry.mjs <agent command> <args...>`.
//
// The compose install gives an agent's container one directory of Unix sockets, read-only (`src/shared/agent-sockets.mjs`), and no route to the host's addresses. The
// agent is told the HTTP addresses it has always been told (`http://127.0.0.1:<port>`: its run's channel, the memory gate, the model relay), so this starts a forwarder from
// each of those ports on the container's own loopback to the socket that serves it, waits until they all listen, and then runs the agent with the container's stdin, stdout and
// stderr as its own (the agent speaks its protocol on them). A socket nobody listens on is a connection that is refused at once, never one that hangs.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { EGRESS_PROXY_ENV } from "./agent-container.mjs";
import { AGENT_CHANNELS, AGENT_SOCKETS_TARGET } from "../shared/agent-sockets.mjs";
import { listenForwards } from "../shared/socket-forward.mjs";

/** What an agent that reaches the world through a run's egress proxy is told: where the proxy is, what not to send to it (the forwards above are on the loopback), and which certificate to trust besides the system's. */
export const NO_PROXY = "127.0.0.1,localhost,::1";

/** GET `url` with no proxy (the proxy is what is being asked): `{ status, body }`; rejects when nothing answers. */
const getDirect = (url) =>
  new Promise((resolve, reject) => {
    const req = httpRequest(url, { timeout: 3000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });

/**
 * The environment the agent is started with when the run has an egress proxy (`egress-proxy.mjs`, `ASSISTANT_EGRESS_PROXY`): the proxy for HTTP and HTTPS under both spellings, and, when the proxy ends TLS for any
 * host of the run's injected keys, its authority's certificate (`GET /ca.pem`, a public certificate) in the three places tools look: `NODE_EXTRA_CA_CERTS` adds it to Node's and Bun's own, and a bundle of the system's
 * certificates plus it, for the tools that read one file (`SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`, `AWS_CA_BUNDLE`). The authority is permitted for those hosts alone (name constraint), so what is
 * trusted here is trusted for nothing else. Waits for the proxy to answer: it is starting beside this container. Rejects when it never does: an agent with no way out is told so, not started.
 * @param {{ env?: NodeJS.ProcessEnv, dir?: string, system?: string, waitMs?: number, pollMs?: number, get?: typeof getDirect }} [options]
 * @returns {Promise<Record<string, string>>} what to add to the agent's environment; empty when the run has no proxy
 */
export async function egressEnv({ env = process.env, dir = "/tmp/.vera-egress", system = "/etc/ssl/certs/ca-certificates.crt", waitMs = 30_000, pollMs = 300, get = getDirect } = {}) {
  const proxy = env[EGRESS_PROXY_ENV];
  if (!proxy) return {};
  const url = new URL(proxy);
  const origin = `http://${url.host}`;
  const until = Date.now() + waitMs;
  let answer;
  for (;;) {
    try {
      answer = await get(`${origin}/ca.pem`);
      break;
    } catch (err) {
      if (Date.now() > until) throw new Error(`the run's egress proxy at ${url.host} did not answer (${err.message})`);
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  const extra = { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY, no_proxy: NO_PROXY };
  if (answer.status === 404) return extra;
  if (answer.status !== 200 || !answer.body.includes("BEGIN CERTIFICATE")) throw new Error(`the run's egress proxy answered ${answer.status} for its certificate`);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const ca = join(dir, "ca.pem");
  const bundle = join(dir, "bundle.pem");
  writeFileSync(ca, answer.body, { mode: 0o644 });
  let base = "";
  try {
    base = readFileSync(system, "utf8");
  } catch {
    // no system bundle in this image: the bundle is the run's authority alone, and a host the proxy only tunnels fails to verify, which is what a missing store is
  }
  writeFileSync(bundle, `${base.endsWith("\n") || base === "" ? base : `${base}\n`}${answer.body}`, { mode: 0o644 });
  return { ...extra, NODE_EXTRA_CA_CERTS: ca, SSL_CERT_FILE: bundle, CURL_CA_BUNDLE: bundle, REQUESTS_CA_BUNDLE: bundle, GIT_SSL_CAINFO: bundle, AWS_CA_BUNDLE: bundle };
}

/** The forwards of an agent's container: each channel's port on the loopback to its socket in `dir`. */
export const agentForwards = (dir = AGENT_SOCKETS_TARGET) => Object.values(AGENT_CHANNELS).map(({ port, socket }) => ({ port, socketPath: join(dir, socket) }));

/**
 * Starts the forwards and the agent; resolves with the agent's exit code once it has ended.
 * `args` may be a function of the ports the forwards were given (a forward asked for port 0 is given one), for a caller that does not know them beforehand.
 * @param {{ command: string, args: string[] | ((ports: number[]) => string[]), dir?: string, forwards?: { port: number, socketPath: string }[], host?: string, stderr?: { write: (s: string) => void }, spawnFn?: typeof spawn }} options
 */
export async function runAgentEntry({ command, args, dir = AGENT_SOCKETS_TARGET, forwards = agentForwards(dir), host = "127.0.0.1", stderr = process.stderr, spawnFn = spawn, env = process.env, egress = egressEnv }) {
  let said = 0;
  const listening = await listenForwards(forwards, {
    host,
    onError: (err) => {
      if (Date.now() - said < 60_000) return;
      said = Date.now();
      stderr.write(`agent-entry: ${err.message}\n`);
    },
  });
  let extra;
  try {
    extra = await egress({ env });
  } catch (err) {
    stderr.write(`agent-entry: ${err.message}\n`);
    await listening.close();
    return 125;
  }
  return new Promise((resolve) => {
    const child = spawnFn(command, typeof args === "function" ? args(listening.ports) : args, { stdio: "inherit", ...(Object.keys(extra).length ? { env: { ...env, ...extra } } : {}) });
    const relay = (signal) => () => child.kill(signal);
    const handlers = ["SIGTERM", "SIGINT", "SIGHUP"].map((signal) => [signal, relay(signal)]);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    const end = (code) => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
      void listening.close().then(() => resolve(code));
    };
    child.on("error", (err) => {
      stderr.write(`agent-entry: could not start ${command}: ${err.message}\n`);
      end(127);
    });
    child.on("exit", (code, signal) => end(code ?? (signal ? 128 + ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[signal] ?? 0) : 1)));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    process.stderr.write("usage: agent-entry.mjs <agent command> [args...]\n");
    process.exit(2);
  }
  try {
    process.exitCode = await runAgentEntry({ command, args });
  } catch (err) {
    process.stderr.write(`agent-entry: ${err.message}\n`);
    process.exitCode = 1;
  }
  // A forwarder that is still closing must not hold the container once the agent has ended.
  process.exit(process.exitCode);
}
