#!/usr/bin/env node
// The secrets broker, `secrets-broker` service: the one process that opens the value of a machine key and hands it out, as a short-lived lease, to a caller that holds a grant
// (`leases.mjs`, `http.mjs`). It runs where the Settings service runs (`features.settings`), holds the vault key and the credentials read-only, and writes only its own directory.
//
// Environment (install.env is read first, as for every entry point):
//   VERA_TENANT_DIR / VERA_TENANT   which tenant it serves (required)
//   VERA_CLIENTS_DIR                      where the credentials live (the sealed files of the keys, the credentials they point at)
//   VERA_VAULT_KEY_FILE                   the vault's key (and, beside it, `vault-keys/`, the retired ones)
//   VERA_STATE_DIR                        `<it>/broker` holds the ledger of leases and the audit chain
//   BROKER_KEY_FILE                            the service key callers present (default `<VERA_STATE_DIR>/broker.key`)
//   SANDBOX_EGRESS_KEY_FILE                    the narrow key of the sandbox egress service (default `<VERA_STATE_DIR>/sandbox-egress.key`); without one the service has no way in
//   SANDBOX_JOBS_KEY_FILE                      the key of the workspace service, which mints and ends a sandbox job's token and nothing else (default `<VERA_STATE_DIR>/sandbox-jobs.key`)
//   VERA_ASK_KEYS_DIR                          the key of each asking service (default `<VERA_STATE_DIR>/ask`), for the credentials it asks for when it uses them
//   BROKER_HOST, BROKER_PORT                   where to listen (default 127.0.0.1 and 8336); a host that is not loopback also needs BROKER_ALLOW_NON_LOOPBACK=1
// Besides leases it keeps the head's Bedrock credentials fresh when the tenant gives its bedrock provider an `aws` credential: `<VERA_STATE_DIR>/broker/bedrock` (`bedrock-credentials.mjs`).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { loadInstallEnv } from "../../tenant/install.mjs";
import { parseTenantText } from "../../tenant/tenant.mjs";
import { DEFAULT_BROKER_PORT, askKeysDirFor, brokerKeyPathFor, readBrokerKey, sandboxEgressKeyPathFor, sandboxJobsKeyPathFor } from "../../secrets/broker-key.mjs";
import { tenantDir as servedTenantDir, tenantId as servedTenantId } from "../../tenant/tenant-dir.mjs";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";
import { openAudit } from "../settings/audit.mjs";
import { createAskedCredentials } from "./asked.mjs";
import { createBroker } from "./leases.mjs";
import { createBrokerServer } from "./http.mjs";
import { openLedger } from "./ledger.mjs";
import { createReader } from "./reader.mjs";
import { createStsMinter } from "./sts.mjs";
import { createBedrockRefresher } from "./bedrock-credentials.mjs";

/** The tenant file as it is now, parsed again only when it changed: `{ tenant, config }`, `tenant` null while it does not load. */
export function tenantReader(file) {
  let seen = null;
  return async () => {
    const stat = statSync(file);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (seen?.stamp === stamp) return seen.value;
    const text = readFileSync(file, "utf8");
    let tenant = null;
    try {
      tenant = parseTenantText(text, "tenant.yaml");
    } catch {
      tenant = null;
    }
    seen = { stamp, value: { tenant, config: parseYaml(text) ?? {} } };
    return seen.value;
  };
}

/** Everything the broker is made of, for the service below and for a test that starts it in a directory of its own. */
export function openBroker({ tenantDir, stateDir, auditKeyFile = join(stateDir, "audit.key"), env = process.env, now = Date.now, fetch }) {
  const audit = openAudit({ file: join(stateDir, "audit.jsonl"), keyFile: auditKeyFile, now: () => new Date(now()) });
  const ledger = openLedger({ file: join(stateDir, "leases.json"), now });
  // `fetch` is the one call the broker makes to the outside, to AWS for the credentials of an `aws` key (`sts.mjs`): a test gives its own, and the process uses the platform's.
  return createBroker({ current: tenantReader(join(tenantDir, "tenant.yaml")), read: createReader({ env }), audit, ledger, now, mint: createStsMinter({ fetch, now }) });
}

