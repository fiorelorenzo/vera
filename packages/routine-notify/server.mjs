#!/usr/bin/env node
// Polls the head's scheduled chats and tells the owner what they did, on his phone (LOR-552).
// Usage: node server.mjs --tenant <id>
//
// Not a server: no port, nothing to authenticate to. It reads the loopback Mongo and posts
// through the inbox route with the sender tokens every other host-side poster already uses.
// It runs one pass per inbox user (`passes.mjs`): own state file, own schedules, own sender and devices.
// `ROUTINE_NOTIFY_USER_ID`, when set, restricts it to that one user, who must match an `inbox.senders` entry.
import { homedir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "@assistant/core/chat-strings.mjs";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { tenantDirFor } from "@assistant/core/install.mjs";
import { createMongo } from "@assistant/skills/mongo.mjs";
import { resolvePasses, sendFor } from "./passes.mjs";
import { createStore } from "./store.mjs";
import { tick } from "./tick.mjs";

const POLL_MS = Number(process.env.ROUTINE_NOTIFY_POLL_MS ?? 60_000);

const argv = process.argv.slice(2);
const tenantId = argv[argv.indexOf("--tenant") + 1] ?? process.env.ASSISTANT_TENANT;
if (!tenantId || tenantId.startsWith("--")) {
  console.error("usage: server.mjs --tenant <id>");
  process.exit(2);
}

const tenant = loadTenant(tenantDirFor(tenantId));
const stateDir = process.env.ASSISTANT_STATE_DIR ?? join(homedir(), ".local", "state", "assistant", tenantId);
let resolved;
try {
  resolved = resolvePasses({ tenant, stateDir, userId: process.env.ROUTINE_NOTIFY_USER_ID || null });
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

// Imported late: `librechat-say.mjs` reads LIBRECHAT_INBOX_URL and the push file at import time.
const { say } = await import("@assistant/dispatch-mcp/librechat-say.mjs");
const mongo = createMongo();
const strings = chatStrings(tenant.locale.default).routine;
const passes = resolved.map((pass) => ({
  ...pass,
  store: createStore({ mongo, ownerUserId: pass.ownerUserId }),
  send: sendFor({ say, strings, tenant, userId: pass.ownerUserId }),
  memory: {},
}));

let stopping = false;
async function loop() {
  while (!stopping) {
    // A pass that fails (a user whose sender is down) must not stop the others.
    for (const pass of passes) {
      try {
        await tick({ store: pass.store, send: pass.send, statePath: pass.statePath, log, memory: pass.memory, strings });
      } catch (error) {
        log({ level: "error", msg: "poll failed", ...(passes.length > 1 ? { user: pass.ownerUserId } : {}), error: String(error?.message ?? error) });
      }
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    stopping = true;
    await mongo.close();
    process.exit(0);
  });
}
log({ level: "info", msg: "watching scheduled chats", pollMs: POLL_MS, ...(passes.length > 1 ? { users: passes.length } : {}) });
await loop();
