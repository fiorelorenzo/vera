// The head's door. On the compose profile everything reaches the head at 127.0.0.1:3080, and the head itself listens on a port of its own: `3081`
// for the container `api`, `3082` for the container `api-next` that an update starts beside it. Between them is `head-switch` (compose.yml), a Caddy that
// forwards 3080 to whichever of the two `<state>/head-switch/active` names. Moving the switch is writing that file and reloading Caddy: a request already
// in flight finishes on the head it started on, and the next one goes to the other. Nothing here starts or stops a container; `run.mjs` orders that.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The port of the head container `api`, of the candidate `api-next`, and of the door. */
export const HEAD_PORT = 3081;
export const NEXT_PORT = 3082;
export const DOOR_PORT = 3080;
export const SWITCH_CONTAINER = "vera-head-switch";
/** The candidate head's container (`api-next` in compose.yml). */
export const NEXT_CONTAINER = "vera-librechat-next";
/** The head container that runs behind port 3081 (`api` in compose.yml). */
export const HEAD_CONTAINER = "vera-librechat";
/**
 * Where the head's node process writes its own pid when it starts listening (`apps/librechat/api/server/services/tenantStreams.js`). The container's PID 1 is
 * docker-init, then npm, then node, so a signal sent to the container never reaches node: the updater runs `kill -USR2` on this pid with `docker exec`.
 */
export const HEAD_PID_FILE = "/tmp/librechat-head.pid";
export const SWITCH_ADMIN = "unix//tmp/head-switch-admin.sock";

/** Where the switch's files are under the state directory. */
export const switchPaths = (stateDir) => ({ dir: join(stateDir, "head-switch"), caddyfile: join(stateDir, "head-switch", "Caddyfile"), active: join(stateDir, "head-switch", "active") });

/**
 * The Caddyfile that forwards the door to `port`. A request that carries `X-Vera-Probe` gets the head's port back in `X-Vera-Head`, which is how an
 * update proves the switch moved (a caller that does not ask never sees it). The X-Forwarded-* headers of a proxy in front (the ingress, loopback) are kept, not rewritten,
 * except `X-Forwarded-For`, which the head is given as one address: the head trusts one hop, and the door is that hop. Left alone, Caddy appends its own peer, so the head read
 * `127.0.0.1` for everyone and its limits on sign-ins and messages and its bans were shared by all (LOR-1738). The one address is the last one of the list that is not this
 * machine's (`trusted_proxies_strict`, read from the right: what a client wrote itself stands further left), which every proxy in front puts there: the project's own,
 * Cloudflare's through the tunnel, an operator's. A request that names none came from this machine and is `127.0.0.1`.
 */
export function renderSwitchCaddyfile({ port }) {
  if (![HEAD_PORT, NEXT_PORT].includes(port)) throw new Error(`head-switch: ${port} is not one of the two head ports (${HEAD_PORT}, ${NEXT_PORT})`);
  return [
    "# Rendered by `veractl render`; moved by `veractl update` (docs/install.md, \"Updating\"). Do not edit: the next render writes `active`'s port back.",
    "{",
    `\tadmin ${SWITCH_ADMIN}`,
    "\tauto_https off",
    "\tservers {",
    "\t\ttimeouts {",
    "\t\t\tread_header 30s",
    // A model's answer is streamed for as long as it takes; the default idle limit of a connection would cut one.
    "\t\t\tidle 1h",
    "\t\t}",
    "\t\ttrusted_proxies static 127.0.0.1/32 ::1/128",
    "\t\ttrusted_proxies_strict",
    "\t}",
    "}",
    "",
    // No host in the site address: the tunnel and the proxy forward the public hostname, and a site named `127.0.0.1` matches only that Host, so
    // every public request got Caddy's empty 200 (measured on the owner's install on 2026-11-02). `bind` keeps it on the loopback.
    `http://:${DOOR_PORT} {`,
    "\tbind 127.0.0.1",
    "\t@probe header X-Vera-Probe 1",
    `\theader @probe X-Vera-Head ${port}`,
    `\treverse_proxy 127.0.0.1:${port} {`,
    // Server-sent events and the realtime socket: flush every write, hold the connection open.
    "\t\tflush_interval -1",
    "\t\theader_up X-Forwarded-For {client_ip}",
    // A reload closes the sockets of a stream that was upgraded (a WebSocket) at once by default; they are let alone until the head they are on is stopped, which is when they end.
    "\t\tstream_close_delay 1h",
    "\t\ttransport http {",
    "\t\t\tread_timeout 1h",
    "\t\t\twrite_timeout 1h",
    // A connection to the head that nobody uses is let go after ten seconds: the head that was running is idle sooner, and an update waits for it to be.
    "\t\t\tkeepalive 10s",
    "\t\t}",
    "\t}",
    "}",
    "",
  ].join("\n");
}

