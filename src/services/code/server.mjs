#!/usr/bin/env node
// Vera Code's service (docs/servers/code.md): the one holder of the trackers' tokens, the claims and the queue of delegated cards.
// Usage: node server.mjs [--port 8329]
//
// State is files under `VERA_STATE_DIR` (default `~/.local/state/vera/code`), which the installation's backup carries.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { DEFAULT_CODE_PORT, loadTenant } from "../../tenant/tenant.mjs";
import { serveCode } from "./http.mjs";
import { createLinear } from "./linear.mjs";
import { createCodeService } from "./service.mjs";

const TICK_MS = 2000;

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const port = Number(portArg === -1 ? DEFAULT_CODE_PORT : argv[portArg + 1]);
const stateDir = process.env.VERA_STATE_DIR ?? join(homedir(), ".local", "state", "vera", "code");
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
if (!process.env.VERA_TENANT_DIR) throw new Error("code: VERA_TENANT_DIR is not set");
const tenant = loadTenant(process.env.VERA_TENANT_DIR);
const trackers = new Map(
  tenant.code.installations.map(({ id, credential }) => {
    const file = resolveCredentialPath(clientsDir(), tenant, tenant.credentials[credential]);
    return [id, createLinear({ token: () => readFileSync(file, "utf8").trim() })];
  }),
);
const service = createCodeService({ stateDir, installations: tenant.code.installations, trackers, log });
let ticking = false;
setInterval(async () => {
  if (ticking) return;
  ticking = true;
  try {
    await service.tick();
  } catch (error) {
    log({ level: "error", msg: "tick failed", error: error.message });
  } finally {
    ticking = false;
  }
}, TICK_MS).unref();

const server = serveCode({ port, onListening: (addr) => log({ level: "info", msg: "code service listening", host: addr.address, port: addr.port }) });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
