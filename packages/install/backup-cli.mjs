// LOR-778: `assistant backup` and `assistant restore`. Like `assistant install`, these have a parser of their own: their flags are answers about where a
// copy goes and what opens it, and a secret (a passphrase) is never an argument: it comes from a file, from `ASSISTANT_BACKUP_PASSPHRASE` or from a prompt
// that does not echo it.
//
//   assistant backup  [--tenant <id>] [--root <dir>] [--out <dir>] [--passphrase-file <f> | --key-file <f> | --new-key-file <f>] [--dry-run]
//   assistant backup  --from-devbox --tenant <id> [--out <dir>] <secret flags> [--quiesce] [--mongo-container <name>] [--chrome-dir <dir>] [--profile <dir>[=<name>]]...
//   assistant restore <archive> [--tenant <id>] [--root <dir>] [<secret flags>] [--force] [--dry-run] [--skip-up]
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openSync, readSync, closeSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { createDocker } from "./backup/docker.mjs";
import { devboxContext, devboxPlan } from "./backup/devbox.mjs";
import { ArchiveError, keyFingerprint, parseKeyText, secretKindOf } from "./backup/format.mjs";
import { archiveName } from "./backup/manifest.mjs";
import { restoreBackup, RestoreError } from "./backup/restore.mjs";
import { backupDirectory, badBackupDir } from "./backup/sink.mjs";
import { BackupError, writeBackup } from "./backup/run.mjs";
import { ContextError, installContext, readTenantFile, tenantsUnder } from "./backup/context.mjs";
import { installPlan } from "./backup/sources.mjs";
import { layoutFor, startVoiceBrowsers } from "./install.mjs";
import { BROWSER_MASTER_FILE, credentialPlan } from "./scaffold.mjs";
import { ensureCredentials } from "./secrets.mjs";
import { credentialRootFor } from "@assistant/core/render-env.mjs";
import { withoutOwned } from "./render-compose.mjs";
import { realExec } from "./cli.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CODE_ROOT = join(HERE, "..", "..");
const DEFAULT_ROOT = "/srv/assistant";
export const PASSPHRASE_ENV = "ASSISTANT_BACKUP_PASSPHRASE";

export const BACKUP_USAGE = `usage: assistant backup [--tenant <id>] [--root <dir>] [--out <dir>] [--passphrase-file <file> | --key-file <file> | --new-key-file <file>] [--dry-run]
       assistant backup --from-devbox --tenant <id> [--out <dir>] <the same secret flags> [--quiesce] [--mongo-container <name>] [--chrome-dir <dir>] [--profile <dir>[=<name>]]...
                        [--hindsight-volume <name>] [--openwa-volume <name>] [--telegram-volume <name>]
       assistant restore <archive> [--tenant <id>] [--root <dir>] [--passphrase-file <file> | --key-file <file>] [--force] [--dry-run] [--skip-up]

A copy is encrypted with a passphrase (from --passphrase-file, ${PASSPHRASE_ENV}, or asked for) or with a key file you hold
(--new-key-file makes one; --key-file uses one). The secret is never written next to the copy.`;

export class UsageError extends Error {}

const VALUE_FLAGS = ["--tenant", "--root", "--out", "--passphrase-file", "--key-file", "--new-key-file", "--mongo-container", "--chrome-dir", "--profile", "--hindsight-volume", "--openwa-volume", "--telegram-volume"];
const BOOL_FLAGS = ["--from-devbox", "--quiesce", "--force", "--dry-run", "--skip-up", "--help"];