/** The port the switch forwards to: what `active` says, else the head's own. */
export function readActive(stateDir) {
  const { active } = switchPaths(stateDir);
  if (!existsSync(active)) return HEAD_PORT;
  const port = Number(readFileSync(active, "utf8").trim());
  return [HEAD_PORT, NEXT_PORT].includes(port) ? port : HEAD_PORT;
}

/**
 * Writes the switch's two files for `port` (the active one defaults to what is recorded). `active` is replaced whole (a rename); the Caddyfile is rewritten in place,
 * which the bind-mounted directory shows to the container as it is. @returns {number} the port written.
 */
export function writeSwitch(stateDir, port = readActive(stateDir)) {
  const { dir, caddyfile, active } = switchPaths(stateDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${active}.tmp`, `${port}\n`);
  renameSync(`${active}.tmp`, active);
  writeFileSync(caddyfile, renderSwitchCaddyfile({ port }));
  return port;
}

/** The `docker` arguments that make the door read the Caddyfile `writeSwitch` just wrote: a reload opens no new connection and drops none. */
export const DOOR_RELOAD_ARGS = Object.freeze(["exec", SWITCH_CONTAINER, "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile", "--address", SWITCH_ADMIN]);

/**
 * The `docker` arguments that ask the head in `container` to end its subscription streams (every open tab's inbox, browser panel, run log, subagent activity) by signalling
 * the head's own process with `SIGUSR2`; each tab opens them again on the head the door sends it to now. The pid is checked to be a number before `kill`: the shell's builtin
 * answers 0 to `kill -USR2 ""` and signals nothing, so a head with no pid file would have been reported as asked.
 */
export const endStreamsArgs = (container) => ["exec", container, "sh", "-c", `pid="$(cat ${HEAD_PID_FILE})" && case "$pid" in ""|*[!0-9]*) exit 3 ;; esac && kill -USR2 "$pid"`];

/**
 * Asks the door (a request that carries `X-Vera-Probe` is answered with the port of the head it forwards to) until it says `port`, up to `tries` times a second apart.
 * @param {{ fetch: typeof fetch, sleep: (ms: number) => Promise<void> }} io
 * @returns {Promise<{ ok: boolean, seen: string }>} `seen` is the last answer, for the message of a failure
 */
export async function doorForwardsTo(port, { fetch: get, sleep }, tries = 15) {
  let seen = "no answer";
  for (let i = 0; i < tries; i++) {
    try {
      const res = await get(`http://127.0.0.1:${DOOR_PORT}/health`, { headers: { "x-vera-probe": "1" } });
      seen = `${res.status} from ${res.headers.get("x-vera-head") ?? "no head"}`;
      if (res.status === 200 && res.headers.get("x-vera-head") === String(port)) return { ok: true, seen };
    } catch (err) {
      seen = err.cause?.code ?? err.message;
    }
    await sleep(1000);
  }
  return { ok: false, seen };
}
