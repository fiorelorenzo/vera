// The services that only answer requests (LOR-1399): they start on their first request and stop after an idle period, instead of holding memory all day.
//
// Each keeps the loopback address its clients already use (the head, the tenant file's server URLs, the CLI). That address belongs to the activator now (`src/services/activator`),
// a small service that is always on: it accepts the connection, starts the container through the lazy guard (`docker-guard.mjs`, `DOCKER_GUARD_MODE=lazy`), and
// hands the connection to the service, which listens on a backend port of its own on the same loopback. This table is the one place that says which services those are, which containers
// each one needs and on which backend port it listens; `service-spec.mjs`, the guard's compose entry, `veractl doctor` and the installation's check all read it.
import { request } from "node:http";

/** Where the activator answers `GET /status`, on the host's loopback: what `doctor` and the installation's check ask to tell a service that is idle from one that failed to start. */
export const ACTIVATOR_PORT = 8340;

/** How long a service may go without a request before it is stopped, when `VERA_LAZY_IDLE_MINUTES` does not say. `0` never stops one. */
export const DEFAULT_IDLE_MINUTES = 15;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One row per service that starts on request. `port` is the key of `values.ports` the clients use (the activator listens there); `backend` is the loopback port the service itself listens on
 * (fixed, so that nothing a tenant sets for a client address can collide with it); `group` is the compose services that are started for a request, in start order, the service last:
 * the workspace needs its way out (`sandbox-egress`) and its Docker guard up before it can run anything, and they idle out with it. `wakeEveryMs` is for a service whose own timer does work
 * nobody asks for: the artifacts service removes expired artifacts when it starts and every hour after, so it is woken once a day to do the sweep.
 *
 * `passive` names request paths that only watch the service (`activator.mjs`, "Passive requests"): a page keeps the live browser's activity feed open for as long as it is visible, panel or not, so counting it
 * as use kept `browser-live` running for as long as a tab was open (LOR-1406). Such a request never starts the service nor extends its idle period; `inUse` names the test of the feed's own events that
 * does (`FEED_RULES`).
 *
 * @type {Record<string, { port: string, backend: number, group: string[], wakeEveryMs?: number, passive?: { path: string, inUse?: string }[] }>}
 */
export const LAZY_SERVICES = {
  pages: { port: "pages", backend: 8341, group: ["pages"] },
  artifacts: { port: "artifacts", backend: 8342, group: ["artifacts"], wakeEveryMs: DAY_MS },
  websearch: { port: "websearch", backend: 8343, group: ["websearch"] },
  "browser-live": { port: "live", backend: 8344, group: ["browser-live"], passive: [{ path: "/live/activity", inUse: "browser-activity" }] },
  workspace: { port: "workspace", backend: 8345, group: ["sandbox-egress", "docker-guard-sandbox", "workspace"] },
};

/** How recently a running profile's tabs must have changed for the activity feed to say it is being driven: the page's own window (`BROWSER_BUSY_MS`) with room for a slow tool call. */
export const FEED_BUSY_MS = 60_000;

/**
 * The tests of a passive feed's events (`passive[].inUse`). The live browser's `activity` event is `{ at, profiles: [{ running, handoff, changedAt, ... }] }`: a browser is in use while a person holds
 * a running profile's screen, or a running profile's tabs changed within `FEED_BUSY_MS` (an agent or a worker is driving it). A profile that merely runs, untouched, is not use.
 *
 * @type {Record<string, (event: any) => boolean>}
 */
export const FEED_RULES = {
  "browser-activity": (event) => {
    const at = Number(event?.at);
    return (Array.isArray(event?.profiles) ? event.profiles : []).some(
      (profile) => profile?.running === true && (profile.handoff === true || (Number.isFinite(at) && Number.isFinite(profile.changedAt) && at - profile.changedAt < FEED_BUSY_MS)),
    );
  },
};

/** The compose services that are the activator itself and its guard: always on, and only in a release that has request-only services (an update to or from one that has none removes them). */
export const ACTIVATOR_SERVICES = ["activator", "docker-guard-lazy"];

/** The ports the activator itself and the request-only services' backends listen on: no client address may be one of them. */
export const RESERVED_PORTS = [ACTIVATOR_PORT, ...Object.values(LAZY_SERVICES).map((row) => row.backend)];

/** The compose services the activator starts and stops: every member of every group. */
export const LAZY_COMPOSE_SERVICES = [...new Set(Object.values(LAZY_SERVICES).flatMap((row) => row.group))];

/** The container name of a compose service of this project (`container_name` in compose.yml). */
export const containerOf = (service) => `vera-${service}`;

/** The containers the lazy guard lets the activator start and stop, and no others. */
export const LAZY_CONTAINERS = LAZY_COMPOSE_SERVICES.map(containerOf);

/** The port a lazy service itself listens on, which is not the address its clients use. */
export const backendPortOf = (name) => LAZY_SERVICES[name].backend;

/** `true` for a compose service the activator starts on request (`doctor` and the installation's check treat it being stopped, while idle, as healthy). */
export const isLazyComposeService = (service) => LAZY_COMPOSE_SERVICES.includes(service);

/**
 * The targets of the activator for a tenant: one for each lazy service the tenant runs.
 *
 * @param {{ ports: Record<string, number> }} values - `serviceValues` of the tenant.
 * @param {string[]} enabled - the compose services the tenant runs (`enabledServices`).
 * @returns {{ name: string, port: number, backendPort: number, services: string[], containers: string[], wakeEveryMs?: number, passive?: { path: string, inUse?: string }[] }[]}
 */
export function lazyTargets(values, enabled) {
  const wanted = Object.entries(LAZY_SERVICES).filter(([name]) => enabled.includes(name));
  const taken = new Map();
  for (const [name, row] of wanted) {
    const port = values.ports[row.port];
    if (RESERVED_PORTS.includes(port)) throw new Error(`${name}: port ${port} is the activator's or the backend of a request-only service (${RESERVED_PORTS[0]} to ${RESERVED_PORTS.at(-1)}): give the service another port`);
    if (taken.has(port)) throw new Error(`${name} and ${taken.get(port)} are both on port ${port}: the activator holds one address for each`);
    taken.set(port, name);
  }
  return wanted
    .map(([name, row]) => ({ name, port: values.ports[row.port], backendPort: row.backend, services: row.group, containers: row.group.map(containerOf), ...(row.wakeEveryMs ? { wakeEveryMs: row.wakeEveryMs } : {}), ...(row.passive ? { passive: row.passive } : {}) }));
}

/**
 * What the activator says of each compose service it looks after, as `{ phase, reason }`: `stopped` (idle, or never asked for), `starting`, `running`, or `failed` (the last attempt to start
 * it on a request did not work; `reason` says why). `null` when the activator did not answer.
 *
 * @param {{ port?: number, host?: string, timeoutMs?: number }} [options]
 * @returns {Promise<Map<string, { phase: string, reason: string | null }> | null>}
 */
export function readActivatorStatus({ port = ACTIVATOR_PORT, host = "127.0.0.1", timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const req = request({ host, port, path: "/status", method: "GET", timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) return resolve(null);
          const { targets } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const seen = new Map();
          for (const target of targets) for (const service of target.services) seen.set(service, { phase: target.phase, reason: target.reason ?? null });
          resolve(seen);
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
