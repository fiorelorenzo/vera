#!/usr/bin/env node
// The artifacts service: the one writer of the box's artifacts directory, with an HTTP API and
// an MCP endpoint over it (docs/develop/servers/artifacts.md). Loopback only.
// Usage: node server.mjs [--port 8327]
//
// Environment (the unit sets all of them from the tenant file):
//   ARTIFACTS_PORT            default 8327
//   ARTIFACTS_DIR             the store, absolute (default: the tenant's artifacts directory, `artifactsDirFor`)
//   ARTIFACTS_TOKEN_FILE      the bearer key, 0600, created on first start when missing, never printed
//                             (default: the file the tenant's ARTIFACTS_API_KEY credential names)
//   ARTIFACTS_BASE_URL        where the head serves an artifact, https://<domain>/artifacts
//   ARTIFACTS_OPERATOR_TOKEN_FILE  the operator key (`ARTIFACTS_OPERATOR_KEY`), 0600, created on first start when missing,
//                             never printed (default: `artifacts-operator.token` beside the bearer key's file). It is not a
//                             declared tenant credential, so `render` never copies it into the head's environment. A bearer-only
//                             call that presents it acts as the installation's owner (docs/develop/servers/artifacts.md). A read-only
//                             credentials mount (compose) that lacks the file leaves the operator key off.
//   ARTIFACTS_RETENTION_DAYS  default 14: the age the hourly sweep deletes at
//   ARTIFACTS_MAX_BYTES       the most one request or one artifact may carry, default 33554432
//
// The served tenant (VERA_TENANT_DIR, set by the unit) says whose each artifact is, and every
// call must carry the head's signed identity (audience `artifacts`): `../../tenant/service-access.mjs`.
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { ARTIFACTS_CREDENTIAL, loadTenant } from "../../tenant/tenant.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { artifactsDirFor } from "../../tenant/artifacts-dir.mjs";
import { serverTokenFile, tenantDir } from "../../tenant/tenant-dir.mjs";
import { createArtifactsServer } from "./http.mjs";
import { createArtifactStore } from "./store.mjs";
import { createQuestionRecords } from "./records.mjs";
import { gateBroker } from "../escalation/gate-store.mjs";
import { createChromeThumbnailer } from "./thumbnail.mjs";
import { adoptUnowned, artifactsUnowned } from "../../erasure/unowned.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { createErasureRoute, outcome } from "../../erasure/route.mjs";
import { artifactsExporters } from "./export.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const PORT = Number(portArg === -1 ? process.env.ARTIFACTS_PORT ?? 8327 : argv[portArg + 1]);
const dir = process.env.ARTIFACTS_DIR ?? artifactsDirFor(loadTenant(tenantDir()));

/** The language of the preview a publish draws. A process started with its store and keys alone, and no tenant to read, speaks English. */
function tenantLocale() {
  try {
    return loadTenant(tenantDir()).locale.default;
  } catch {
    return "en";
  }
}
if (!isAbsolute(dir)) throw new Error(`ARTIFACTS_DIR must be absolute, got ${dir}`);
const tokenFile = serverTokenFile(ARTIFACTS_CREDENTIAL, "ARTIFACTS_TOKEN_FILE");
const retentionDays = Number(process.env.ARTIFACTS_RETENTION_DAYS ?? 14);
const maxBytes = Number(process.env.ARTIFACTS_MAX_BYTES ?? 32 * 1024 * 1024);
const SWEEP_EVERY_MS = 60 * 60 * 1000;

if (!existsSync(tokenFile)) {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
}
// Only when the mode is wrong: a token file on a read-only mount (the compose profile's credentials) is already right and cannot be changed.
if ((statSync(tokenFile).mode & 0o777) !== 0o600) chmodSync(tokenFile, 0o600);
mkdirSync(dir, { recursive: true });

// The operator key (`ARTIFACTS_OPERATOR_KEY`): a second bearer for the tools of the box's operator, created like the first. It is
// not in the tenant's `credentials`, so nothing renders it into the head's environment: the head holds only the first key.
const operatorFile = process.env.ARTIFACTS_OPERATOR_TOKEN_FILE ?? join(dirname(tokenFile), "artifacts-operator.token");
try {
  if (!existsSync(operatorFile)) {
    mkdirSync(dirname(operatorFile), { recursive: true, mode: 0o700 });
    writeFileSync(operatorFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  }
  if ((statSync(operatorFile).mode & 0o777) !== 0o600) chmodSync(operatorFile, 0o600);
} catch (error) {
  // A read-only credentials mount (the compose profile's) that lacks the file: the operator key stays off.
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), level: "warn", msg: "no operator key", file: operatorFile, error: String(error?.message ?? error) })}\n`);
}

const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
/** Read per request: a key file that is replaced takes effect without a restart. A short or missing file is no key. */
const readKey = (file) => {
  if (!file) return null;
  try {
    const key = readFileSync(file, "utf8").trim();
    return key.length >= 32 ? key : null;
  } catch {
    return null;
  }
};
const key = () => readKey(tokenFile);
const operatorKey = () => readKey(operatorFile);

const access = serviceAccess({ aud: "artifacts" });
const records = createQuestionRecords({ gates: gateBroker, log: (e) => log({ level: "error", msg: "the question record was not written", error: String(e?.message ?? e) }) });
const store = createArtifactStore({ dir, retentionDays, maxBytes, thumbnail: createChromeThumbnailer(), access, records });
/** The tenant file as it is now (who the owner is), or null while it does not load. */
const currentTenant = () => {
  try {
    return loadTenant(tenantDir());
  } catch {
    return null;
  }
};
// Before the first request: what an earlier release left naming nobody is the owner's from here (`../../erasure/unowned.mjs`).
adoptUnowned({ tenant: currentTenant(), log: (line) => log({ level: "info", msg: line }), passes: [["artifacts", (owner) => artifactsUnowned(dir, owner)]] });
const erase = createErasureRoute({
  tenant: currentTenant,
  log,
  erase: async ({ userId }) => {
    const done = await store.erase(userId, ownerUserIdOf(currentTenant()));
    return { artifacts: outcome(done.removed + done.unnamed, done.passedOn) };
  },
  remaining: async ({ userId }) => ({ artifacts: await store.countOf(userId) }),
  exporters: artifactsExporters({ store }),
});
const server = createArtifactsServer({ store, key, operatorKey, maxBytes, retentionDays, baseUrl: process.env.ARTIFACTS_BASE_URL ?? "", access, strings: chatStrings(tenantLocale()).artifact, erase });

const sweep = () => store.sweep().then((r) => r.removed.length && log({ level: "info", msg: "swept", removed: r.removed }), (e) => log({ level: "error", msg: "sweep failed", error: String(e?.message ?? e) }));
const timer = setInterval(sweep, SWEEP_EVERY_MS);
timer.unref();
server.listen(PORT, "127.0.0.1", () => {
  log({ level: "info", msg: "artifacts service listening", host: "127.0.0.1", port: server.address().port, dir });
  sweep();
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    clearInterval(timer);
    setTimeout(() => process.exit(0), 200).unref();
  });
}
