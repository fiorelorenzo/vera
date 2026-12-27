#!/usr/bin/env node
// Pages: saved drafts and documents with version-checked writes. A streamable-HTTP MCP
// server on 127.0.0.1 (the seven `page_*` tools). No loop, no outbound traffic.
// Usage: node server.mjs [--port 8325]
//
// Same posture as watch and skills: loopback only, bearer from a 0600 file outside the repo
// (`PAGES_TOKEN_FILE`, else the file the tenant's `PAGES_API_KEY` credential names; created on
// first start, never printed). State: `pages.json` in `VERA_STATE_DIR` (default
// `~/.local/state/vera/pages`), 0600.
//
// The served tenant (VERA_TENANT_DIR, set by the unit) says whose each page is, and every call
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
import { pagesExporters } from "./export.mjs";
import { createTools } from "./tools.mjs";
import { adoptUnowned, pagesUnowned } from "../../erasure/unowned.mjs";
import { createErasureRoute, outcome } from "../../erasure/route.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { tenantDir } from "../../tenant/tenant-dir.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const PORT = Number(portArg === -1 ? process.env.PAGES_PORT ?? 8325 : argv[portArg + 1]);
const tokenFile = serverTokenFile("PAGES_API_KEY", "PAGES_TOKEN_FILE");
const stateDir = process.env.VERA_STATE_DIR ?? join(homedir(), ".local", "state", "vera", "pages");

if (!existsSync(tokenFile)) {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
}
const token = readFileSync(tokenFile, "utf8").trim();
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

const access = serviceAccess({ aud: "pages" });
/** The tenant file as it is now (who the owner is), or null while it does not load. */
const currentTenant = () => {
  try {
    return loadTenant(tenantDir());
  } catch {
    return null;
  }
};
// Before the store is read: what an earlier release left naming nobody is the owner's from here (`../../erasure/unowned.mjs`).
adoptUnowned({ tenant: currentTenant(), log: (line) => log({ level: "info", msg: line }), passes: [["pages", (owner) => pagesUnowned(join(stateDir, "pages.json"), owner)]] });
const pageStore = createPageStore(join(stateDir, "pages.json"));
const pages = createPages({ store: pageStore, access });
const tools = createTools({ pages, authorize: access.authorize });
const server = serveMcp({
  port: PORT,
  token,
  serverName: "pages",
  probes: ["page_list"],
  tools: tools.definitions,
  call: tools.call,
  erase: createErasureRoute({ tenant: currentTenant, log, erase: async ({ userId }) => ({ pages: outcome(await pages.erase(userId)) }), remaining: ({ userId }) => ({ pages: pages.countOf(userId) }), exporters: pagesExporters({ store: pageStore }) }),
  status: () => pages.stats(),
  onListening: (addr) => log({ level: "info", msg: "pages MCP server listening", host: addr.address, port: addr.port }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
