#!/usr/bin/env node
// Vera Code's service (docs/servers/code.md): the one holder of the trackers' tokens, the claims and the queue of delegated cards.
// Usage: node server.mjs [--port 8329]
//
// State is files under `VERA_STATE_DIR` (default `~/.local/state/vera/code`), which the installation's backup carries.
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CODE_PORT } from "../../tenant/tenant.mjs";
import { serveCode } from "./http.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const port = Number(portArg === -1 ? DEFAULT_CODE_PORT : argv[portArg + 1]);
const stateDir = process.env.VERA_STATE_DIR ?? join(homedir(), ".local", "state", "vera", "code");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

const server = serveCode({ port, onListening: (addr) => log({ level: "info", msg: "code service listening", host: addr.address, port: addr.port }) });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
