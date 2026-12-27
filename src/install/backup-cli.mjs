// `veractl backup` and `veractl restore`. Like `veractl install`, these have a parser of their own: their flags are answers about where a
// copy goes and what opens it, and a secret (a passphrase) is never an argument: it comes from a file, from `VERA_BACKUP_PASSPHRASE` or from a prompt
// that does not echo it.
//
//   veractl backup  [--tenant <id>] [--root <dir>] [--out <dir> | s3://bucket/prefix[?region=<r>]] [--passphrase-file <f> | --key-file <f> | --new-key-file <f>] [--dry-run]
//   veractl restore <archive> [--tenant <id>] [--root <dir>] [<secret flags>] [--force] [--dry-run] [--skip-up]
import { holdMaintenance } from "../shared/maintenance.mjs";
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openSync, readSync, closeSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { createDocker } from "./backup/docker.mjs";
import { ArchiveError, keyFingerprint, parseKeyText, secretKindOf } from "./backup/format.mjs";
import { archiveName } from "./backup/manifest.mjs";
import { restoreBackup, RestoreError } from "./backup/restore.mjs";
import { backupDirectory, badDestination } from "./backup/sink.mjs";
import { filesInBucket, isS3Url, s3Access, s3Archive, s3CopyUrl, S3Error } from "./backup/s3.mjs";
import { BackupError, writeBackup } from "./backup/run.mjs";
import { ContextError, installContext, readTenantFile, tenantsUnder } from "./backup/context.mjs";
import { installPlan } from "./backup/sources.mjs";
import { holdBackupLock, rekeyRunning, updateRunning } from "./update/state.mjs";
import { layoutFor, startVoiceBrowsers } from "./install.mjs";
import { BROWSER_MASTER_FILE, credentialPlan } from "./scaffold.mjs";
import { ensureCredentials } from "./secrets.mjs";
import { credentialRootFor } from "../render/render-env.mjs";
import { withoutOwned } from "./render-compose.mjs";
import { realExec } from "./cli.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CODE_ROOT = join(HERE, "..", "..");
const DEFAULT_ROOT = "/srv/vera";
export const PASSPHRASE_ENV = "VERA_BACKUP_PASSPHRASE";

export const BACKUP_USAGE = `usage: veractl backup [--tenant <id>] [--root <dir>] [--out <dir> | s3://bucket/prefix] [--passphrase-file <file> | --key-file <file> | --new-key-file <file>] [--dry-run]
       veractl restore <archive | s3://bucket/prefix/file> [--tenant <id>] [--root <dir>] [--passphrase-file <file> | --key-file <file>] [--force] [--dry-run] [--skip-up]

A copy is encrypted with a passphrase (from --passphrase-file, ${PASSPHRASE_ENV}, or asked for) or with a key file you hold
(--new-key-file makes one; --key-file uses one). The secret is never written next to the copy.
A bucket is reached with AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, else the tenant's storage keys, else the host's instance role;
?region=<region> at the end of the bucket's address names its region (else AWS_REGION, else that of storage.files); AWS_ENDPOINT_URL_S3 names another store.`;

export class UsageError extends Error {}

const VALUE_FLAGS = ["--tenant", "--root", "--out", "--passphrase-file", "--key-file", "--new-key-file"];
const BOOL_FLAGS = ["--force", "--dry-run", "--skip-up", "--help"];

