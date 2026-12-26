#!/usr/bin/env node
// Polls the head's scheduled chats and tells the owner what they did, on his phone.
// Usage: node server.mjs --tenant <id>
//
// Not a server: no port, nothing to authenticate to. It reads the loopback Mongo and posts
// through the inbox route with the sender tokens every other host-side poster already uses.
// It runs one pass per inbox user (`passes.mjs`): own state file, own schedules, own sender and devices.
// `ROUTINE_NOTIFY_USER_ID`, when set, restricts it to that one user, who must match an `inbox.senders` entry.
import { homedir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { tenantDirFor } from "../../tenant/install.mjs";
import { createMongo } from "../skills/mongo.mjs";
import { ObjectId } from "mongodb";
import { forgetGone, resolvePasses, sendFor } from "./passes.mjs";
import { createStore } from "./store.mjs";
import { tick } from "./tick.mjs";

const POLL_MS = Number(process.env.ROUTINE_NOTIFY_POLL_MS ?? 60_000);

const argv = process.argv.slice(2);
const tenantId = argv[argv.indexOf("--tenant") + 1] ?? process.env.VERA_TENANT;
if (!tenantId || tenantId.startsWith("--")) {
  console.error("usage: server.mjs --tenant <id>");
  process.exit(2);
}

const tenant = loadTenant(tenantDirFor(tenantId));
const stateDir = process.env.VERA_STATE_DIR ?? join(homedir(), ".local", "state", "vera", tenantId);
let resolved;
try {
  resolved = resolvePasses({ tenant, stateDir, userId: process.env.ROUTINE_NOTIFY_USER_ID || null });
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

// Imported late: `librechat-say.mjs` reads LIBRECHAT_INBOX_URL and the push file at import time.
const { say } = await import("../notify/librechat-say.mjs");
const mongo = createMongo({ tenantId: tenant.id });
const strings = chatStrings(tenant.locale.default).routine;
const words = notificationsIn(tenant.locale.default);
const passes = resolved.map((pass) => ({
  ...pass,
  store: createStore({ mongo, ownerUserId: pass.ownerUserId }),
  send: sendFor({ say, strings, tenant, userId: pass.ownerUserId, log }),
  memory: {},
}));

/** Which of these account ids the head still has. */
const exists = async (ids) =>
  (await (await mongo.db()).collection("users").find({ _id: { $in: ids.filter((id) => /^[0-9a-f]{24}$/.test(id)).map((id) => new ObjectId(id)) } }, { projection: { _id: 1 } }).toArray()).map((user) => String(user._id));

let stopping = false;
async function loop() {
  while (!stopping) {
    const gone = await forgetGone({ stateDir, passes, exists }).catch((error) => {
      log({ level: "error", msg: "the state of gone accounts was not removed", error: String(error?.message ?? error) });
      return new Set();
    });
    // A pass that fails (a user whose sender is down) must not stop the others.
    for (const pass of passes.filter((each) => !gone.has(each.ownerUserId))) {
      try {
        await tick({ store: pass.store, send: pass.send, statePath: pass.statePath, log, memory: pass.memory, strings, words });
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
