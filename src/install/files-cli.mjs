// `veractl files migrate`: the files an installation kept on its disk, moved into the bucket `storage.files` names (docs/develop/servers/file-storage.md). The work is the head's
// own (`config/tenant-files-migrate.js`, in the head's container: its key layout, its records, its bucket); this command checks there is something to move to and starts it.
import { parseArgs } from "node:util";
import { installContext } from "./backup/context.mjs";
import { resolveRootAndTenant, UsageError } from "./backup-cli.mjs";
import { realExec } from "./cli.mjs";
import { holdBackupLock, updateRunning } from "./update/state.mjs";
import { HEAD_CONTAINER } from "./update/head-switch.mjs";

export const FILES_USAGE = `usage: veractl files migrate [--tenant <id>] [--root <dir>] [--dry-run]

Moves every file the installation kept on its disk into the bucket of storage.files, and rewrites where each record and message points. Run it after the
bucket is set and \`veractl up\` has put it in place. It can be run again after it stops, and removes nothing from the disk. Avatars stay on the host.`;

/**
 * @param {string[]} argv - the arguments after `files`.
 * @param {{ env?: NodeJS.ProcessEnv, log?: (line: string) => void, exec?: typeof realExec }} [deps]
 */
export async function runFilesCommand(argv, { env = process.env, log = console.log, exec = realExec } = {}) {
  let release = null;
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { tenant: { type: "string" }, root: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } } });
    if (values.help) {
      log(FILES_USAGE);
      return 0;
    }
    if (positionals.join(" ") !== "migrate") throw new UsageError("files has one command: migrate");
    const ctx = installContext({ stateDir: resolveRootAndTenant(values, env).stateDir });
    const kind = ctx.tenant.storage?.files?.kind;
    if (kind !== "s3") {
      console.error(kind === "azure-blob"
        ? "files: migrate moves files to an S3 bucket only. With storage.files kind: azure-blob the files already on this disk stay there and are still read from it."
        : "files: this installation keeps its files on the host. Set storage.files (kind: s3) in the tenant file and run `veractl up` first.");
      return 1;
    }
    // A backup reads the files this command is moving, and an update replaces the head it runs in.
    release = holdBackupLock(ctx.stateDir);
    if (updateRunning(ctx.stateDir)) throw new UsageError("an update is running: try again when it has finished");
    const dryRun = values["dry-run"] === true;
    const run = await exec("docker", ["exec", HEAD_CONTAINER, "node", "config/tenant-files-migrate.js", ...(dryRun ? ["--dry-run"] : [])], {});
    const line = run.stdout.split("\n").findLast((l) => l.startsWith("VERA_RESULT "));
    for (const other of run.stdout.split("\n")) if (/^(moved|failed) /.test(other)) log(other);
    if (!line) {
      console.error(`files: the head did not answer (${(run.stderr || run.stdout).trim().split("\n").slice(-3).join(" ")}). Is it running, and on a release that has this command?`);
      return 1;
    }
    const { moved, kept, failed } = JSON.parse(line.slice("VERA_RESULT ".length));
    log(`${dryRun ? "[dry-run] would move" : "moved"} ${moved} file${moved === 1 ? "" : "s"}; ${kept} stay${kept === 1 ? "s" : ""} on the host`);
    if (failed.length) {
      console.error(`files: ${failed.length} not moved, listed above. Their records are unchanged: run the command again once the cause is gone.`);
      return 1;
    }
    if (!dryRun && moved > 0) log("The moved files are still on the disk. Check a few in the chat, take a backup, then remove them; what else is in the images folder (avatars) stays.");
    return 0;
  } catch (err) {
    if (err instanceof UsageError || err?.code?.startsWith?.("ERR_PARSE_ARGS")) {
      console.error(`${err.message}\n${FILES_USAGE}`);
      return 2;
    }
    console.error(`files: ${err.message}`);
    return 1;
  } finally {
    release?.();
  }
}