/** @param {string[]} argv - the arguments after `backup` or `restore`. */
export function parseBackupArgs(command, argv) {
  const opts = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (VALUE_FLAGS.includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      i += 1;
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      opts[key] = value;
    } else if (BOOL_FLAGS.includes(arg)) {
      opts[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
    } else if (arg.startsWith("--")) {
      throw new UsageError(`unknown option ${arg}`);
    } else positionals.push(arg);
  }
  if (opts.help) return { command, opts, archive: undefined };
  if (command === "backup") {
    if (positionals.length) throw new UsageError(`backup: unexpected argument "${positionals[0]}"`);
  } else {
    if (positionals.length !== 1) throw new UsageError("restore: name the archive to restore");
    for (const flag of ["out", "newKeyFile"]) if (opts[flag]) throw new UsageError(`restore does not take --${flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  const given = [opts.passphraseFile, opts.keyFile, opts.newKeyFile].filter(Boolean).length;
  if (given > 1) throw new UsageError("name one of --passphrase-file, --key-file and --new-key-file");
  return { command, opts, archive: positionals[0] };
}

/** A prompt that does not echo what is typed when `secret` is set. */
export function makeAsk(stdin = process.stdin, stdout = process.stdout) {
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

/** The installation a command is about: `--root` (or `$VERA_ROOT`, default /srv/vera) and its tenant (`--tenant`, or the one the root holds). */
export function resolveRootAndTenant(opts, env) {
  const root = resolve(opts.root ?? env.VERA_ROOT ?? DEFAULT_ROOT);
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

/** `secretKindOfFile` of a stream: the header's bytes, then the stream is dropped. */
async function secretKindOfStream(stream) {
  let head = Buffer.alloc(0);
  for await (const chunk of stream) {
    head = Buffer.concat([head, chunk]);
    if (head.length >= 4096) break;
  }
  return secretKindOf(head.subarray(0, 4096));
}

/**
 * @param {string[]} argv - the arguments after `backup`.
 * @param {{ env?: NodeJS.ProcessEnv, log?: (line: string) => void }} [deps]
 */
export async function runBackupCommand(argv, { env = process.env, log = console.log } = {}) {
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
  let releaseLock = null;
  try {
    const where = resolveRootAndTenant(opts, env);
    const ctx = installContext({ stateDir: where.stateDir });
    const bucket = isS3Url(opts.out);
    const outDir = bucket ? opts.out.replace(/\/+$/, "") : resolve(opts.out ?? join(ctx.home, "backups"));
    const problem = badDestination(outDir);
    if (problem) throw new UsageError(problem);
    // A dry run reads nothing and writes nothing, so it asks for no secret.
    const secret = opts.dryRun ? null : await resolveSecret(opts, { mode: "write", outDir: bucket ? undefined : outDir, env, ask: prompt?.ask, log });
    // An update stops Hindsight and rewrites its volume (a re-embed can take half an hour): a backup read meanwhile would hold half of one.
    // The lock first, then the look at the updater: an update that starts at the same moment sees the lock, and each refuses the other.
    if (!opts.dryRun) releaseLock = holdBackupLock(ctx.stateDir);
    if (!opts.dryRun && updateRunning(ctx.stateDir)) throw new UsageError("an update is running (its progress is in `veractl version` and the Settings area): a backup would read the volumes it is changing. Try again when it has finished");
    if (!opts.dryRun && rekeyRunning(ctx.stateDir)) throw new UsageError("the vault's keys are being changed (`veractl vault`): a backup taken now could hold values its keys cannot open. Try again when it has finished");
    const steps = await installPlan(ctx, { docker });
    if (opts.dryRun) {
      log(`[dry-run] a backup of tenant ${ctx.tenantId} would hold:`);
      for (const s of steps) log(`  ${s.meta.kind}:${s.meta.key}`);
      log("nothing is stopped while it is copied.");
      return 0;
    }
    const name = archiveName(ctx.tenantId);
    const dir = backupDirectory({ dir: outDir, docker, image: ctx.helperImage, s3: s3Access({ env, tenant: ctx.tenant, clientsDir: ctx.clientsDir }) });
    // A bucket that cannot be listed is told before anything is read.
    if (bucket) {
      const unreachable = await dir.probe();
      if (unreachable) throw new BackupError(unreachable);
    }
    const storage = filesInBucket(ctx.tenant);
    const sink = dir.open(name);
    let result;
    let bytes;
    // `finish` can fail too (a bucket's last part): what it leaves behind is abandoned like the rest.
    try {
      result = await writeBackup({ about: { tenantId: ctx.tenantId, storage }, steps, sink: sink.stream, secret, log });
      ({ bytes } = await sink.finish());
    } catch (err) {
      await sink.abort();
      throw err;
    }
    log("");
    log(`Backup written: ${bucket ? s3CopyUrl(outDir, name) : join(outDir, name)} (${(bytes / 1024 / 1024).toFixed(1)} MiB, ${result.manifest.entries.length} entries).`);
    if (storage) log(`The files of this installation are not in it: they stay in ${storage.bucket ? `the bucket ${storage.bucket}` : `the Azure container ${storage.container}`}, which a restore needs as it is now.`);
    if (result.warnings.length) log(`${result.warnings.length} part${result.warnings.length === 1 ? "" : "s"} changed while ${result.warnings.length === 1 ? "it was" : "they were"} read, since the services kept running (${result.warnings.map((w) => w.entry).join(", ")}): the copy is whole, but a file written at that moment can be torn. Take another when nobody is using them if that matters.`);
    log(secret.key ? `It is opened with the key file (fingerprint ${keyFingerprint(secret.key)}), which is not stored anywhere by this command.` : "It is opened with the passphrase you gave, which is not stored anywhere.");
    log("Keep that secret somewhere that is not this machine: without it the copy cannot be opened, and nothing can recover it.");
    return 0;
  } catch (err) {
    if (err instanceof UsageError) { console.error(`${err.message}\n${BACKUP_USAGE}`); return 2; }
    if (err instanceof BackupError || err instanceof ContextError || err instanceof ArchiveError || err instanceof S3Error) { console.error(`backup: ${err.message}`); return 1; }
    throw err;
  } finally {
    releaseLock?.();
    prompt?.close();
  }
}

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
    const remote = isS3Url(archive);
    if (!remote && (!existsSync(archive) || !statSync(archive).isFile())) throw new UsageError(`${archive} is not a file`);
    // The store of a copy in a bucket is the environment's (keys, region, address) or the host's role: the installation being restored onto has nothing of the old one yet.
    const open = remote ? s3Archive({ url: archive, access: s3Access({ env }) }) : () => createReadStream(archive);
    const kind = remote ? await secretKindOfStream(await open()) : secretKindOfFile(archive);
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
    // A restore stops and rewrites what runs: the installation's own check is told for as long as it takes.
    const done = opts.dryRun ? () => {} : holdMaintenance(stateDir, "restore");
    const result = await restoreBackup({ open, secret, stateDir, docker, deps, force: opts.force, dryRun: opts.dryRun, skipUp: opts.skipUp, log }).finally(done);
    if (result.dryRun) return 0;
    log("");
    log(`Restored ${result.applied.length} parts of tenant ${id}.`);
    for (const s of result.skipped) log(`  not restored, ${s}`);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) { console.error(`${err.message}\n${BACKUP_USAGE}`); return 2; }
    if (err instanceof ArchiveError || err instanceof RestoreError || err instanceof ContextError || err instanceof S3Error || err?.name === "ManifestError") { console.error(`restore: ${err.message}`); return 1; }
    throw err;
  } finally {
    prompt?.close();
  }
}

/**
 * The credentials the restored tenant names that the archive did not carry, made the way the installer makes them for a tenant it finds (`credentialPlan`, `ensureCredentials`):
 * a browser voice's bearer is derived from the master secret that came with the copy (one made from another master, the scaffold's, is made again), a key an installation generates is generated, and a vendor's token it cannot make is a marker, reported.
 * The render that follows stops at the first credential with no file, so none is left out. Every credential that exists is kept.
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
  const base = existsSync(baseFile) ? readFileSync(baseFile, "utf8").trim() : env.VERA_HEAD_IMAGE;
  if (!base) {
    log("no base image is recorded for the head: its image is not built again (the brand of the restored tenant shows after `veractl install --head-image <ref>`)");
    return;
  }
  const r = await realExec(process.execPath, [join(CODE_ROOT, "deploy/overlay/build.mjs"), "--tenant", ctx.tenantId, "--base", base, "--state-dir", ctx.stateDir], { env: { VERA_OVERLAY_WORKDIR: join(ctx.stateDir, "overlay") }, inherit: true });
  if (r.code !== 0) throw new RestoreError(`stamping the restored brand on the head image failed (exit ${r.code})`);
}

