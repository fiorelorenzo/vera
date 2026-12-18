// `veractl coding-data`: what the coding work of earlier releases left on the disk, and the one way to remove it (`coding-data.mjs` says what and why).
//
//   veractl coding-data [list] [--tenant <id>] [--root <dir>]
//   veractl coding-data remove [--tenant <id>] [--root <dir>] [--export <file.tar.gz> | --no-export] [--yes]
//
// `list` reads and changes nothing. `remove` writes the run records to an archive first (asked for on a terminal; written to the default place, beside the backups, with `--yes`
// unless `--no-export`), then deletes the three places after the person typed `delete`, or with `--yes`. It never deletes without one of the two: with no terminal and no `--yes` it refuses
// before it writes anything.
import { basename, dirname, join, resolve } from "node:path";
import { ContextError, installContext } from "./backup/context.mjs";
import { badBackupDir } from "./backup/sink.mjs";
import { UsageError, makeAsk, resolveRootAndTenant } from "./backup-cli.mjs";
import { exportName, exportRuns, human, insideAny, removeTargets, scanCodingData } from "./coding-data.mjs";

export const CODING_DATA_USAGE = `usage: veractl coding-data [list] [--tenant <id>] [--root <dir>]
       veractl coding-data remove [--tenant <id>] [--root <dir>] [--export <file.tar.gz> | --no-export] [--yes]

list     shows what is left of the coding work of earlier releases on disk, with sizes. It changes nothing.
remove   writes the run records to a tar.gz first (--export names it; by default it goes beside the backups; --no-export skips it), then deletes
         the run records and worktrees, the repository clones and the sealed GitHub App records, after you type "delete" (or with --yes, which a run
         with no terminal needs). Deleted files cannot be brought back.`;

const VALUE_FLAGS = ["--tenant", "--root", "--export"];
const BOOL_FLAGS = ["--no-export", "--yes", "--help"];

/** @param {string[]} argv - the arguments after `coding-data`. */
export function parseCodingDataArgs(argv) {
  const opts = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (VALUE_FLAGS.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      i += 1;
      opts[arg.slice(2)] = value;
    } else if (BOOL_FLAGS.includes(arg)) {
      opts[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
    } else if (arg.startsWith("--")) throw new UsageError(`unknown option ${arg}`);
    else positionals.push(arg);
  }
  const sub = positionals[0] ?? "list";
  if (!["list", "remove"].includes(sub) || positionals.length > 1) throw new UsageError(`coding-data: unknown subcommand "${positionals.join(" ")}"`);
  if (sub === "list" && (opts.export || opts.noExport || opts.yes)) throw new UsageError("coding-data list changes nothing: --export, --no-export and --yes belong to remove");
  if (opts.export && opts.noExport) throw new UsageError("name one of --export and --no-export");
  return { sub, opts };
}

/** Why `file` cannot be the export, or null. */
function badExport(file, targets) {
  if (!file.endsWith(".tar.gz") && !file.endsWith(".tgz")) return "the export is a tar.gz: name a file ending in .tar.gz";
  const dir = dirname(file);
  const problem = badBackupDir(dir);
  if (problem) return problem;
  if (insideAny(file, targets.map((t) => t.path))) return `${file} is inside what is about to be deleted`;
  return null;
}

const printList = (found, log) => {
  const width = Math.max(...found.map((t) => t.path.length));
  for (const t of found) log(`  ${t.path.padEnd(width)}  ${human(t.bytes).padStart(9)}  ${String(t.files).padStart(7)} ${t.files === 1 ? "file " : "files"}  ${t.label}${t.unreadable ? ` (${t.unreadable} not readable by this user)` : ""}`);
  log(`  ${"total".padEnd(width)}  ${human(found.reduce((n, t) => n + t.bytes, 0)).padStart(9)}`);
};

