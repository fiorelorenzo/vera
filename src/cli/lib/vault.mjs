// `veractl vault status|rekey|drop-old-keys --tenant <id>`: what the installation's vault holds, and changing the keys it is sealed with.
//
//   status                 every secret the installation holds (the index of `src/secrets/secret-index.mjs`), how each is sealed (the envelope's version and the key it names, or
//                          "plain" for a value held as it was put there, or "container" for what a hosted container keeps itself), the tenant's key and the earlier ones. Reads; changes nothing.
//   rekey [--drop-old]     a new key of the tenant, then every sealed value moved to it (the files, the index, the sign-ins in the database). The earlier key stays unless
//                          `--drop-old` and every value was moved. Stopped half way (a crash, a full disk, a value that does not open), running it again finishes the same rotation.
//   rekey --wrapping       a new wrapping key, and every tenant's key wrapped again under it. No value changes. The earlier wrapping key stays until `drop-old-keys`.
//   drop-old-keys          removes the earlier keys, when no value and not the index needs one (refuses, naming what does, when one does).
//
// Safe beside the running services: each value and each key record is replaced atomically, a value opens with whichever of the keys it names, and a file a service wrote
// meanwhile is left for the next run.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnvFile } from "../../install/install.mjs";
import { backupRunning } from "../../install/update/state.mjs";
import { canonical, openSecretIndex } from "../../secrets/secret-index.mjs";
import { dropRetiredKeys, rekey, vaultStatus } from "../../secrets/secret-rekey.mjs";
import { rotateWrappingKey } from "../../secrets/tenant-keys.mjs";
import { resealSignIns } from "../../services/settings/github-accounts.mjs";
import { censusOf, indexFileFor, secretRoots, settingsDirOf } from "../../services/settings/secret-census.mjs";
import { createMongo } from "../../services/skills/mongo.mjs";
import { CliError } from "./errors.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";

const USAGE = "usage: veractl vault status --tenant <id> [--json]\n       veractl vault rekey --tenant <id> [--drop-old | --wrapping] [--json]\n       veractl vault drop-old-keys --tenant <id>";

function parse(argv) {
  const [sub, ...rest] = argv;
  if (sub !== "status" && sub !== "rekey" && sub !== "drop-old-keys") throw new CliError(`vault: unknown subcommand "${sub ?? ""}".\n${USAGE}`, { exitCode: 2 });
  const flags = { sub, tenant: undefined, json: false, dropOld: false, wrapping: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--tenant") flags.tenant = rest[++i];
    else if (arg === "--json") flags.json = true;
    else if (arg === "--drop-old" && sub === "rekey") flags.dropOld = true;
    else if (arg === "--wrapping" && sub === "rekey") flags.wrapping = true;
    else throw new CliError(`vault ${sub}: unexpected argument "${arg}".\n${USAGE}`, { exitCode: 2 });
  }
  if (!flags.tenant) throw new CliError(`vault ${sub}: --tenant <id> is required.\n${USAGE}`, { exitCode: 2 });
  if (flags.wrapping && flags.dropOld) throw new CliError(`vault rekey: --wrapping changes no value's key, so it takes no --drop-old.\n${USAGE}`, { exitCode: 2 });
  return flags;
}

/**
 * Moves the sign-ins kept in the head's database, whatever the tenant file configures today: the documents of a sign-in that was taken out stay, and their key must not
 * be dropped under them. A database that does not answer is a failure, not a value left behind unsaid. A state directory that names no database (not an installation)
 * has none.
 */
function signInMover(tenant, env, stateDir, database) {
  const composeEnv = join(stateDir, "compose.env");
  const uri = existsSync(composeEnv) ? parseEnvFile(readFileSync(composeEnv, "utf8")).VERA_DB_URI : env.VERA_MONGO_URI;
  if (!uri) return undefined;
  return async () => {
    let mongo;
    try {
      mongo = database({ uri, tenantId: tenant.id });
      return await resealSignIns({ db: await mongo.db(), tenantId: tenant.id, env });
    } catch (error) {
      return { moved: 0, failed: [{ id: "the GitHub sign-ins in the database", error: error.message }] };
    } finally {
      await mongo?.close?.();
    }
  };
}

const describe = (row) => (row.scheme === "vault" ? `key ${row.kid}` : row.scheme);

/**
 * @param {string[]} argv the arguments after `vault`
 * @param {{ out?: (line: string) => void, env?: NodeJS.ProcessEnv, database?: typeof createMongo }} [io] `database` opens the head's database.
 * @returns {Promise<number>} the exit code
 */
