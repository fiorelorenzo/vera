// `veractl vault status|rekey|drop-old-keys|rename --tenant <id>`: what the installation's vault holds, and changing the keys it is sealed with. Each secret is sealed
// with the key of whoever owns it, a person or the installation (`src/secrets/holder-keys.mjs`).
//
//   status                 every secret the installation holds (the index of `src/secrets/secret-index.mjs`), how each is sealed (the envelope's version and the key it
//                          names, or "plain" for a value held as it was put there, or "container" for what a hosted container keeps itself), whose each key is and the
//                          earlier ones. Reads; changes nothing.
//   rekey [--drop-old]     a new key for everybody, then every sealed value moved to its owner's (the files, the index, the sign-ins in the database). The earlier keys
//                          stay unless `--drop-old` and every value was moved. Stopped half way (a crash, a full disk, a value that does not open), running it again
//                          finishes the same rotation.
//   rekey --wrapping       a new wrapping key, and every key wrapped again under it. No value changes. The earlier wrapping key stays until `drop-old-keys`.
//   drop-old-keys          removes the earlier keys, when no value and not the index needs one (refuses, naming what does, when one does).
//   rename --from --to     a person's address changed by hand in the tenant file: their key goes by the new one. Changing it in Settings does this itself. `--join`
//                          where the new address already has a key (a secret was typed again under it): both then go by it.
//
// Safe beside the running services: each value and each key record is replaced atomically, a value opens with whichever of the keys it names, and a file a service wrote
// meanwhile is left for the next run.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnvFile } from "../../install/install.mjs";
import { backupRunning, holdRekeyLock } from "../../install/update/state.mjs";
import { canonical, openSecretIndex } from "../../secrets/secret-index.mjs";
import { dropRetiredKeys, rekey, vaultStatus } from "../../secrets/secret-rekey.mjs";
import { INSTALLATION, liveHolders, nameOf, readHolders, renameAddress, rotateWrappingKey } from "../../secrets/holder-keys.mjs";
import { resealSignIns } from "../../services/settings/github-accounts.mjs";
import { censusOf, indexFileFor, secretRoots, settingsDirOf } from "../../services/settings/secret-census.mjs";
import { createMongo } from "../../services/skills/mongo.mjs";
import { normalizeEmail } from "../../tenant/capabilities.mjs";
import { CliError } from "./errors.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";

const USAGE = "usage: veractl vault status --tenant <id> [--json]\n       veractl vault rekey --tenant <id> [--drop-old | --wrapping] [--json]\n       veractl vault drop-old-keys --tenant <id>\n       veractl vault rename --tenant <id> --from <address> --to <address> [--join]";
const SUBCOMMANDS = ["status", "rekey", "drop-old-keys", "rename"];