/** `[service, key]` of each asking service that has one in `dir`, as the files are now. */
export function readAskKeys(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith(".key")).map((name) => [name.slice(0, -4), readBrokerKey(join(dir, name)) ?? ""]);
}

/** What the asking services ask, on the same tenant file, audit trail and vault as the leases. */
export const openAsked = ({ tenantDir, stateDir, auditKeyFile = join(stateDir, "audit.key"), env = process.env, now = Date.now, log }) =>
  createAskedCredentials({ current: tenantReader(join(tenantDir, "tenant.yaml")), audit: openAudit({ file: join(stateDir, "audit.jsonl"), keyFile: auditKeyFile, now: () => new Date(now()) }), env, now, log });

/** Runs only as the entry point: importing this file (a test) starts nothing. */
async function main() {
  loadInstallEnv();
  const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  const tenantDir = servedTenantDir();
  const id = servedTenantId();
  const stateRoot = process.env.VERA_STATE_DIR ?? defaultStateDir(id);
  const host = process.env.BROKER_HOST ?? "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host) && process.env.BROKER_ALLOW_NON_LOOPBACK !== "1") {
    log({ level: "error", msg: `refusing to listen on ${host}: the broker is for the host's own services` });
    process.exit(1);
  }
  const keyFile = brokerKeyPathFor();
  if (!keyFile || readBrokerKey(keyFile) === null) {
    log({ level: "error", msg: "the broker's key is missing: `veractl render` makes it", file: keyFile });
    process.exit(1);
  }
  const broker = openBroker({ tenantDir, stateDir: join(stateRoot, "broker") });
  const egressKeyFile = sandboxEgressKeyPathFor();
  const jobsKeyFile = sandboxJobsKeyPathFor();
  const askDir = askKeysDirFor();
  const asked = openAsked({ tenantDir, stateDir: join(stateRoot, "broker"), log });
  const server = createBrokerServer({ broker, asked, askKeys: () => (askDir ? readAskKeys(askDir) : []), key: () => readBrokerKey(keyFile) ?? "", egressKey: () => (egressKeyFile ? readBrokerKey(egressKeyFile) ?? "" : ""), jobsKey: () => (jobsKeyFile ? readBrokerKey(jobsKeyFile) ?? "" : ""), log });
  const port = Number(process.env.BROKER_PORT ?? DEFAULT_BROKER_PORT);
  server.listen(port, host, () => log({ level: "info", msg: `secrets broker listening on http://${host}:${server.address().port}`, tenant: id }));
  // The leases that ran out are recorded as they do, not only when someone next asks.
  const sweeping = setInterval(() => {
    try {
      broker.sweep();
      asked.flush();
    } catch (error) {
      log({ level: "warn", msg: "the sweep of ended leases failed", error: String(error.message).slice(0, 200) });
    }
  }, 15_000);
  sweeping.unref();
  // The head's Bedrock credentials, when the tenant's bedrock provider names an `aws` credential: made now and again before they end (`bedrock-credentials.mjs`), written to a directory the head mounts read-only.
  const bedrock = createBedrockRefresher({ current: tenantReader(join(tenantDir, "tenant.yaml")), read: createReader(), mint: createStsMinter(), dir: join(stateRoot, "broker", "bedrock"), log });
  const refreshBedrock = () => bedrock.tick().catch((error) => log({ level: "warn", msg: "the head's Bedrock credentials could not be refreshed", error: String(error.message).slice(0, 200) }));
  refreshBedrock();
  const refreshing = setInterval(refreshBedrock, 60_000);
  refreshing.unref();
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      clearInterval(sweeping);
      clearInterval(refreshing);
      asked.flush(true);
      server.close();
      setTimeout(() => process.exit(0), 200).unref();
    });
  }
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`broker: ${error.message}\n`);
    process.exit(1);
  });
}
