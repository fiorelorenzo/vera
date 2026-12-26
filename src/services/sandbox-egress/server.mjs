#!/usr/bin/env node
// The sandbox egress service: a proxy on a Unix socket for each person whose runs may reach the public internet (docs/develop/servers/workspace.md, "Network"). It listens on no port at all.
//
// Environment:
//   VERA_SANDBOX_SOCKETS   the directory of the sockets, absolute; `control.sock` (the workspace service asks for a person's socket there) and one `u-<id>` directory per person (required)
//   VERA_STATE_DIR         where its logs go: `<state>/sandbox-egress/logs/u-<id>.log`
//   VERA_TENANT_DIR        the served tenant: its domain and aliases are the installation's own names, which no run reaches
//   BROKER_KEY_FILE, BROKER_URL, BROKER_PORT   how the secrets broker is asked for the keys a person's sandbox holds (`src/secrets/broker-key.mjs`): the key is the service's own narrow one
//                          (`sandbox-egress.key`, compose.yml), never the broker's service key; a broker that does not answer means no key is added
import { isAbsolute, join } from "node:path";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { SANDBOX_SOCKETS_ENV } from "../../shared/sockets.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { serveControl } from "./control.mjs";
import { createSandboxEgress } from "./egress.mjs";

const dir = process.env[SANDBOX_SOCKETS_ENV];
if (!dir || !isAbsolute(dir)) {
  console.error(`sandbox-egress: ${SANDBOX_SOCKETS_ENV} must name the absolute directory of the sockets`);
  process.exit(2);
}
if (!process.env.VERA_STATE_DIR) {
  console.error("sandbox-egress: VERA_STATE_DIR is not set");
  process.exit(2);
}
const tenant = loadTenant(process.env.VERA_TENANT_DIR);
const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

// A backstop, not a plan: the proxy catches what one connection does (`guarded` in `egress-proxy.mjs`), but a failure nobody foresaw must not end the proxies of every other person.
process.on("unhandledRejection", (reason) => log(`unhandled rejection kept out of the process: ${String(reason?.stack ?? reason).split("\n").slice(0, 3).join(" | ").slice(0, 400)}`));

const egress = createSandboxEgress({
  dir,
  logDir: join(process.env.VERA_STATE_DIR, "sandbox-egress", "logs"),
  broker: createBrokerClient(),
  ownNames: [tenant.domain, ...(tenant.domainAliases ?? [])],
  registries: tenant.workspace.checks.registries,
  npmAudit: tenant.workspace.checks.npmAudit,
  log,
});
const control = await serveControl({ egress, dir });
log(`sandbox egress ready: control ${join(dir, "control.sock")}`);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    control.close();
    egress.close().finally(() => process.exit(0));
  });
}
