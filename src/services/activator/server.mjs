#!/usr/bin/env node
// The activator service (compose.yml, `activator`): holds the address of every request-only service, starts one on its first request and stops it after an idle period
// (`activator.mjs`, `src/install/lazy-services.mjs`).
//
// Environment:
//   VERA_LAZY_TARGETS        the targets, as `service-spec.mjs` computed them from the tenant (JSON): address, backend port and containers of each service
//   VERA_LAZY_IDLE_MINUTES   how long a service may go without a request before it is stopped (default 15; 0 never stops one)
//   VERA_DOCKER_SOCKET       the lazy guard's socket, the only Docker this service reaches
import { ACTIVATOR_PORT, DEFAULT_IDLE_MINUTES, FEED_RULES } from "../../install/lazy-services.mjs";
import { createActivator } from "./activator.mjs";
import { createDockerClient } from "./docker-client.mjs";

const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
const fail = (message) => {
  console.error(`activator: ${message}`);
  process.exit(2);
};

let targets;
try {
  targets = JSON.parse(process.env.VERA_LAZY_TARGETS ?? "");
} catch {
  fail("VERA_LAZY_TARGETS is not JSON: the service was not given its targets");
}
if (!Array.isArray(targets) || targets.length === 0) fail("VERA_LAZY_TARGETS names no service");
const socketPath = process.env.VERA_DOCKER_SOCKET;
if (!socketPath) fail("VERA_DOCKER_SOCKET is not set");
const minutes = Number(process.env.VERA_LAZY_IDLE_MINUTES ?? DEFAULT_IDLE_MINUTES);
if (!Number.isFinite(minutes) || minutes < 0) fail(`VERA_LAZY_IDLE_MINUTES is ${JSON.stringify(process.env.VERA_LAZY_IDLE_MINUTES)}: a number of minutes, 0 or more`);
const idleMs = minutes * 60_000;

// A backstop, not a plan: a failure nobody foresaw must not end the address of every other service.
process.on("unhandledRejection", (reason) => log(`unhandled rejection kept out of the process: ${String(reason?.stack ?? reason).split("\n").slice(0, 3).join(" | ").slice(0, 400)}`));

const activator = createActivator({
  targets,
  docker: createDockerClient({ socketPath }),
  idleMs,
  inUseRules: FEED_RULES,
  statusPort: ACTIVATOR_PORT,
  // A look at least every half minute, and four times in an idle period when that is shorter: a service stops at most one look after it is due.
  tickMs: idleMs === 0 ? 30_000 : Math.min(30_000, Math.max(1000, idleMs / 4)),
  log,
});
await activator.start();
log(`activator ready: ${targets.map((t) => t.name).join(", ")}; idle stop after ${minutes === 0 ? "never" : `${minutes} min`}`);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    activator.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