function parse(argv) {
  const [sub, ...rest] = argv;
  if (!SUBCOMMANDS.includes(sub)) throw new CliError(`vault: unknown subcommand "${sub ?? ""}".\n${USAGE}`, { exitCode: 2 });
  const flags = { sub, tenant: undefined, json: false, dropOld: false, wrapping: false, from: undefined, to: undefined, join: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--tenant") flags.tenant = rest[++i];
    else if (arg === "--json") flags.json = true;
    else if (arg === "--drop-old" && sub === "rekey") flags.dropOld = true;
    else if (arg === "--wrapping" && sub === "rekey") flags.wrapping = true;
    else if (arg === "--from" && sub === "rename") flags.from = rest[++i];
    else if (arg === "--to" && sub === "rename") flags.to = rest[++i];
    else if (arg === "--join" && sub === "rename") flags.join = true;
    else throw new CliError(`vault ${sub}: unexpected argument "${arg}".\n${USAGE}`, { exitCode: 2 });
  }
  if (!flags.tenant) throw new CliError(`vault ${sub}: --tenant <id> is required.\n${USAGE}`, { exitCode: 2 });
  if (sub === "rename" && (!flags.from || !flags.to)) throw new CliError(`vault rename: --from <address> and --to <address> are required.\n${USAGE}`, { exitCode: 2 });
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
const counted = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * @param {string[]} argv the arguments after `vault`
 * @param {{ out?: (line: string) => void, env?: NodeJS.ProcessEnv, database?: typeof createMongo }} [io] `database` opens the head's database.
 * @returns {Promise<number>} the exit code
 */
export async function runVaultCommand(argv, { out = console.log, env = process.env, database = createMongo } = {}) {
  const flags = parse(argv);
  const { tenant } = resolveTenant(flags.tenant);
  if (flags.sub === "rename") {
    const [from, to] = [normalizeEmail(flags.from), normalizeEmail(flags.to)];
    const change = renameAddress(tenant.id, from, to, { env, join: flags.join });
    change.finish();
    out(change.renamed ? `the key of ${from} goes by ${to} now` : `nothing changed: no key goes by ${from}, or another already goes by ${to} (if that one is this person's too, add --join)`);
    return change.renamed ? 0 : 1;
  }
  const settingsDir = settingsDirOf(tenant.id, env);
  const roots = secretRoots({ tenant, env, settingsDir });
  const records = canonical(tenant.id, censusOf({ tenant, roots })).entries;
  const index = openSecretIndex({ file: indexFileFor(settingsDir), tenantId: tenant.id, env });

  if (flags.sub === "status") {
    const status = vaultStatus({ tenantId: tenant.id, records, roots, env, index });
    if (flags.json) out(JSON.stringify(status, null, 2));
    else {
      const installation = status.holders.find((each) => each.holder === INSTALLATION);
      const people = status.holders.filter((each) => each !== installation);
      const key = installation ? `installation key ${status.active}, wrapped by ${installation.wrappedBy}` : `no key of its own yet for the installation, its key file ${status.active ?? "none"}`;
      out(`vault of ${tenant.id}: ${status.counts.total} secrets; ${key}; ${counted(people.length, "person's key", "people's keys")}${status.retired.length ? `; earlier keys ${status.retired.join(", ")}` : ""}`);
      for (const each of people) out(`  key ${each.current} is ${each.who}'s`);
      if (status.destroyed) out(`${counted(status.destroyed, "key was", "keys were")} destroyed: what they sealed cannot be read`);
      if (status.rekeyUnderWay) out(`a rekey is under way (${status.rekeyUnderWay.map((each) => `${each.from} to ${each.to}`).join(", ")}): run \`veractl vault rekey --tenant ${tenant.id}\` to finish it`);
      for (const row of status.rows) out(`  ${row.id.padEnd(48)} ${row.type.padEnd(15)} ${row.class.padEnd(9)} ${describe(row)}`);
      const { counts } = status;
      out(`sealed ${counts.vault}, plain ${counts.plain}, no value ${counts.none}, aliases ${counts.alias}, held by containers ${counts.container}${counts.unknownKey ? `, ${counts.unknownKey} under a key this installation does not hold` : ""}`);
      out(status.index ? `index sealed, key ${status.index.kid}` : "index not written yet (the Settings service writes it at its start)");
    }
    return status.counts.unknownKey > 0 || status.counts.damaged > 0 ? 1 : 0;
  }

  return changeKeys({ flags, tenant, settingsDir, roots, records, index, env, out, database });
}

/** `rekey` and `drop-old-keys`, refused while a backup runs and refusing one meanwhile: it copies what is sealed before the keys, and a key dropped in between would leave that copy unreadable. */
async function changeKeys({ flags, tenant, settingsDir, roots, records, index, env, out, database }) {
  const stateDir = dirname(settingsDir);
  // The lock first, then the look at the backup: one that starts at the same moment sees the lock, and each refuses the other.
  const release = holdRekeyLock(stateDir);
  try {
    if (backupRunning(stateDir)) throw new CliError(`vault ${flags.sub}: a backup is running, and a key changed now would leave its copy unreadable. Try again when it has finished. Nothing was changed`, { exitCode: 1 });
    return await rotate({ flags, tenant, stateDir, roots, records, index, env, out, database });
  } finally {
    release();
  }
}

async function rotate({ flags, tenant, stateDir, roots, records, index, env, out, database }) {
  if (flags.wrapping) {
    const report = await rotateWrappingKey({ env });
    if (flags.json) out(JSON.stringify(report, null, 2));
    else if (report.holders === 0) out("no key is wrapped here yet: there is no wrapping key to change");
    else out(`${report.resumed ? "finished the wrapping rotation under way" : "new wrapping key"}: ${counted(report.rewrapped, "key")} wrapped again; the earlier one stays until \`veractl vault drop-old-keys --tenant ${tenant.id}\` (a backup made before this needs it)`);
    return 0;
  }

  const others = signInMover(tenant, env, stateDir, database);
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

  const report = await rekey({ tenant, records, roots, env, dropOld: flags.dropOld, index, others });
  if (flags.json) out(JSON.stringify(report, null, 2));
  else {
    const record = readHolders(tenant.id, { env });
    if (record === null) out("nothing in this installation is sealed by the vault: no key to change");
    else {
      const who = Object.fromEntries(liveHolders(record).map(([id, holder]) => [id, nameOf(id, holder)]));
      out(report.resumed ? "finished the rekey under way" : report.keys.length ? "new keys made" : "values moved to their owners' keys");
      for (const each of report.keys) out(`  ${who[each.holder]}: ${each.from} -> ${each.to}`);
      out(`${report.rekeyed} moved, ${report.current} already on the right key, ${report.skipped} not sealed by the vault (plain, aliases, held by containers)`);
      for (const failure of report.failed) out(`  FAILED ${failure.id}: ${failure.error}`);
      for (const id of report.leftover) out(`  NOT ON THE NEW KEY ${id}`);
      if (report.failed.length || report.leftover.length) out(`the old keys are kept; fix what is listed and run \`veractl vault rekey --tenant ${tenant.id}\` again`);
      else if (report.dropped.length) out(`the earlier key${report.dropped.length === 1 ? "" : "s"} ${report.dropped.join(", ")} removed`);
      else if (report.keys.length) out(`the old keys are kept (a backup made before this needs them); remove them with \`veractl vault drop-old-keys --tenant ${tenant.id}\` once you have a new backup`);
    }
  }
  return report.failed.length || report.leftover.length ? 1 : 0;
}
