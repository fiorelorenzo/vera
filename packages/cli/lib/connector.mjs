// `assistant connector migrate-postgres --tenant <id> [--dry-run]` (LOR-834): the operator's one-time move of an installation's hand-written dbhub servers (`sh -c` scripts that write a TOML from `$DSN`)
// to the catalog's PostgreSQL connector, which a person manages from the Connectors area. The conversion itself is `packages/settings/postgres-migration.mjs` (what it reads, what it carries over and what
// it leaves, tested on a fixture of the old shape); this wraps it the way `assistant config import` is wrapped: the old credentials are read through the vault, the new tenant file and the new
// credentials are one change of the tenant's own history (so `assistant config undo` takes it back), and it is applied like any other. Nothing is printed of a value.
//
// `--dry-run` reads and converts and prints what it would do; it writes nothing. A server it cannot carry over exactly is named with its reason and left as it was; the exit code is then 1, so a script
// does not take a partial move for a whole one. The old credential FILES are never deleted: they stay under the tenant's credential directory until the operator removes them.
import { createCredentials } from "@assistant/settings/credentials.mjs";
import { migratePostgresServers } from "@assistant/settings/postgres-migration.mjs";
import { wireSettings } from "@assistant/settings/wire.mjs";
import { readFileSync } from "node:fs";
import { CliError } from "./errors.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";

const OPERATOR = (as) => ({ email: as ?? "operator@localhost", name: as ?? "operator" });

/**
 * @param {{ tenant: string, subcommand: "migrate-postgres", dryRun?: boolean, as?: string }} args
 * @param {(line: string) => void} [log]
 * @param {{ executor?: object }} [injected] a test's stand-in for the host executor
 */
export async function runConnector({ tenant: tenantId, subcommand, dryRun = false, as }, log = console.log, injected = {}) {
  if (subcommand !== "migrate-postgres") throw new CliError(`connector: unknown subcommand "${subcommand}"`, { exitCode: 2 });
  const { tenant, tenantDir } = resolveTenant(tenantId);
  const text = readFileSync(`${tenantDir}/tenant.yaml`, "utf8");
  const credentials = createCredentials();
  let result;
  try {
    result = migratePostgresServers({ text, readValue: (ref) => credentials.readValue(tenant, ref) });
  } catch (err) {
    throw new CliError(`connector migrate-postgres: ${err.message}`, { exitCode: 1 });
  }
  for (const server of result.converted) log(`${dryRun ? "would convert" : "converting"} ${server.name}: ${server.readOnly ? "read only" : "not read only (execute_sql asks first)"}${server.ssh ? ", with its SSH tunnel" : ""}; connection in ${server.ref}`);
  for (const server of result.skipped) log(`left as it is: ${server.name}: ${server.reason}`);
  if (result.converted.length === 0) {
    log(result.skipped.length === 0 ? "no hand-written dbhub server in this tenant; nothing to do" : "nothing could be converted");
    return { exitCode: result.skipped.length === 0 ? 0 : 1 };
  }
  if (result.retiredRefs.length > 0) log(`${dryRun ? "would drop" : "dropping"} from the tenant file the credentials no server uses any more: ${result.retiredRefs.join(", ")} (their files stay in the credential directory)`);
  if (dryRun) {
    log("[dry-run] nothing was written");
    return { exitCode: result.skipped.length === 0 ? 0 : 1 };
  }

  const wired = await wireSettings({ tenant, tenantDir, can: () => true, executor: injected.executor });
  const { settings, jobs } = wired;
  let change;
  try {
    change = await settings.change(OPERATOR(as), { afterText: result.afterText, credentials: result.credentials, note: "Moves the hand-written database servers to the catalog's PostgreSQL connector" }, { trusted: true });
  } catch (err) {
    throw new CliError(`connector migrate-postgres: ${err.message}${err.problems?.length ? `\n${err.problems.map((p) => `  ${p.path ? `${p.path}: ` : ""}${p.message}`).join("\n")}` : ""}`, { exitCode: 1 });
  }
  if (change.unchanged) {
    log("nothing changed");
    return { exitCode: 0 };
  }
  log(`moved: ${change.commit?.slice(0, 10)} (applying as "${change.restart}"; \`assistant config undo --tenant ${tenantId} --commit ${change.commit?.slice(0, 10)}\` takes it back)`);
  await jobs.idle();
  const job = jobs.get(change.job.id);
  for (const step of job.steps) log(`  ${step.status.padEnd(7)} ${step.label}`);
  log(job.message);
  return { exitCode: job.status === "failed" || result.skipped.length > 0 ? 1 : 0 };
}

