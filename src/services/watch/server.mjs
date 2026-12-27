#!/usr/bin/env node
// Watch a URL or a price and alert once per change. A streamable-HTTP MCP server on
// 127.0.0.1 (the six `watch_*` tools) plus the loop that runs the checks.
// Usage: node server.mjs [--port 8324] --tenant <id>
// `--tenant` (or VERA_TENANT) names the tenant: its `locale` picks the language the alerts are written in and its
// `access` says whose each watch is.
//
// Same posture as websearch and skills: loopback only, bearer from a 0600 file outside the repo
// (`WATCH_TOKEN_FILE`, else the file the tenant's `WATCH_API_KEY` credential names; created on
// first start, never printed). Alerts go through the inbox push route with `librechat-say.mjs`; a
// refused send is kept on the watch and retried on the next pass. State: `watch.json` in
// `VERA_STATE_DIR` (default `~/.local/state/vera/watch`), 0600.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { serverTokenFile } from "../../tenant/tenant-dir.mjs";
import { tenantDirFor } from "../../tenant/install.mjs";
import { createAuthorizer } from "../../secrets/identity-service.mjs";
import { adoptUnowned, watchesUnowned } from "../../erasure/unowned.mjs";
import { ownsRecord, stampOf } from "../../tenant/scope.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createEngine } from "./engine.mjs";
import { fetchPage } from "./fetch-page.mjs";
import { createWatchStore } from "./store.mjs";
import { watchExporters } from "./export.mjs";
import { createTools } from "./tools.mjs";
import { createErasureRoute, outcome } from "../../erasure/route.mjs";
import { erasedSet } from "../../erasure/erased.mjs";
import { readDerivationKey } from "../../secrets/identity-service.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const PORT = Number(portArg === -1 ? process.env.WATCH_PORT ?? 8324 : argv[portArg + 1]);
const tenantArg = argv.indexOf("--tenant");
const tenantId = tenantArg === -1 ? process.env.VERA_TENANT : argv[tenantArg + 1];
if (!tenantId || tenantId.startsWith("--")) {
  console.error("usage: server.mjs [--port 8324] --tenant <id>");
  process.exit(2);
}
const tenantLocale = loadTenant(tenantDirFor(tenantId)).locale.default;
const strings = chatStrings(tenantLocale).watch;
const TICK_MS = Number(process.env.WATCH_TICK_MS ?? 30_000);
const tokenFile = serverTokenFile("WATCH_API_KEY", "WATCH_TOKEN_FILE");
const stateDir = process.env.VERA_STATE_DIR ?? join(homedir(), ".local", "state", "vera", "watch");

if (!existsSync(tokenFile)) {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
}
const token = readFileSync(tokenFile, "utf8").trim();
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

// Imported late: `librechat-say.mjs` reads LIBRECHAT_INBOX_URL and the push file at import time.
const { say } = await import("../notify/librechat-say.mjs");
// The tenant the identity checks read: afresh each time (an access change shows without a restart), the last good one when
// the file cannot be read.
let lastTenant = null;
function currentTenant() {
  try {
    lastTenant = loadTenant(tenantDirFor(tenantId));
  } catch {
    /* keep the last tenant that loaded */
  }
  return lastTenant;
}
const authorize = (headers) => createAuthorizer({ tenant: currentTenant, tenantId, aud: "watch" })(headers);

// The watches of erased people are never checked or alerted again (`../../erasure/erased.mjs`).
const erased = erasedSet({ file: join(stateDir, "erased-accounts.json"), key: () => readDerivationKey(tenantId) });
// Before the store is read: what an earlier release left naming nobody is the owner's from here (`../../erasure/unowned.mjs`).
adoptUnowned({ tenant: currentTenant(), log: (line) => log({ level: "info", msg: line }), passes: [["watches", (owner) => watchesUnowned(join(stateDir, "watch.json"), owner)]] });
const watches = createWatchStore(join(stateDir, "watch.json"));
const engine = createEngine({
  gone: (userId) => erased.has(userId),
  store: watches,
  fetchPage,
  // An alert goes to the user who made the watch (`userId`), through that user's own inbox sender and devices.
  alert: ({ title, body, notification, userId }) => say({ text: `${title}: ${body}`, from: strings.from, userId, notification }, { tenant: currentTenant() }),
  access: { owns: (watch, caller) => ownsRecord(caller, watch.userId), stamp: stampOf },
  log,
  strings,
  words: notificationsIn(tenantLocale),
});
const tools = createTools({ engine, authorize });

const server = serveMcp({
  port: PORT,
  token,
  serverName: "watch",
  probes: ["watch_list"],
  tools: tools.definitions,
  call: tools.call,
  erase: createErasureRoute({ tenant: currentTenant, tenantId, log, erased, erase: async ({ userId }) => ({ watches: outcome(engine.erase(userId)) }), remaining: ({ userId }) => ({ watches: engine.countOf(userId) }), exporters: watchExporters({ store: watches }) }),
  status: () => ({ watches: engine.list().map((w) => ({ id: w.id, status: w.status, failures: w.failures, nextCheckAt: w.nextCheckAt, pending: w.pending.length })) }),
  onListening: (addr) => log({ level: "info", msg: "watch MCP server listening", host: addr.address, port: addr.port }),
});

let stopping = false;
(async () => {
  while (!stopping) {
    try {
      await engine.tick();
    } catch (error) {
      log({ level: "error", msg: "pass failed", error: String(error?.message ?? error) });
    }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
})();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopping = true;
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