export async function runVaultCommand(argv, { out = console.log, env = process.env, database = createMongo } = {}) {
  const flags = parse(argv);
  const { tenant } = resolveTenant(flags.tenant);
  const settingsDir = settingsDirOf(tenant.id, env);
  const roots = secretRoots({ tenant, env, settingsDir });
  const records = canonical(tenant.id, censusOf({ tenant, roots })).entries;
  const index = openSecretIndex({ file: indexFileFor(settingsDir), tenantId: tenant.id, env });

  if (flags.sub === "status") {
    const status = vaultStatus({ tenantId: tenant.id, records, roots, env, index });
    if (flags.json) out(JSON.stringify(status, null, 2));
    else {
      const key = status.wrappedBy ? `tenant key ${status.active}, wrapped by ${status.wrappedBy}` : `no tenant key yet, installation key ${status.active ?? "none"}`;
      out(`vault of ${tenant.id}: ${status.counts.total} secrets; ${key}${status.retired.length ? `; earlier keys ${status.retired.join(", ")}` : ""}`);
      if (status.destroyed) out(`the tenant's key was destroyed on ${status.destroyed}: what it sealed cannot be read`);
      if (status.rekeyUnderWay) out(`a rekey is under way (${status.rekeyUnderWay.from} to ${status.rekeyUnderWay.to}): run \`veractl vault rekey --tenant ${tenant.id}\` to finish it`);
      for (const row of status.rows) out(`  ${row.id.padEnd(48)} ${row.type.padEnd(15)} ${row.class.padEnd(9)} ${describe(row)}`);
      const { counts } = status;
      out(`sealed ${counts.vault}, plain ${counts.plain}, no value ${counts.none}, aliases ${counts.alias}, held by containers ${counts.container}${counts.unknownKey ? `, ${counts.unknownKey} under a key this installation does not hold` : ""}`);
      out(status.index ? `index sealed, key ${status.index.kid}` : "index not written yet (the Settings service writes it at its start)");
    }
    return status.counts.unknownKey > 0 || status.counts.damaged > 0 || status.destroyed ? 1 : 0;
  }

  // A backup copies the keys first and the values after: a value moved in between would be under a key the copy lacks.
  if (flags.sub === "rekey" && backupRunning(dirname(settingsDir))) throw new CliError("vault rekey: a backup is running, and a key changed now would leave its copy unreadable. Try again when it has finished. Nothing was changed", { exitCode: 1 });

  if (flags.wrapping) {
    const report = await rotateWrappingKey({ env });
    if (flags.json) out(JSON.stringify(report, null, 2));
    else if (report.tenants.length === 0) out("no tenant key is wrapped here yet: there is no wrapping key to change");
    else out(`${report.resumed ? "finished the wrapping rotation under way" : "new wrapping key"}: ${report.rewrapped} tenant key${report.rewrapped === 1 ? "" : "s"} wrapped again; the earlier one stays until \`veractl vault drop-old-keys --tenant ${tenant.id}\` (a backup made before this needs it)`);
    return 0;
  }

  const others = signInMover(tenant, env, dirname(settingsDir), database);
  if (flags.sub === "drop-old-keys") {
    const { dropped, wrapping, blocked } = await dropRetiredKeys({ tenantId: tenant.id, records, roots, env, index, others });
    if (blocked.length) {
      out(`nothing removed: still needs an earlier key: ${blocked.join(", ")}`);
      return 1;
    }
    out(dropped.length ? `earlier keys removed: ${dropped.join(", ")}` : "there is no earlier key");
    if (wrapping.length) out(`earlier wrapping keys removed: ${wrapping.join(", ")}`);
    return 0;
  }

  const report = await rekey({ tenantId: tenant.id, records, roots, env, dropOld: flags.dropOld, index, others });
  if (flags.json) out(JSON.stringify(report, null, 2));
  else {
    if (report.to === null) out("nothing in this installation is sealed by the vault: no key to change");
    else {
      out(`${report.resumed ? "finished the rekey under way" : "new key made"}: ${report.from ?? "no key"} -> ${report.to}`);
      out(`${report.rekeyed} moved, ${report.current} already on the key, ${report.skipped} not sealed by the vault (plain, aliases, held by containers)`);
      for (const failure of report.failed) out(`  FAILED ${failure.id}: ${failure.error}`);
      for (const id of report.leftover) out(`  NOT ON THE NEW KEY ${id}`);
      if (report.failed.length || report.leftover.length) out(`the old key is kept; fix what is listed and run \`veractl vault rekey --tenant ${tenant.id}\` again`);
      else if (report.dropped.length) out(`the earlier key${report.dropped.length === 1 ? "" : "s"} ${report.dropped.join(", ")} removed`);
      else if (report.rotated || report.resumed) out(`the old key is kept (a backup made before this needs it); remove it with \`veractl vault drop-old-keys --tenant ${tenant.id}\` once you have a new backup`);
    }
  }
  return report.failed.length || report.leftover.length ? 1 : 0;
}
