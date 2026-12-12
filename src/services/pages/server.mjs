#!/usr/bin/env node
// Pages (LOR-545): saved drafts and documents with version-checked writes. A streamable-HTTP MCP
// server on 127.0.0.1 (the seven `page_*` tools). No loop, no outbound traffic.
// Usage: node server.mjs [--port 8325]
//
// Same posture as watch and skills: loopback only, bearer from a 0600 file outside the repo
// (`PAGES_TOKEN_FILE`, else the file the tenant's `PAGES_API_KEY` credential names; created on
// first start, never printed). State: `pages.json` in `ASSISTANT_STATE_DIR` (default
// `~/.local/state/assistant/pages`), 0600.
//
// The served tenant (ASSISTANT_TENANT_DIR, set by the unit) says whose each page is, and every call
// must carry the head's signed identity (audience `pages`): `../../tenant/service-access.mjs`.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { serverTokenFile } from "../../tenant/tenant-dir.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createPages } from "./pages.mjs";
import { createPageStore } from "./store.mjs";
import { createTools } from "./tools.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const PORT = Number(portArg === -1 ? process.env.PAGES_PORT ?? 8325 : argv[portArg + 1]);
const tokenFile = serverTokenFile("PAGES_API_KEY", "PAGES_TOKEN_FILE");
const stateDir = process.env.ASSISTANT_STATE_DIR ?? join(homedir(), ".local", "state", "assistant", "pages");

if (!existsSync(tokenFile)) {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
}
const token = readFileSync(tokenFile, "utf8").trim();
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

const access = serviceAccess({ aud: "pages" });
const pages = createPages({ store: createPageStore(join(stateDir, "pages.json")), access });
const tools = createTools({ pages, authorize: access.authorize });

const server = serveMcp({
  port: PORT,
  token,
  serverName: "pages",
  tools: tools.definitions,
  call: tools.call,
  status: () => pages.stats(),
  onListening: (addr) => log({ level: "info", msg: "pages MCP server listening", host: addr.address, port: addr.port }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