/**
 * @param {string[]} argv - the arguments after `coding-data`.
 * @param {{ env?: NodeJS.ProcessEnv, log?: (line: string) => void, error?: (line: string) => void, ask?: ((question: string) => Promise<string>) | null, now?: () => Date }} [deps]
 *   `ask` is the terminal's prompt; `null` means nobody is there to answer (a script, a pipe). By default it is a prompt when stdin is a terminal.
 * @returns {Promise<number>} the exit code: 0 done, 1 something failed or the confirmation was not given, 2 a refusal before anything started.
 */
export async function runCodingDataCommand(argv, { env = process.env, log = console.log, error = console.error, ask, now = () => new Date() } = {}) {
  let parsed;
  try {
    if (argv.includes("--help")) { log(CODING_DATA_USAGE); return 0; }
    parsed = parseCodingDataArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) { error(`${err.message}\n${CODING_DATA_USAGE}`); return 2; }
    throw err;
  }
  const { sub, opts } = parsed;
  const prompt = ask === undefined && process.stdin.isTTY ? makeAsk() : null;
  const say = ask === undefined ? prompt?.ask ?? null : ask;
  try {
    const where = resolveRootAndTenant(opts, env);
    const ctx = installContext({ stateDir: where.stateDir });
    const found = scanCodingData(ctx);
    if (found.length === 0) {
      log(`nothing of the coding work of earlier releases is left on disk under ${where.root}.`);
      return 0;
    }
    log(`Coding work of earlier releases still on disk under ${where.root} (Vera no longer uses any of it):`);
    printList(found, log);
    if (sub === "list") {
      log("");
      log("`veractl coding-data remove` writes the run records to an archive and then deletes these three, after you confirm. A backup no longer carries them.");
      return 0;
    }

    // Refused before anything is written: a deletion nobody confirmed is not made.
    if (!opts.yes && !say) throw new UsageError("coding-data remove deletes files for good and nobody is here to confirm it: run it on a terminal, or pass --yes (with --export <file> or --no-export)");

    const runs = found.find((t) => t.key === "runs");
    let file = null;
    if (runs && !opts.noExport) {
      const fallback = join(ctx.home, "backups", exportName(ctx.tenantId, now()));
      if (opts.export) file = resolve(opts.export);
      else if (opts.yes) file = fallback;
      else {
        const wanted = (await say("Write the run records to an archive first? [Y/n]")).trim().toLowerCase();
        if (wanted === "" || wanted === "y" || wanted === "yes") file = resolve((await say(`Where? [${fallback}]`)).trim() || fallback);
      }
      if (file) {
        const problem = badExport(file, found);
        if (problem) throw new UsageError(problem);
        log(`writing the run records to ${file} (the worktrees are not in it) ...`);
        let made;
        try {
          made = await exportRuns(ctx, file);
        } catch (err) {
          error(`coding-data: the export failed (${err.message}): nothing was deleted`);
          return 1;
        }
        log(`export written: ${made.file} (${human(made.bytes)}, ${made.entries} entries, read back to its end). It is private to this user; keep it somewhere that is not this machine if you want the history to outlive it.`);
      }
    }

    if (!opts.yes) {
      log("");
      log(`About to delete, for good${file ? ` (the run records are in ${basename(file)})` : " (no export was written)"}:`);
      for (const t of found) log(`  ${t.path}`);
      const answer = (await say('Type "delete" to go ahead:')).trim();
      if (answer !== "delete") {
        log("nothing was deleted.");
        return 1;
      }
    }
    const { removed, failed } = removeTargets(found);
    for (const path of removed) log(`deleted ${path}`);
    for (const f of failed) error(`could not delete ${f.path} (${f.error}): remove it by hand, with \`rm -rf ${f.path}\` as the user that owns it`);
    if (failed.length) return 1;
    log(`freed ${human(found.reduce((n, t) => n + t.bytes, 0))}. Backups no longer carry these places.`);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) { error(`${err.message}\n${CODING_DATA_USAGE}`); return 2; }
    if (err instanceof ContextError) { error(`coding-data: ${err.message}`); return 1; }
    throw err;
  } finally {
    prompt?.close();
  }
}
