#!/usr/bin/env node
// The connect service (docs/develop/servers/connect.md): the one place every tenant's sign-ins with Vera's own apps end. It is part of a hosted Vera and of no
// installation at home, so it is no service of the compose file. Usage: node server.mjs --config connect.json
//
// It listens on loopback unless the file says otherwise, behind whatever terminates TLS for `publicUrl`. It logs one line per event: names and short codes,
// never an address with its query, a state, a code or a token.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { configReader } from "./config.mjs";
import { createConnect } from "./connect.mjs";
import { createFlowStore } from "./flows.mjs";

const argv = process.argv.slice(2);
const at = argv.indexOf("--config");
if (at === -1 || !argv[at + 1]) {
  console.error("usage: server.mjs --config <connect.json>");
  process.exit(2);
}
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
const config = configReader(resolve(argv[at + 1]), log);
const { keyFile, stateDir, listen, port } = config();

if (!existsSync(keyFile)) {
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
}
const key = readFileSync(keyFile, "utf8").trim();
if (key.length < 32) throw new Error(`${keyFile} holds no key of at least 32 characters`);

const server = createServer(createConnect({ config, key, store: createFlowStore(join(stateDir, "connect-flows.json")), log }));
server.listen(port, listen, () => log({ event: "listening", host: listen, port: server.address().port }));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
