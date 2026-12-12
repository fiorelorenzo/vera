// LOR-1170: the process of a run's egress sidecar (`egress-proxy.mjs` is what it runs). The run's supervisor starts one container of the worker image per run, on the route-out network and on the
// internal one the agent's container is on, with `node agent-entry.mjs node egress-sidecar.mjs`: agent-entry forwards the run channel's socket to 127.0.0.1:8319 as it does for an agent, and this asks it,
// with the run's EGRESS key (never the agent's), which keys the run holds that the proxy adds and for which hosts. Those hosts are the ones its authority is permitted for, and the ones it ends TLS for.
//
//   ASSISTANT_EGRESS_PROXY_TOKEN   the secret of the proxy address the run is given (`Proxy-Authorization`); required
//   ASSISTANT_EGRESS_RUN           the run's identifier (its channel is /worker/<id>); required
//   ASSISTANT_EGRESS_KEY           the run's egress key; absent for a run with no channel (a research run): the proxy then only tunnels
//
// It ends by itself when the run does (the channel answers 401 or 410), so a supervisor that died leaves a container for seconds, not for ever.
import { ownNetworks, publicOutsideOf } from "../../deploy/browser-container/egress-proxy.mjs";
import { AGENT_CHANNELS } from "../shared/agent-sockets.mjs";
import { createRunCa } from "./egress-ca.mjs";
import { createKeeper } from "./egress-leases.mjs";
import { createInjectingProxy } from "./egress-proxy.mjs";
import { EGRESS_PORT } from "./egress-sidecar-container.mjs";

const POLL_MS = 15_000;

/**
 * Starts the proxy. Resolves `{ server, close }` once it listens; rejects when it cannot know the run's keys (the run's channel answers something that is neither a list nor "ended"), so that a proxy
 * is never started that would silently tunnel a host it should have ended TLS for.
 * @param {{ token: string, run: string, key?: string, channel?: string, port?: number, log?: (line: string) => void, onEnded?: () => void, fetchFn?: typeof fetch, now?: () => number, retries?: number, pollMs?: number } & Partial<Pick<Parameters<typeof createInjectingProxy>[0], "resolve" | "isPublic" | "upstreamTls">>} options
 */
export async function startEgressSidecar({ token, run, key, channel = `http://127.0.0.1:${AGENT_CHANNELS.run.port}`, port = EGRESS_PORT, log = () => {}, onEnded = () => {}, fetchFn = fetch, now = Date.now, retries = 10, pollMs = POLL_MS, resolve, isPublic, upstreamTls }) {
  const keeper = key ? createKeeper({ base: `${channel}/worker/${encodeURIComponent(run)}`, key, fetchFn, now, log }) : null;
  let bindings = [];
  if (keeper) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const found = await keeper.bindings();
        if (found === null) {
          onEnded();
          throw new Error("the run has already ended");
        }
        bindings = found;
        break;
      } catch (err) {
        if (attempt >= retries || /already ended/.test(err.message)) throw err;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  const hosts = [...new Set(bindings.map((b) => b.host))];
  const ca = hosts.length > 0 ? createRunCa(hosts) : null;
  // This container's own networks are read at each request: the sidecar is attached to the internal one before it starts, but a network it gains later is just as much the host's.
  const proxy = createInjectingProxy({ token, bindings, keeper, ca, log, resolve, isPublic: isPublic ?? ((address) => publicOutsideOf(ownNetworks())(address)), upstreamTls });
  await new Promise((done, fail) => {
    proxy.server.once("error", fail);
    proxy.server.listen(port, "0.0.0.0", done);
  });
  const timer = keeper
    ? setInterval(async () => {
        if (!(await keeper.alive())) onEnded();
      }, pollMs)
    : null;
  timer?.unref();
  log(`egress proxy listening :${proxy.server.address().port} injects=${bindings.map((b) => `${b.secret}@${b.host}:${b.port}`).join(",") || "(nothing)"}`);
  return {
    server: proxy.server,
    port: proxy.server.address().port,
    ca,
    close: () => {
      if (timer) clearInterval(timer);
      return proxy.close();
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
  const token = process.env.ASSISTANT_EGRESS_PROXY_TOKEN ?? "";
  const run = process.env.ASSISTANT_EGRESS_RUN ?? "";
  if (!token || !run) {
    console.error("egress-sidecar: ASSISTANT_EGRESS_PROXY_TOKEN and ASSISTANT_EGRESS_RUN are required");
    process.exit(2);
  }
  startEgressSidecar({ token, run, key: process.env.ASSISTANT_EGRESS_KEY || undefined, log, onEnded: () => { log("the run has ended"); process.exit(0); } }).catch((err) => {
    console.error(`egress-sidecar: ${err.message}`);
    process.exit(/already ended/.test(err.message) ? 0 : 1);
  });
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
  // A run that holds no key has no channel to ask whether it ended, so a sidecar whose supervisor died would stay: no run lasts longer than its relay token (24 hours, `relay-tokens.mjs`).
  setTimeout(() => {
    log("the longest a run lasts has passed");
    process.exit(0);
  }, 24 * 60 * 60 * 1000).unref();
}
