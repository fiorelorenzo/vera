// What `veractl doctor` proves on the compose profile, where the services are containers and not units.
//
//   checkComposeServices  every service the tenant's features enable (and the ingress service its `deploy.ingress` asks
//                         for) is a running container whose health, if the image defines one, is not `unhealthy`, and
//                         one Docker had to restart stays up (`settleRestarts`)
//   checkIngress          the head answers where a person reaches it: through the proxy on this machine (TLS checked
//                         against its own certificate for the tenant's name), or through the public name for the
//                         kinds that have one
//
// Both take the thing that talks to the outside (`psFn`, `probeFn`) as an argument, like the other doctor checks, so a
// test runs them without Docker.
import { spawnSync } from "node:child_process";
import { request } from "node:https";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hostedServices } from "../tenant/hosted-servers.mjs";
import { isLazyComposeService } from "./lazy-services.mjs";
import { profilesFor } from "./render-compose.mjs";
import { RETIRED_TUNNEL_SERVICE } from "./retire-tunnel.mjs";
import { serviceValues } from "./service-spec.mjs";
import { SANDBOX_PATH, appsSandbox } from "../tenant/apps-host.mjs";
import { listenAddresses } from "../tenant/compose-profile.mjs";

/** `docker compose ps --all` as a map of service name to `{ id, state, health }`, or `null` when compose could not be asked. */
export function defaultPs({ compose, outDir }) {
  const result = spawnSync("docker", ["compose", "-f", compose, "--project-directory", outDir, "--env-file", join(outDir, "compose.env"), "ps", "--all", "--format", "json"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const text = (result.stdout || "").trim();
  if (!text) return new Map();
  const rows = text.startsWith("[") ? JSON.parse(text) : text.split("\n").map((line) => JSON.parse(line));
  return new Map(rows.map((row) => [row.Service, { id: row.ID, state: row.State, health: row.Health || null }]));
}

/** How long a container Docker had to restart must stay up to count as running. */
const SETTLE_MS = 60_000;
const LOOK_EVERY_MS = 3000;

/** What the engine says of each container id: `{ restarts, startedAt, state }`. An id that is gone has no entry. */
function inspectRestarts(ids) {
  const { stdout } = spawnSync("docker", ["inspect", "--format", "{{.Id}} {{.RestartCount}} {{.State.StartedAt}} {{.State.Status}}", ...ids], { encoding: "utf8" });
  const looks = (stdout || "").trim().split("\n").filter(Boolean).map((line) => line.split(" "));
  return new Map(looks.map(([full, restarts, startedAt, state]) => [ids.find((id) => full.startsWith(id)), { restarts: Number(restarts), startedAt: Date.parse(startedAt), state }]));
}

/**
 * A service that dies seconds after it starts is `running` most times one looks. So a container Docker already restarted, and started again less than `SETTLE_MS` ago, is watched
 * until it has stayed up that long, or is restarted once more: its row then gets `restarts`. One that stops meanwhile gets its new state, and one Docker says nothing of is not taken for
 * running. With no such container nothing is waited for. A first life is not watched: a service that has not died yet passes.
 *
 * @param {Map<string, { id?: string, state: string, health: string | null, restarts?: number }> | null} seen - what `ps` saw; its rows are changed in place.
 * @param {{ inspectFn?: typeof inspectRestarts, sleep?: (ms: number) => Promise<unknown>, now?: () => number }} [deps]
 */
export async function settleRestarts(seen, { inspectFn = inspectRestarts, sleep = delay, now = Date.now } = {}) {
  const running = [...(seen?.values() ?? [])].filter((row) => row.id && row.state === "running");
  if (running.length === 0) return seen;
  const first = inspectFn(running.map((row) => row.id));
  /** How long each container is still to be watched. The clock is read once: a step of it while waiting changes nothing. */
  const left = new Map();
  for (const row of running) {
    const look = first.get(row.id);
    if (!look) row.state = "gone, or Docker could not say how it is";
    else if (look.restarts > 0) left.set(row, SETTLE_MS - Math.max(0, now() - look.startedAt));
  }
  let watched = [...left.keys()].filter((row) => left.get(row) > 0);
  for (let waited = LOOK_EVERY_MS; watched.length > 0; waited += LOOK_EVERY_MS) {
    await sleep(LOOK_EVERY_MS);
    const looks = inspectFn(watched.map((row) => row.id));
    watched = watched.filter((row) => {
      const look = looks.get(row.id);
      row.state = look?.state ?? "gone, or Docker could not say how it is";
      if (look && (look.restarts > first.get(row.id).restarts || look.state === "restarting")) row.restarts = look.restarts;
      return row.state === "running" && !row.restarts && waited < left.get(row);
    });
  }
  return seen;
}

const UNIT_SECONDS = { second: 1, minute: 60, hour: 3600 };

/** The most seconds a container can have run, from the daemon's words, which round down (`Up 4 seconds`, `Up About a minute (healthy)` for any time under two); `null` for one that is not up, or up for days. */
export function upForAtMost(status) {
  const said = /^Up (?:(\d+)|(Less than a)|About an?) (second|minute|hour)s?\b/.exec(status ?? "");
  return said ? (Number(said[1] ?? (said[2] ? 0 : 1)) + 1) * UNIT_SECONDS[said[3]] : null;
}

/**
 * The same map from the daemon's own API, through the read-only guard's socket (`docker-guard.mjs`, `DOCKER_GUARD_MODE=monitor`), for a container that has no `docker`
 * binary and no compose file. One list call, filtered to the project's label; the health is the word in the row's `Status` (`Up 3 minutes (unhealthy)`).
 *
 * @param {{ socket: string, project: string, timeoutMs?: number }} args
 * @returns {Promise<Map<string, { id: string, state: string, health: string | null, upFor: number | null }> | null>} `null` when the daemon could not be asked; `upFor` is `upForAtMost`.
 */
export function guardedPs({ socket, project, timeoutMs = 10_000 }) {
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${project}`] }));
  return new Promise((resolve) => {
    const req = httpRequest({ socketPath: socket, path: `/containers/json?all=1&filters=${filters}`, method: "GET", timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) return resolve(null);
          const rows = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(new Map(rows.filter((row) => row.Labels?.["com.docker.compose.service"]).map((row) => [row.Labels["com.docker.compose.service"], { id: row.Id, state: row.State, health: /\((unhealthy|healthy|health: starting)\)\s*$/.exec(row.Status ?? "")?.[1]?.replace("health: ", "") ?? null, upFor: upForAtMost(row.Status) }])));
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", () => resolve(null));
    req.end();
  });
}

/** The compose services this tenant is expected to be running; each guard starts with the service it serves, under its profile. */
export function expectedServices(tenant, { clientsDir }) {
  const values = serviceValues(tenant, { clientsDir });
  // And the containers of the servers the tenant has the install host (the Google accounts, OpenWA, Telegram's server and its gate).
  return [...profilesFor(tenant, values).flatMap((name) => (name === "browser-broker" ? [name, "docker-guard"] : name === "workspace" ? [name, "docker-guard-sandbox"] : name === "activator" ? [name, "docker-guard-lazy"] : name === "settings" ? [name, "docker-guard-settings"] : name === "self-monitor" ? [name, "docker-guard-monitor"] : [name])), ...hostedServices(tenant)];
}

/**
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ compose: string, outDir?: string, home?: string, clientsDir: string, psFn?: typeof defaultPs, lazy?: Map<string, { phase: string, reason: string | null }> | null }} args
 *   `lazy` is what the activator says (`readActivatorStatus`): without it a stopped request-only service is a failure like any other.
 * @param {Parameters<typeof settleRestarts>[1]} [watch]
 * @returns {Promise<{ name: string, status: "pass" | "fail" | "warn", reason?: string }[]>}
 */
export async function checkComposeServices(tenant, { compose, outDir, home = homedir(), clientsDir, psFn = defaultPs, lazy }, watch) {
  const state = outDir ?? join(home, ".local", "state", "vera", tenant.id);
  return judgeComposeServices(tenant, await settleRestarts(psFn({ compose, outDir: state }), watch), { clientsDir, lazy });
}

/** What an unhealthy container of the project means for a person: these are the containers whose health is a path a host firewall used to cut. */
const UNHEALTHY_MEANS = {
  "hindsight-relay": "Hindsight cannot reach its model relay (the gate's model-relay.sock is not serving)",
  "sandbox-egress": "its control socket is not serving, so a sandbox run goes without a network",
  "memory-gate": "the gate does not answer on its loopback port, so the head and the people's own agents cannot reach their memory",
};

/**
 * A request-only service that is not running is not broken: it starts on its first request (`lazy-services.mjs`). It is healthy when the activator, which would start it, says it is idle, and broken when
 * the activator says its last start did not work, or does not answer at all (nothing then starts it). `null` for a container this does not decide: a service that always runs, a container in another
 * state than stopped, or no word from the activator asked for (`lazy` undefined).
 *
 * @param {string} name - the compose service.
 * @param {{ state: string }} row
 * @param {Map<string, { phase: string, reason: string | null }> | null | undefined} lazy
 */
function idleVerdict(name, row, lazy) {
  if (lazy === undefined || !isLazyComposeService(name) || (row.state !== "exited" && row.state !== "created")) return null;
  const label = `vera-${name}`;
  if (lazy === null) return { name: label, status: "fail", reason: `container is ${row.state}, and the activator that starts it on a request does not answer` };
  const said = lazy.get(name);
  if (!said) return { name: label, status: "fail", reason: `container is ${row.state}, and the activator does not list it` };
  if (said.phase === "failed") return { name: label, status: "fail", reason: `container is ${row.state}: it did not start on its last request (${said.reason ?? "no reason given"})` };
  if (said.phase === "running") return null;
  return { name: label, status: "pass", reason: "stopped while idle: it starts on its first request" };
}

/** The verdicts, given what `ps` saw (`null` when compose could not be asked) and what the activator says of the request-only services (`lazy`). */
export function judgeComposeServices(tenant, seen, { clientsDir, lazy }) {
  // The door the head is reached at is there on an installation that has had its first update or was made with one, and not on an older one: a door that exists must be running,
  // and a head nobody can reach because its door is gone fails the ingress check, which asks for the head where a person does.
  const wanted = [...expectedServices(tenant, { clientsDir }), ...(seen?.has("head-switch") ? ["head-switch"] : [])];
  if (seen === null) return wanted.map((name) => ({ name: `vera-${name}`, status: "fail", reason: "docker compose could not be asked" }));
  // A warning and not a failure: an update runs this before it removes the container, and must not go back over it.
  const leftover = seen.has(RETIRED_TUNNEL_SERVICE)
    ? [{ name: `vera-${RETIRED_TUNNEL_SERVICE}`, status: "warn", reason: "a container the Cloudflare tunnel left is still there and may be a public door: docker rm -f vera-tunnel" }]
    : [];
  return leftover.concat(wanted.map((name) => {
    const row = seen.get(name);
    const label = `vera-${name}`;
    if (!row) return { name: label, status: "fail", reason: "container not created" };
    if (row.restarts) return { name: label, status: "fail", reason: `container keeps restarting (${row.restarts} restarts so far): docker logs ${label}` };
    if (row.state !== "running") return idleVerdict(name, row, lazy) ?? { name: label, status: "fail", reason: `container is ${row.state}` };
    if (row.health === "unhealthy") return { name: label, status: "fail", reason: `container health is unhealthy${UNHEALTHY_MEANS[name] ? `: ${UNHEALTHY_MEANS[name]}` : ""}` };
    return { name: label, status: "pass" };
  }));
}

/** One HTTPS GET against this machine's own port 443 with the tenant's name as SNI and Host: the certificate is the proxy's, not a system root's. */
export function localTlsProbe(domain, { host = "127.0.0.1", port = 443, path = "/health", timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    const req = request({ host, port, path, method: "GET", servername: domain, headers: { host: domain }, rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
      const issuer = res.socket.getPeerCertificate?.()?.issuer?.CN ?? null;
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, issuer, body, csp: res.headers["content-security-policy"] ?? "" }));
      res.on("error", (err) => resolve({ error: err.message }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (err) => resolve({ error: err.message }));
    req.end();
  });
}

/**
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ probeFn?: typeof localTlsProbe, publicFn: (domain: string) => Promise<{ status: string, reason?: string }>, headFn?: () => Promise<number>, privateFn?: (url: string) => Promise<number> }} deps
 */
export async function checkIngress(tenant, { probeFn = localTlsProbe, publicFn, headFn = headHealth, privateFn = httpHealth }) {
  const kind = tenant.deploy.ingress?.kind ?? "acme";
  if (kind === "none") {
    const status = await headFn();
    return status === 200 ? { status: "pass", reason: "no proxy: the head answers on 127.0.0.1:3080" } : { status: "fail", reason: `the head answered ${status || "nothing"} on 127.0.0.1:3080` };
  }
  if (kind === "private") {
    const { address, port = 80 } = tenant.deploy.ingress;
    const at = `${address.includes(":") ? `[${address}]` : address}:${port}`;
    const status = await privateFn(`http://${at}/health`);
    return status === 200 ? { status: "pass", reason: `the proxy answers on ${at} for the load balancer in front of it` } : { status: "fail", reason: `the proxy answered ${status || "nothing"} on ${at}: is ${address} an address of this machine?` };
  }
  if (kind === "internal") {
    const got = await probeFn(tenant.domain);
    if (got.error) return { status: "fail", reason: `the proxy did not answer on 127.0.0.1:443 (${got.error})` };
    return got.status === 200 ? { status: "pass", reason: `answered through the proxy's own certificate (${got.issuer ?? "unknown authority"})` } : { status: "fail", reason: `the proxy answered ${got.status}` };
  }
  const answer = await publicFn(tenant.domain);
  const acmeCa = tenant.deploy.ingress?.acmeCa;
  if (answer.status !== "fail" || !acmeCa) return answer;
  // A staging authority's certificate is one nothing trusts: the proxy is asked where it listens, and a handshake that completes says it got one.
  const got = await probeFn(tenant.domain, { host: listenAddresses(tenant.deploy.ingress)[0] ?? "127.0.0.1" });
  return got.status === 200
    ? { status: "warn", reason: `the proxy serves a certificate of ${got.issuer ?? "an unknown authority"}, asked from deploy.ingress.acmeCa (${acmeCa}), and this machine does not trust it: remove acmeCa for a real one` }
    : answer;
}

/** What a page of another name answers, its certificate checked against the system's authorities. */
async function publicPage(host, { path }) {
  try {
    const res = await fetch(`https://${host}${path}`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return { status: res.status, body: await res.text(), csp: res.headers.get("content-security-policy") ?? "" };
  } catch (err) {
    return { error: err.cause?.message ?? err.message };
  }
}

/**
 * The second name MCP Apps views are served from: it answers the sandbox page, framed by the head and nobody else, and nothing besides. A name that is
 * not served, or answers something else, is a warning and never a failure: the head works without it, and an update, which runs this, must not be rolled
 * back over a DNS record nobody has made yet.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ probeFn?: typeof localTlsProbe, publicFn?: typeof publicPage }} [deps]
 */
export async function checkAppsHost(tenant, { probeFn = localTlsProbe, publicFn = publicPage } = {}) {
  const kind = tenant.deploy.ingress?.kind ?? "acme";
  const apps = appsSandbox(tenant);
  if (!apps) return { status: "skipped", reason: "MCP Apps are off: the head has no domain name to put a second name under" };
  if (!apps.on) return { status: "skipped", reason: `MCP Apps are off: once your balancer or proxy serves ${apps.host} with a certificate, set deploy.ingress.appsHost to it` };
  // `internal` signs its own certificate, which only the proxy on this machine can be asked with.
  const ask = kind === "internal" ? probeFn : publicFn;
  const page = await ask(apps.host, { path: SANDBOX_PATH });
  const off = (why) => ({ status: "warn", reason: `${apps.host} ${why}: the views of MCP Apps will not open. ${kind === "acme" ? "Point its DNS record at this machine, as the domain's" : "Check its DNS record, certificate and route"} (docs/self-host/install.md, "The name MCP Apps are served from")` });
  if (page.error) return off(`is not served (${page.error})`);
  if (page.status !== 200) return off(`is not served (${SANDBOX_PATH} answered ${page.status})`);
  if (!page.body.includes("window.__MCP_SANDBOX_CSP_APPLIED = true")) return off("serves the wrong page");
  if (!page.csp.includes(`frame-ancestors https://${tenant.domain.replace(/\.$/, "")}`)) return off("serves a page the head may not frame");
  const other = await ask(apps.host, { path: "/" });
  if (other.status === 200) return off("serves more than the sandbox page, which must be all it answers");
  return { status: "pass", reason: `${apps.host} serves the sandbox page and nothing else` };
}

const headHealth = () => httpHealth("http://127.0.0.1:3080/health");

async function httpHealth(url) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(5000) })).status;
  } catch {
    return 0;
  }
}
