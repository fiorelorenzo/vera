// `assistant vault status|rekey --tenant <id>` (LOR-1148): what the installation's vault holds, and moving every secret to a new vault key.
//
//   status                 every secret the installation holds (the index of `packages/core/secret-index.mjs`), how each is sealed (the envelope's version and the key it names, or
//                          "plain" for a value held as it was put there, or "container" for what a hosted container keeps itself), and the keys of the ring. Reads; changes nothing.
//   rekey [--drop-old]     a new active key, then every sealed value moved to it, the index sealed again under it. The old key stays in the ring (`vault-keys/`) unless `--drop-old`
//                          and every value was moved. Stopped half way (a crash, a full disk, a value that does not open), running it again finishes the same rekey.
//   rekey --same-key       no new key: every v1 envelope (no key id) becomes a v2 one under the active key.
//   drop-old-keys          removes the retired keys from the ring, when no value and not the index needs one (refuses, naming what does, when one does).
//
// Safe beside the running services: each value is replaced atomically, the services read through the ring, and a file a service wrote meanwhile is left for the next run.
import { canonical, inspect, openSecretIndex } from "@assistant/core/secret-index.mjs";
import { dropRetiredKeys, rekey, vaultStatus } from "@assistant/core/secret-rekey.mjs";
import { censusOf, indexFileFor, secretRoots, settingsDirOf } from "@assistant/settings/secret-census.mjs";
import { CliError } from "./errors.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";

const USAGE = "usage: assistant vault status --tenant <id> [--json]\n       assistant vault rekey --tenant <id> [--same-key] [--drop-old] [--json]\n       assistant vault drop-old-keys --tenant <id>";

function parse(argv) {
  const [sub, ...rest] = argv;
  if (sub !== "status" && sub !== "rekey" && sub !== "drop-old-keys") throw new CliError(`vault: unknown subcommand "${sub ?? ""}".\n${USAGE}`, { exitCode: 2 });
  const flags = { sub, tenant: undefined, json: false, sameKey: false, dropOld: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--tenant") flags.tenant = rest[++i];
    else if (arg === "--json") flags.json = true;
    else if (arg === "--same-key" && sub === "rekey") flags.sameKey = true;
    else if (arg === "--drop-old" && sub === "rekey") flags.dropOld = true;
    else throw new CliError(`vault ${sub}: unexpected argument "${arg}".\n${USAGE}`, { exitCode: 2 });
  }
  if (!flags.tenant) throw new CliError(`vault ${sub}: --tenant <id> is required.\n${USAGE}`, { exitCode: 2 });
  if (flags.sameKey && flags.dropOld) throw new CliError("vault rekey: --drop-old has nothing to drop without a new key; use it on a run that rotates", { exitCode: 2 });
  return flags;
}

const describe = (row) => (row.scheme === "vault" ? `v${row.version}${row.kid ? ` key ${row.kid}` : " (no key id)"}` : row.scheme);

/**
 * @param {string[]} argv the arguments after `vault`
 * @returns {Promise<number>} the exit code
 */
export async function runVaultCommand(argv, { out = console.log, env = process.env } = {}) {
  const flags = parse(argv);
  const { tenant } = resolveTenant(flags.tenant);
  const settingsDir = settingsDirOf(tenant.id, env);
  const roots = secretRoots({ tenant, env, settingsDir });
  const records = canonical(tenant.id, censusOf({ tenant, roots })).entries;
  const index = openSecretIndex({ file: indexFileFor(settingsDir), tenantId: tenant.id, env });

  if (flags.sub === "status") {
    const status = vaultStatus({ records, roots, env, index });
    if (flags.json) out(JSON.stringify(status, null, 2));
    else {
      out(`vault of ${tenant.id}: ${status.counts.total} secrets; active key ${status.active ?? "none yet"}${status.retired.length ? `, retired ${status.retired.join(", ")}` : ""}`);
      if (status.rekeyUnderWay) out(`a rekey is under way (${status.rekeyUnderWay.from} to ${status.rekeyUnderWay.to}): run \`assistant vault rekey --tenant ${tenant.id}\` to finish it`);
      for (const row of status.rows) out(`  ${row.id.padEnd(48)} ${row.type.padEnd(15)} ${row.class.padEnd(9)} ${describe(row)}`);
      const { counts } = status;
      out(`sealed ${counts.vault} (v2 ${counts.v2}, v1 ${counts.v1}), plain ${counts.plain}, no value ${counts.none}, aliases ${counts.alias}, held by containers ${counts.container}${counts.unknownKey ? `, ${counts.unknownKey} under a key this installation does not hold` : ""}`);
      out(status.index ? `index sealed v${status.index.version}${status.index.kid ? ` key ${status.index.kid}` : ""}` : "index not written yet (the Settings service writes it at its start)");
    }
    return status.counts.unknownKey > 0 || status.counts.damaged > 0 ? 1 : 0;
  }

  if (flags.sub === "drop-old-keys") {
    const { dropped, blocked } = dropRetiredKeys({ records, roots, env, index });
    if (blocked.length) {
      out(`nothing removed: still needs a retired key: ${blocked.join(", ")}`);
      return 1;
    }
    out(dropped.length ? `retired keys removed from the ring: ${dropped.join(", ")}` : "there is no retired key in the ring");
    return 0;
  }

  // The index is sealed by the vault, so it is written only where the vault is already in use: an installation that seals nothing has no key to change.
  if (index.sealing() || records.some((record) => inspect(record, roots).scheme === "vault")) index.write(records);
  const report = rekey({ records, roots, env, rotate: !flags.sameKey, dropOld: flags.dropOld, index });
  if (flags.json) out(JSON.stringify(report, null, 2));
  else {
    if (report.to === null) out("nothing in this installation is sealed by the vault: no key to change");
    else {
      out(`${report.resumed ? "finished the rekey under way" : report.rotated ? "new key made" : "kept the active key"}: ${report.from} -> ${report.to}`);
      out(`${report.rekeyed} moved, ${report.current} already on the key, ${report.skipped} not sealed by the vault (plain, aliases, held by containers)`);
      for (const failure of report.failed) out(`  FAILED ${failure.id}: ${failure.error}`);
      for (const id of report.leftover) out(`  NOT ON THE NEW KEY ${id}`);
      if (report.failed.length || report.leftover.length) out(`the old key is kept; fix what is listed and run \`assistant vault rekey --tenant ${tenant.id}\` again`);
      else if (report.dropped.length) out(`the retired key${report.dropped.length === 1 ? "" : "s"} ${report.dropped.join(", ")} removed from the ring`);
      else if (report.rotated || report.resumed) out(`the old key is kept in vault-keys/ (a backup made before this needs it); remove it with \`assistant vault drop-old-keys --tenant ${tenant.id}\` once you have a new backup`);
    }
  }
  return report.failed.length || report.leftover.length ? 1 : 0;
}