/** @param {string[]} argv - the arguments after `backup` or `restore`. */
export function parseBackupArgs(command, argv) {
  const opts = { profiles: [] };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (VALUE_FLAGS.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      i += 1;
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (arg === "--profile") opts.profiles.push(value);
      else opts[key] = value;
    } else if (BOOL_FLAGS.includes(arg)) {
      opts[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
    } else if (arg.startsWith("--")) {
      throw new UsageError(`unknown option ${arg}`);
    } else positionals.push(arg);
  }
  if (opts.help) return { command, opts, archive: undefined };
  if (command === "backup") {
    if (positionals.length) throw new UsageError(`backup: unexpected argument "${positionals[0]}"`);
    if (opts.fromDevbox && !opts.tenant) throw new UsageError("backup --from-devbox: --tenant <id> is required (a devbox may hold several tenants)");
  } else {
    if (positionals.length !== 1) throw new UsageError("restore: name the archive to restore");
    for (const flag of ["fromDevbox", "quiesce", "out", "newKeyFile", "mongoContainer", "chromeDir"]) if (opts[flag]) throw new UsageError(`restore does not take --${flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  const given = [opts.passphraseFile, opts.keyFile, opts.newKeyFile].filter(Boolean).length;
  if (given > 1) throw new UsageError("name one of --passphrase-file, --key-file and --new-key-file");
  return { command, opts, archive: positionals[0] };
}

/** A prompt that does not echo what is typed when `secret` is set. */
function makeAsk(stdin = process.stdin, stdout = process.stdout) {
  const muted = { on: false };
  const out = new Writable({ write(chunk, enc, cb) { if (!muted.on) stdout.write(chunk, enc); cb(); } });
  const rl = createInterface({ input: stdin, output: out, terminal: stdin.isTTY === true });
  const ask = (question, { secret } = {}) => new Promise((resolveAnswer) => {
    stdout.write(`${question} `);
    muted.on = secret === true;
    rl.question("", (answer) => { muted.on = false; if (secret) stdout.write("\n"); resolveAnswer(answer); });
  });
  return { ask, close: () => rl.close() };
}

/**
 * The secret a command opens or writes an archive with.
 * @param {{ passphraseFile?: string, keyFile?: string, newKeyFile?: string }} opts
 * @param {{ mode: "write" | "read", kind?: "passphrase" | "key", outDir?: string, env: NodeJS.ProcessEnv, ask?: Function, log: Function }} how
 */
export async function resolveSecret(opts, { mode, kind, outDir, env, ask, log }) {
  const nearOut = (file) => outDir !== undefined && dirname(resolve(file)) === resolve(outDir);
  if (opts.newKeyFile) {
    if (mode !== "write") throw new UsageError("--new-key-file makes a key for a new backup");
    if (existsSync(opts.newKeyFile)) throw new UsageError(`${opts.newKeyFile} exists: --new-key-file never replaces a key (use --key-file to use it)`);
    if (nearOut(opts.newKeyFile)) throw new UsageError("the key must not be written next to the backup: put it somewhere else (a password manager, another machine)");
    const key = randomBytes(32);
    mkdirSync(dirname(resolve(opts.newKeyFile)), { recursive: true });
    writeFileSync(opts.newKeyFile, `${key.toString("hex")}\n`, { mode: 0o600 });
    chmodSync(opts.newKeyFile, 0o600);
    log(`made the backup key ${opts.newKeyFile} (fingerprint ${keyFingerprint(key)}). Keep a copy of it somewhere that is not this machine: without it a backup cannot be opened.`);
    return { key };
  }
  if (opts.keyFile) {
    if (nearOut(opts.keyFile)) throw new UsageError("the key file is next to the backup: keep the key somewhere else");
    let text;
    try {
      text = readFileSync(opts.keyFile, "utf8");
    } catch (err) {
      throw new UsageError(`cannot read the key file ${opts.keyFile} (${err.code ?? err.message})`);
    }
    try {
      return { key: parseKeyText(text) };
    } catch (err) {
      throw new UsageError(`${opts.keyFile}: ${err.message}`);
    }
  }
  if (mode === "read" && kind === "key") throw new UsageError("this backup is opened with a key file: pass --key-file <file>");
  if (mode === "write" && kind === "key") throw new UsageError("pass --key-file");
  let passphrase;
  if (opts.passphraseFile) {
    try {
      passphrase = readFileSync(opts.passphraseFile, "utf8").replace(/\r?\n$/, "");
    } catch (err) {
      throw new UsageError(`cannot read the passphrase file ${opts.passphraseFile} (${err.code ?? err.message})`);
    }
  } else if (env[PASSPHRASE_ENV]) {
    passphrase = env[PASSPHRASE_ENV];
  } else if (ask) {
    passphrase = await ask("Passphrase:", { secret: true });
    if (mode === "write") {
      const again = await ask("Passphrase again:", { secret: true });
      if (again !== passphrase) throw new UsageError("the two passphrases differ");
    }
  } else {
    throw new UsageError(`no secret: pass --passphrase-file, --key-file or --new-key-file, or set ${PASSPHRASE_ENV}`);
  }
  if (mode === "write" && passphrase.length < 8) throw new UsageError("a passphrase is at least 8 characters");
  return { passphrase };
}

function resolveRootAndTenant(opts, env) {
  const root = resolve(opts.root ?? env.ASSISTANT_ROOT ?? DEFAULT_ROOT);
  let id = opts.tenant;
  if (!id) {
    const ids = tenantsUnder(join(layoutFor(root, "x").tenantsRoot));
    if (ids.length === 0) throw new UsageError(`no installation under ${root} (no tenant in ${layoutFor(root, "x").tenantsRoot}): pass --root, or install first`);
    if (ids.length > 1) throw new UsageError(`${root} holds several tenants (${ids.join(", ")}): pass --tenant <id>`);
    [id] = ids;
  }
  return { root, id, stateDir: layoutFor(root, id).state };
}

const secretKindOfFile = (path) => {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(4096);
    const n = readSync(fd, head, 0, head.length, 0);
    return secretKindOf(head.subarray(0, n));
  } finally {
    closeSync(fd);
  }
};

/**
 * @param {string[]} argv - the arguments after `backup`.
 * @param {{ env?: NodeJS.ProcessEnv, log?: (line: string) => void, repoRoot?: string }} [deps]
 */
export async function runBackupCommand(argv, { env = process.env, log = console.log, repoRoot = CODE_ROOT } = {}) {
  let parsed;
  try {
    parsed = parseBackupArgs("backup", argv);
    if (parsed.opts.help) { log(BACKUP_USAGE); return 0; }
  } catch (err) {
    if (err instanceof UsageError) { console.error(`${err.message}\n${BACKUP_USAGE}`); return 2; }
    throw err;
  }
  const { opts } = parsed;
  const docker = createDocker({ env: withoutOwned(env) });
  const prompt = process.stdin.isTTY ? makeAsk() : null;
  try {
    let ctx;
    let groups;
    let outDir;
    if (opts.fromDevbox) {
      ctx = devboxContext({ tenantId: opts.tenant, repoRoot, env, options: { mongoContainer: opts.mongoContainer, chromeDir: opts.chromeDir, profiles: opts.profiles, volumes: volumeOverrides(opts) } });
      outDir = resolve(opts.out ?? join(ctx.home, "assistant-backups"));
    } else {
      const where = resolveRootAndTenant(opts, env);
      ctx = installContext({ stateDir: where.stateDir });
      outDir = resolve(opts.out ?? join(ctx.home, "backups"));
    }
    const problem = badBackupDir(outDir);
    if (problem) throw new UsageError(problem);
    // A dry run reads nothing and writes nothing, so it asks for no secret.
    const secret = opts.dryRun ? null : await resolveSecret(opts, { mode: "write", outDir, env, ask: prompt?.ask, log });
    groups = opts.fromDevbox ? await devboxPlan(ctx, { docker, log }) : await installPlan(ctx, { docker });
    if (opts.dryRun) {
      log(`[dry-run] a backup of tenant ${ctx.tenantId} would hold:`);
      for (const g of groups) for (const s of g.steps) log(`  ${s.meta.kind}:${s.meta.key}${g.quiesce.length ? `   (${g.quiesce.join(", ")} must be stopped while it is read)` : ""}`);
      return 0;
    }
    const name = archiveName(ctx.tenantId);
    const dir = backupDirectory({ dir: outDir, docker, image: ctx.helperImage });
    const sink = dir.open(name);
    let result;
    try {
      result = await writeBackup({ about: { tenantId: ctx.tenantId, source: { kind: opts.fromDevbox ? "devbox" : "install" } }, groups, sink: sink.stream, secret, docker, whenBusy: opts.fromDevbox && !opts.quiesce ? "refuse" : "stop", log });
    } catch (err) {
      await sink.abort();
      throw err;
    }
    const { bytes } = await sink.finish();
    log("");
    log(`Backup written: ${join(outDir, name)} (${(bytes / 1024 / 1024).toFixed(1)} MiB, ${result.manifest.entries.length} entries).`);
    log(secret.key ? `It is opened with the key file (fingerprint ${keyFingerprint(secret.key)}), which is not stored anywhere by this command.` : "It is opened with the passphrase you gave, which is not stored anywhere.");
    log("Keep that secret somewhere that is not this machine: without it the copy cannot be opened, and nothing can recover it.");
    return 0;
  } catch (err) {
    if (err instanceof UsageError) { console.error(`${err.message}\n${BACKUP_USAGE}`); return 2; }
    if (err instanceof BackupError || err instanceof ContextError || err instanceof ArchiveError) { console.error(`backup: ${err.message}`); return 1; }
    throw err;
  } finally {
    prompt?.close();
  }
}

const volumeOverrides = (opts) => Object.fromEntries([["hindsight-data", opts.hindsightVolume], ["openwa-data", opts.openwaVolume], ["telegram-data", opts.telegramVolume]].filter(([, v]) => v));

/**
 * @param {string[]} argv - the arguments after `restore`.
 * @param {{ runUp: Function, runRender: Function, env?: NodeJS.ProcessEnv, log?: (line: string) => void }} deps
 */
export async function runRestoreCommand(argv, { runUp, runRender, env = process.env, log = console.log }) {
  let parsed;
  try {
    parsed = parseBackupArgs("restore", argv);
    if (parsed.opts.help) { log(BACKUP_USAGE); return 0; }
  } catch (err) {
    if (err instanceof UsageError) { console.error(`${err.message}\n${BACKUP_USAGE}`); return 2; }
    throw err;
  }
  const { opts, archive } = parsed;
  const prompt = process.stdin.isTTY ? makeAsk() : null;
  const docker = createDocker({ env: withoutOwned(env) });
  try {
    if (!existsSync(archive) || !statSync(archive).isFile()) throw new UsageError(`${archive} is not a file`);
    const kind = secretKindOfFile(archive);
    const secret = await resolveSecret(opts, { mode: "read", kind, env, ask: prompt?.ask, log });
    const { id, stateDir } = resolveRootAndTenant(opts, env);
    const ctx = installContext({ stateDir });
    const deps = {
      render: async () => {
        completeRestoredCredentials(ctx, { log });
        await runRender({ repoRoot: ctx.product, tenant: id, target: "all" });
      },
      // The sync inside `up` reads each browser voice's tools through the head, so the browsers are asked for first, as the installer does.
      up: async () => {
        const io = { exec: realExec, fetch: (...a) => fetch(...a), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log };
        await startVoiceBrowsers({ io, tenant: readTenantFile(ctx.tenantDir), composeArgs: ctx.composeArgs, log });
        return runUp({ repoRoot: ctx.product, tenant: id, compose: ctx.composeFile });
      },
      buildHead: (c) => buildHeadImage(c, { env, log }),
    };
    const result = await restoreBackup({ open: () => createReadStream(archive), secret, stateDir, docker, deps, force: opts.force, dryRun: opts.dryRun, skipUp: opts.skipUp, log });
    if (result.dryRun) return 0;
    log("");
    log(`Restored ${result.applied.length} parts of tenant ${id}.`);
    for (const s of result.skipped) log(`  not restored, ${s}`);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) { console.error(`${err.message}\n${BACKUP_USAGE}`); return 2; }
    if (err instanceof ArchiveError || err instanceof RestoreError || err instanceof ContextError || err?.name === "ManifestError") { console.error(`restore: ${err.message}`); return 1; }
    throw err;
  } finally {
    prompt?.close();
  }
}

/**
 * The credentials the restored tenant names that the archive did not carry, made the way the installer makes them for a tenant it finds (`credentialPlan`, `ensureCredentials`):
 * a browser voice's bearer is derived from the master secret that came with the copy (one made from another master, the scaffold's, is made again), a key an installation generates is generated, and a vendor's token it cannot make is a marker, reported.
 * A devbox's credentials directory has none of the browser bearers, and the render that follows stops at the first credential with no file. Every credential that exists is kept.
 *
 * @param {{ tenantDir: string, clientsDir: string, configHome: string }} ctx - the install being restored onto (its tenant file is the restored one by now).
 * @returns {{ created: string[], kept: string[], unset: string[] }}
 */
export function completeRestoredCredentials(ctx, { log = () => {} } = {}) {
  const tenant = readTenantFile(ctx.tenantDir);
  const vapidFile = join(ctx.configHome, "librechat-vapid.json");
  const vapid = existsSync(vapidFile) ? JSON.parse(readFileSync(vapidFile, "utf8")).publicKey : undefined;
  const result = ensureCredentials({ dir: credentialRootFor(tenant, ctx.clientsDir), plan: credentialPlan(tenant), browser: { id: tenant.id, masterFile: tenant.containerBrowser?.secretFile ?? BROWSER_MASTER_FILE }, vapid });
  if (result.created.length || result.unset.length) log(`credentials the restored tenant needs and the copy did not have: ${result.created.length} made${result.unset.length ? `; to provide in Settings: ${result.unset.join(", ")}` : ""}`);
  return result;
}

/** The brand of the restored tenant stamped on the head's base image, as the installer does it. */
async function buildHeadImage(ctx, { env, log }) {
  const baseFile = join(ctx.stateDir, "image.base");
  const base = existsSync(baseFile) ? readFileSync(baseFile, "utf8").trim() : env.ASSISTANT_HEAD_IMAGE;
  if (!base) {
    log("no base image is recorded for the head: its image is not built again (the brand of the restored tenant shows after `assistant install --head-image <ref>`)");
    return;
  }
  const r = await realExec(process.execPath, [join(CODE_ROOT, "deploy/overlay/build.mjs"), "--tenant", ctx.tenantId, "--base", base, "--state-dir", ctx.stateDir], { env: { ASSISTANT_OVERLAY_WORKDIR: join(ctx.stateDir, "overlay") }, inherit: true });
  if (r.code !== 0) throw new RestoreError(`stamping the restored brand on the head image failed (exit ${r.code})`);
}

