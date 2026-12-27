// restoring a backup onto an installation. The target is a fresh one (`veractl install` with the archive's tenant id, nothing yet said in
// the head): a restore replaces what an installation holds, so it refuses one that holds anything unless it is told to go on.
//
// In order, and nothing before the third step changes the machine:
//   1  the archive is read to its end (every frame's tag, every entry's checksum), so a wrong passphrase, a damaged copy or a cut-off one is found now
//   2  it is checked against this installation: the same tenant, and, unless forced, nothing in it yet (no conversation, message or file, no
//      artifact, no made browser profile, no one but the installer's accounts)
//   3  the installation stops (the project and the tenant's browsers)
//   4  the entries are applied in the order they were written: the tenant (its history first), the keys and the credentials, then a render with
//      them, then every other directory, the database (its data directory emptied so it starts again with the restored password, then
//      `mongorestore`), Hindsight's (its volume emptied so it starts and migrates again, then `pg_restore`; a copy from before Hindsight was dumped carries its volume's files instead), and the
//      volumes (emptied, then unpacked with their owners and labels)
//   5  the head's image is built again from the restored brand, and `up` starts everything and runs `doctor`
//
// Everything that touches the machine goes through `docker` (`docker.mjs`) and the injected `deps`, so the sequence is tested with fakes and
// proved against a real engine with the same code.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { retiredProblems } from "../../tenant/retired-fields.mjs";
import { openArchive, readEntry } from "./format.mjs";
import { s3Access, s3Bucket } from "./s3.mjs";
import { ContextError, installContext, HINDSIGHT_CONTAINER, MONGO_CONTAINER, BROWSER_OWNER_LABEL, BROWSER_TENANT_LABEL } from "./context.mjs";
import { resetArgs, restoreArgs, stoppedDatabaseArgs, stoppedMark } from "./hindsight-db.mjs";
import { countMemoriesArgs, emptyDatabaseArgs, loadStreamArgs, markDatabaseArgs, standingArgs } from "./outside-db.mjs";
import { DATABASE_ENV, databaseEnv, databaseUrlOf, locationOf, parseDatabaseUrl } from "../../services/memory-gate/hindsight-database.mjs";
import { BUNDLED, adoptDatabase, beginLoading, checkRecordedDatabase, claimOf, endLoading, halfRestoredDump, halfRestoredWhy, memoryUnsettled, outsideMemory, readDatabaseClaim, retireOutside, unsettledWhy } from "../update/database-stamp.mjs";
import { holdMemoryLock, memoryBusy, removeMoveDump } from "../update/state.mjs";
import { HF_HOME } from "../../services/memory-gate/hindsight-compose.mjs";
import { firstMismatch, validateManifest } from "./manifest.mjs";
import { LEGACY_EMBEDDING, renderedEmbedding, writeStamp } from "../update/reembed.mjs";
import { BACKUP_LEFT_OUT } from "../coding-data.mjs";

/** A restore that cannot go on, with the one thing to do about it. */
export class RestoreError extends Error {
  constructor(message) {
    super(message);
    this.name = "RestoreError";
  }
}

const PHASE_A = new Set(["history:tenant", "tree:tenant", "tree:config", "tree:credentials", "tree:credentials-shared"]);
const INSTALLER_ACCOUNTS = 2;
const GIT_IDENTITY = { GIT_AUTHOR_NAME: "Vera Restore", GIT_AUTHOR_EMAIL: "restore@vera.invalid", GIT_COMMITTER_NAME: "Vera Restore", GIT_COMMITTER_EMAIL: "restore@vera.invalid" };

/**
 * Lists one object of the bucket the copy names, at the store the copy names (the environment's `AWS_ENDPOINT_URL_S3` and `AWS_REGION` are where the COPY is read
 * from, which may be another store), with the environment's keys or the host's instance role.
 */
export async function checkBucket(storage, { env = process.env, fetch: fetchImpl } = {}) {
  const { credentials } = s3Access({ env, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  await s3Bucket({ bucket: storage.bucket, region: storage.region, endpoint: storage.endpoint, forcePathStyle: storage.forcePathStyle, credentials, fetch: fetchImpl }).list("", { max: 1 });
}

/** The tenant file inside the archive's tar of the tenant's directory, parsed; null when the tar holds none that reads. */
function tenantDocOf(tar, tenantId) {
  const read = spawnSync("tar", ["-xOf", "-", "--", `${tenantId}/tenant.yaml`], { input: tar, maxBuffer: 16 * 1024 * 1024 });
  if (read.status !== 0) return null;
  try {
    return parseYaml(read.stdout.toString("utf8"));
  } catch {
    return null;
  }
}

/** Reads the archive end to end and returns its manifest and the tar of its tenant's directory; throws an `ArchiveError` (wrong secret, damaged, incomplete) or a `ManifestError`. */
export async function verifyArchive({ open, secret }) {
  const reader = openArchive(await open(), secret);
  let manifest = null;
  const metas = [];
  let bytes = 0;
  const tenant = [];
  for await (const entry of reader.entries()) {
    if (manifest === null) {
      if (entry.meta.kind !== "manifest") throw new RestoreError("this backup does not start with its manifest");
      manifest = validateManifest(JSON.parse((await readEntry(entry)).toString("utf8")));
      continue;
    }
    metas.push(entry.meta);
    const keep = entry.meta.kind === "tree" && entry.meta.key === "tenant";
    for await (const chunk of entry.stream) {
      bytes += chunk.length;
      if (keep) tenant.push(chunk);
    }
  }
  if (manifest === null) throw new RestoreError("this backup has no manifest");
  const problem = firstMismatch(manifest, metas);
  if (problem) throw new RestoreError(`this backup is not consistent: ${problem}`);
  return { manifest, bytes, tenantTar: Buffer.concat(tenant) };
}

/** What makes an installation not fresh, from what was found in it. An empty list is a fresh installation. */
export function freshReasons({ counts, artifactEntries = 0, workspaceEntries = 0, madeProfiles = [], accounts = INSTALLER_ACCOUNTS }) {
  const reasons = [];
  for (const [one, many, n] of [["conversation", "conversations", counts?.conversations], ["message", "messages", counts?.messages], ["uploaded file", "uploaded files", counts?.files]]) {
    if (n > 0) reasons.push(`${n} ${n === 1 ? one : many}`);
  }
  if (counts?.users > accounts) reasons.push(`${counts.users} accounts (the installer makes at most ${accounts})`);
  if (artifactEntries > 0) reasons.push(`${artifactEntries} saved artifact${artifactEntries === 1 ? "" : "s"}`);
  if (workspaceEntries > 0) reasons.push(`${workspaceEntries} workspace folder${workspaceEntries === 1 ? "" : "s"}`);
  if (madeProfiles.length) reasons.push(`${madeProfiles.length} browser profile${madeProfiles.length === 1 ? "" : "s"} made in Settings (${madeProfiles.join(", ")})`);
  return reasons;
}

const mongoEnv = (ctx, extra = {}) => ({ MDB: ctx.mongo.db, MUSER: ctx.mongo.user ?? "", MPASS: ctx.mongo.password ?? "", ...extra });
const MONGO_ENV_FLAGS = ["-e", "MDB", "-e", "MUSER", "-e", "MPASS"];
// Asked on the container's own address, never the loopback: a data directory with no database yet is first served by a temporary mongod that listens on the loopback alone, makes the user and stops,
// and a dump loaded into that one is cut off half way.
const MONGOSH_COUNTS = 'exec mongosh --quiet --host "$(hostname -i | tr " " "\n" | grep -v : | head -n 1)" ${MUSER:+--username "$MUSER" --password "$MPASS" --authenticationDatabase admin} "$MDB" --eval \'JSON.stringify({ conversations: db.conversations.countDocuments({}), messages: db.messages.countDocuments({}), files: db.files.countDocuments({}), users: db.users.countDocuments({}) })\'';

/** The number of conversations, messages, files and accounts the head's database holds. */
export async function mongoCounts(ctx, docker) {
  const r = await docker.run(["exec", ...MONGO_ENV_FLAGS, MONGO_CONTAINER, "sh", "-c", MONGOSH_COUNTS], { env: mongoEnv(ctx) });
  if (r.code !== 0) throw new Error(`reading the head's database failed: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
  const line = r.stdout.trim().split("\n").pop();
  return JSON.parse(line);
}

async function waitFor(probe, what, timeoutMs, sleep) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch {
      // not answering yet
    }
    if (Date.now() > deadline) throw new RestoreError(`${what} did not answer within ${Math.round(timeoutMs / 1000)} seconds`);
    await sleep(1500);
  }
}

const entriesOf = (dir) => (dir && existsSync(dir) ? readdirSync(dir).length : 0);

/** Where a tree goes on this installation, and how: `whole` trees replace the directory's content, the others only the paths they carry. */
export function treeTarget(key, ctx) {
  switch (key) {
    case "tenant": return { base: ctx.tenantsRoot, secret: false };
    case "config": return { base: ctx.configHome, secret: true };
    case "credentials": return { base: ctx.credentialRoot, secret: true };
    case "credentials-shared": return { base: ctx.clientsDir, secret: true };
    case "state": return { base: ctx.stateDir, secret: false };
    case "svc-state": return { base: ctx.svcState, secret: false };
    case "skills": return { base: ctx.skillsDir ?? join(ctx.home, ".local", "share", "vera", ctx.tenantId, "skills"), secret: false };
    case "artifacts": return { base: ctx.artifactsDir ?? join(ctx.stateDir, "artifacts"), secret: false };
    case "workspace": return { base: ctx.workspaceDir, secret: false };
    case "push": return { base: ctx.pushDir, secret: false };
    case "data": return { base: ctx.dataDir, secret: false };
    // The hosted Google accounts' stores, one directory per server of the tenant file (`<server>/credentials/<address>.json`).
    case "gws-accounts": return { base: ctx.dataDir ? join(ctx.dataDir, "gws-accounts") : null, secret: true };
    default: throw new RestoreError(`this version cannot place a tree called ${key}`);
  }
}

const emptyDir = (dir) => {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
};

/**
 * @param {object} args
 * @param {() => import("node:stream").Readable} args.open - the archive file, opened afresh each call.
 * @param {import("./format.mjs").Secret} args.secret
 * @param {string} args.stateDir - the state directory of the installation to restore onto.
 * @param {ReturnType<import("./docker.mjs").createDocker>} args.docker
 * @param {{ render: () => Promise<void>, up: () => Promise<{ exitCode: number }>, buildHead: (ctx: object) => Promise<void> }} args.deps
 * @param {boolean} [args.force]
 * @param {boolean} [args.dryRun]
 * @param {boolean} [args.skipUp]
 * @param {(line: string) => void} [args.log]
 * @param {(ms: number) => Promise<void>} [args.sleep]
 */
export async function restoreBackup({ open, secret, stateDir, docker, deps, force = false, dryRun = false, skipUp = false, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  // Held until the restore ends: nothing else renders, starts, updates or copies the installation meanwhile.
  const lock = { release: () => {} };
  try {
    return await restoreLocked({ open, secret, stateDir, docker, deps, force, dryRun, skipUp, log, sleep, lock });
  } finally {
    lock.release();
  }
}

async function restoreLocked({ open, secret, stateDir, docker, deps, force, dryRun, skipUp, log, sleep, lock }) {
  // 1. the archive -----------------------------------------------------------------------------------------------------------
  log("reading the backup to its end before anything is changed ...");
  const { manifest, bytes, tenantTar } = await verifyArchive({ open, secret });
  log(`the backup is whole: ${manifest.entries.length} entries, taken ${manifest.createdAt}, of tenant ${manifest.tenantId}`);
  // Restored, a tenant file this release cannot load would fail the render with the installation already stopped and half replaced.
  const gone = retiredProblems(tenantDocOf(tenantTar, manifest.tenantId));
  if (gone.length) throw new RestoreError(`the tenant file in this backup names what this release no longer has: ${gone.join("; ")}. Restore it onto the release it was taken under (install that release, restore, change the tenant file, then update). Nothing was changed`);

  // 2. this installation -----------------------------------------------------------------------------------------------------
  let ctx;
  try {
    ctx = installContext({ stateDir });
  } catch (err) {
    if (err instanceof ContextError) throw new RestoreError(`${err.message}. A backup is restored onto an installation made by \`install.sh --id ${manifest.tenantId}\`: make one first.`);
    throw err;
  }
  if (ctx.tenantId !== manifest.tenantId) {
    throw new RestoreError(`this backup is of the tenant "${manifest.tenantId}" and this installation is "${ctx.tenantId}": install again with --id ${manifest.tenantId} (or restore onto an installation of that id)`);
  }
  const half = halfRestoredDump(ctx.stateDir);
  if (half) throw new RestoreError(`${halfRestoredWhy(half)}. Nothing was changed`);
  removeMoveDump(stateDir);
  if (memoryBusy(stateDir)) throw new RestoreError("a move or another restore of the memory is running: try again when it has finished. Nothing was changed");
  const unsettled = memoryUnsettled(stateDir);
  if (unsettled?.by === "move") throw new RestoreError(`${unsettledWhy(unsettled)}. Nothing was changed`);
  if (!force) {
    const reasons = await freshnessOf(ctx, docker, { sleep, log });
    if (reasons.length) {
      throw new RestoreError(`this installation is not empty: it holds ${reasons.join(", ")}. A restore replaces everything an installation holds. Restore onto a fresh installation (install.sh with --id ${ctx.tenantId}), or pass --force if replacing this one is what you want.`);
    }
    log("this installation is fresh");
  }
  // Hindsight's vectors belong to the model that made them. A backup whose volume was made by another model than this release configures is refused before anything is changed: restored, it
  // would answer every recall with the wrong memories and say nothing (a backup from before the model was written down is the image's own, `local:default`).
  const memory = manifest.entries.find((e) => e.kind === "postgres" || (e.kind === "volume" && e.role === "compose" && e.logical === "hindsight-data"));
  const backedUp = memory ? memory.embedding ?? LEGACY_EMBEDDING : null;
  if (backedUp !== null && backedUp !== renderedEmbedding()) {
    throw new RestoreError(`the memory in this backup was embedded with ${backedUp} and this release configures ${renderedEmbedding()}, so every recall of the restored memory would answer with the wrong memories. Restore it onto the release it was taken under (install that release, restore, then update), or restore a backup taken since this release`);
  }
  // The same for the Hindsight that made a dump: its migrations built the schema in the dump, and a Hindsight of another release migrates an empty database to another one. The dump is loaded
  // only into the release that made it; to go to a newer one, install the old, restore, then update (the update migrates the data).
  const dumped = manifest.entries.find((e) => e.kind === "postgres");
  if (dumped && dumped.hindsightImage !== ctx.hindsightImage) {
    throw new RestoreError(`the memory in this backup was dumped from ${dumped.hindsightImage ?? "a Hindsight the backup does not name"} and this release runs ${ctx.hindsightImage ?? "no Hindsight"}, which would migrate a new database to another schema than the dump's. Restore it onto the release it was taken under (install that release, restore, then update)`);
  }
  // Files in a bucket are not in the copy: the bucket has to be there, and answer, before anything here is changed.
  if (manifest.storage?.kind === "azure-blob") log(`the files of this installation are not in the backup: they are in the Azure container ${manifest.storage.container}${manifest.storage.account ? ` of the account ${manifest.storage.account}` : ""}, which must still hold what it held on ${manifest.createdAt} (it is not checked here)`);
  if (manifest.storage?.kind === "s3") {
    const { bucket, region, endpoint } = manifest.storage;
    log(`the files of this installation are not in the backup: they are in the bucket ${bucket} (${endpoint ?? `AWS, ${region}`}), which must still hold what it held on ${manifest.createdAt}`);
    try {
      await (deps.checkBucket ?? checkBucket)(manifest.storage);
    } catch (err) {
      throw new RestoreError(`${err.message}. Give this restore access to the bucket (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or the host's instance role) and try again: nothing was changed`);
    }
    log(`the bucket ${bucket} answers`);
  }
  if (dryRun) {
    log(`[dry-run] would stop the installation, replace ${manifest.entries.map((e) => `${e.kind}:${e.key}`).join(", ")}, then start it again`);
    return { manifest, applied: [], skipped: [], bytes, dryRun: true };
  }

  lock.release = holdMemoryLock(stateDir);
  // Where the memory was, and how it was reached and claimed, before the restore says anything else: what it leaves behind is marked at the end.
  const wasEnv = join(stateDir, "hindsight.env");
  const wasUrl = existsSync(wasEnv) ? databaseUrlOf(readFileSync(wasEnv, "utf8")) : null;
  const wasClaim = readDatabaseClaim(stateDir);
  // From here until the memory is whole again nothing serves it: said before anything of it is touched.
  const was = outsideMemory(stateDir) ?? BUNDLED;
  const goes = memory?.database ?? BUNDLED;
  if (backedUp !== null) {
    const said = (place) => (place === BUNDLED ? "the bundled Postgres" : `the database ${place}`);
    if (was !== goes) log(`this restore changes where the memory is: from ${said(was)} to ${said(goes)}`);
    beginLoading(stateDir, { by: "restore", from: was, to: goes });
  }

  // 3. stop ------------------------------------------------------------------------------------------------------------------
  log("stopping the installation ...");
  await docker.run([...ctx.composeArgs, "stop"]);
  const browsers = await docker.runningWithLabels({ [BROWSER_TENANT_LABEL]: ctx.tenantId });
  await docker.stop(browsers);
  // The memory that is about to be put in is the one this model made, and it is where the backup's was: say both, before the render that checks them.
  if (backedUp !== null) {
    writeStamp(stateDir, backedUp);
    adoptDatabase(stateDir, memory.database ?? null, memory.claim);
  }

  // 4. apply -----------------------------------------------------------------------------------------------------------------
  const applied = [];
  const skipped = [];
  const state = { ctx, rendered: false, historyImported: false };
  const reader = openArchive(await open(), secret);
  let first = true;
  for await (const entry of reader.entries()) {
    if (first) {
      first = false;
      await entry.drain();
      continue;
    }
    const id = `${entry.meta.kind}:${entry.meta.key}`;
    if (!PHASE_A.has(id) && !state.rendered) await boundary(state, deps, log);
    log(`restoring ${id} ...`);
    const note = await applyEntry(entry, state, { docker, log, sleep, force });
    if (note) skipped.push(`${id}: ${note}`);
    else applied.push(id);
  }
  if (!state.rendered) await boundary(state, deps, log);
  if (backedUp !== null) {
    if (was !== goes) await abandon({ url: wasUrl, claim: wasClaim ?? claimOf(stateDir), ctx: state.ctx, docker, log });
    endLoading(stateDir, goes);
  }

  // 5. start -----------------------------------------------------------------------------------------------------------------
  if (skipUp) {
    log("--skip-up: everything is restored; nothing was started");
  } else {
    log("building the head's image from the restored brand ...");
    await deps.buildHead(state.ctx);
    log("starting the installation ...");
    const up = await deps.up();
    if (up.exitCode !== 0) throw new RestoreError("everything was restored and the installation came up, but `doctor` reports failures (above)");
  }
  return { manifest, applied, skipped, bytes, ctx: state.ctx };
}

/** What is already in the installation, as reasons it is not fresh. Starts the database when it is not running (it has to be asked). */
export async function freshnessOf(ctx, docker, { sleep, log = () => {} }) {
  if (!(await docker.isRunning(MONGO_CONTAINER))) {
    log("starting the database to see whether the installation is empty ...");
    await docker.must([...ctx.composeArgs, "up", "-d", "mongodb"], "starting the database");
  }
  const counts = await waitFor(() => mongoCounts(ctx, docker), "the head's database", 120_000, sleep);
  const made = (await docker.listVolumes({ [BROWSER_OWNER_LABEL]: "true", [BROWSER_TENANT_LABEL]: ctx.tenantId, "com.vera.browser.created": "true" })).map((v) => v.replace(/^.*--(.+)--profile$/, "$1"));
  return freshReasons({ counts, artifactEntries: entriesOf(ctx.artifactsDir), workspaceEntries: entriesOf(ctx.workspaceDir), madeProfiles: made });
}

/** After the tenant, the keys and the credentials are in: render with them, and read where everything goes from what the render wrote. */
async function boundary(state, deps, log) {
  state.rendered = true;
  log("rendering with the restored tenant and credentials ...");
  await deps.render();
  state.ctx = installContext({ stateDir: state.ctx.stateDir });
}

async function applyEntry(entry, state, { docker, log, sleep, force }) {
  const { meta } = entry;
  const ctx = state.ctx;
  switch (meta.kind) {
    case "history": {
      await restoreHistory(entry, ctx, docker);
      state.historyImported = true;
      return null;
    }
    case "tree": {
      const { base, secret } = treeTarget(meta.key, ctx);
      if (!base) {
        await entry.drain();
        return "this installation has nowhere to put it";
      }
      mkdirSync(base, { recursive: true, mode: secret ? 0o700 : 0o755 });
      // A tenant's own directory is replaced; with its history in place the files are laid over the committed ones.
      if (meta.whole) emptyDir(base);
      else if (meta.key === "tenant") {
        if (!state.historyImported) rmSync(join(base, ctx.tenantId), { recursive: true, force: true });
      } else for (const p of meta.paths ?? []) rmSync(join(base, p), { recursive: true, force: true });
      // An older backup may carry what a backup no longer does (the coding work's run records, the sealed GitHub App records): it is read past, not put back.
      const skip = (BACKUP_LEFT_OUT[meta.key] ?? []).map((e) => `--exclude=${e}`);
      await docker.sink(["-C", base, "--no-same-owner", ...skip, "-xpf", "-"], `restoring ${meta.key}`, entry.stream, { cmd: "tar" });
      if (secret) secureDirs(base, meta);
      if (meta.key === "tenant") await commitTenant(ctx, docker);
      return null;
    }
    case "mongo": {
      await restoreMongo(entry, ctx, docker, { log, sleep });
      return null;
    }
    case "postgres": {
      const envFile = join(ctx.stateDir, "hindsight.env");
      const url = existsSync(envFile) ? databaseUrlOf(readFileSync(envFile, "utf8")) : null;
      if (url) return restoreOutside(entry, url, ctx, docker, { log, force });
      await restorePostgres(entry, ctx, docker, { log, sleep });
      return null;
    }
    case "volume": {
      await restoreVolume(entry, ctx, docker);
      return null;
    }
    default:
      await entry.drain();
      return `this version does not restore a ${meta.kind}`;
  }
}

/** A directory that carries a secret is private, the ones `tar` made for a listed path included. */
function secureDirs(base, meta) {
  chmodSync(base, 0o700);
  for (const p of meta.paths ?? []) {
    // The directories above the path, and the path itself when it is a directory (the vault's ring of retired keys is one).
    const parts = p.split("/");
    for (let i = 1; i <= parts.length; i += 1) {
      const dir = join(base, ...parts.slice(0, i));
      if (existsSync(dir) && statSync(dir).isDirectory()) chmodSync(dir, 0o700);
    }
  }
}

const git = (docker, tenantsRoot, args, { input, env } = {}) => docker.run(["-C", tenantsRoot, "-c", "safe.directory=*", ...args], { cmd: "git", input, env });

async function restoreHistory(entry, ctx, docker) {
  const { tenantsRoot, tenantId } = ctx;
  const branch = /^[A-Za-z0-9._/-]{1,100}$/.test(entry.meta.branch ?? "") ? entry.meta.branch : "main";
  mkdirSync(tenantsRoot, { recursive: true });
  rmSync(join(tenantsRoot, ".git"), { recursive: true, force: true });
  rmSync(join(tenantsRoot, tenantId), { recursive: true, force: true });
  const init = await git(docker, tenantsRoot, ["init", "-q", "-b", branch]);
  if (init.code !== 0) throw new RestoreError(`git init failed: ${init.stderr.trim()}`);
  await docker.sink(["-C", tenantsRoot, "-c", "safe.directory=*", "fast-import", "--quiet"], "restoring the tenant's history", entry.stream, { cmd: "git" });
  const reset = await git(docker, tenantsRoot, ["reset", "-q", "--hard"]);
  if (reset.code !== 0) throw new RestoreError(`checking out the tenant's history failed: ${reset.stderr.trim()}`);
}

/** Whatever the files say that the history does not: one commit, so that the Settings area's history starts from what the owner had. */
async function commitTenant(ctx, docker) {
  if (!existsSync(join(ctx.tenantsRoot, ".git"))) {
    const init = await git(docker, ctx.tenantsRoot, ["init", "-q", "-b", "main"]);
    if (init.code !== 0) throw new RestoreError(`git init failed: ${init.stderr.trim()}`);
  }
  await git(docker, ctx.tenantsRoot, ["add", "-A", "."], { env: GIT_IDENTITY });
  const staged = await git(docker, ctx.tenantsRoot, ["diff", "--cached", "--quiet"], { env: GIT_IDENTITY });
  if (staged.code !== 0) {
    const done = await git(docker, ctx.tenantsRoot, ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "restore: the tenant as it was backed up"], { env: GIT_IDENTITY });
    if (done.code !== 0) throw new RestoreError(`committing the restored tenant failed: ${done.stderr.trim()}`);
  }
}

/** The data directory of the database is emptied so that it starts again with the restored password (the image makes its one user only on an empty one), then the dump is loaded. */
async function restoreMongo(entry, ctx, docker, { log, sleep }) {
  const dbDir = join(ctx.dataDir, "mongo");
  mkdirSync(dbDir, { recursive: true });
  await docker.removeContainers([MONGO_CONTAINER]);
  emptyDir(dbDir);
  await docker.must([...ctx.composeArgs, "up", "-d", "mongodb"], "starting the database");
  await waitFor(() => mongoCounts(ctx, docker), "the head's database", 180_000, sleep);
  log("loading the head's database ...");
  const script = 'exec mongorestore --quiet --archive --gzip --drop --host 127.0.0.1 --port 27017 --nsInclude "$MDB.*" ${MUSER:+--username "$MUSER" --password "$MPASS" --authenticationDatabase admin}';
  await docker.sink(["exec", "-i", ...MONGO_ENV_FLAGS, MONGO_CONTAINER, "sh", "-c", script], "loading the head's database", entry.stream, { env: mongoEnv(ctx, { MDB: entry.meta.db ?? ctx.mongo.db }) });
  await docker.stop([MONGO_CONTAINER]);
}

/** Marks the memory a restore left behind as `retired` (`retireOutside`); one that cannot be reached is said, and the restore goes on. */
async function abandon({ url, claim, ctx, docker, log }) {
  try {
    if (url) await retireOutside({ url, claim, tenant: ctx.tenantId, project: ctx.project, exec: (args, options) => docker.run(args, options) });
    else {
      const steps = stoppedMark({ claim, tenant: ctx.tenantId, state: "retired" });
      const marked = await docker.run(stoppedDatabaseArgs({ image: ctx.hindsightImage, volume: `${ctx.project}_hindsight-data`, steps }));
      if (marked.code !== 0) throw new Error(marked.stderr.trim().slice(-300));
    }
  } catch (err) {
    log(`warning: the memory left behind could not be marked so (${err.message}): do not point memory.database back at it`);
  }
}

/**
 * The memory on an outside database: emptied by the application's role and loaded from the dump, with Hindsight stopped. The database is checked first as `up` checks it, so one that
 * is another installation's, holds something else or has another session on it is refused, forced or not. One that already serves memories is left as it is unless the restore is
 * forced: it outlives the machine, so what it holds is likely newer than the copy. One left behind by a move holds older memories and is only ever replaced; one an earlier restore did
 * not finish loading is loaded again.
 * @returns {Promise<string | null>} what was not restored and why, or null
 */
async function restoreOutside(entry, url, ctx, docker, { log, force }) {
  const env = databaseEnv(url);
  const where = locationOf(parseDatabaseUrl(url, DATABASE_ENV));
  // Hindsight's container, made and not started, brings the bridge the client containers sit on.
  await docker.must([...ctx.composeArgs, "create", "hindsight"], "making Hindsight's container");
  const claim = claimOf(ctx.stateDir);
  await checkRecordedDatabase({ state: ctx.stateDir, url, tenant: ctx.tenantId, project: ctx.project, alone: true, states: ["serving", "loading", "retired"], exec: (args, options) => docker.run(args, options) }).catch((err) => {
    throw new RestoreError(`${err.message}. Nothing in it was changed`);
  });
  const answer = async (args, what) => (await docker.must(args, what, { env })).stdout.trim();
  const standing = await answer(standingArgs(), `asking the database ${where} how it stands`);
  const counted = await answer(countMemoriesArgs(), `asking the database ${where} what it holds`);
  const held = Number(counted || NaN);
  if (!Number.isInteger(held)) throw new RestoreError(`the database ${where} did not say what it holds: ${counted.slice(0, 200)}. Nothing in it was changed`);
  if (held > 0 && standing !== "loading") {
    if (!force) {
      if (standing === "retired") throw new RestoreError(`the database ${where} was left behind by a move, and the ${held} memories it holds are older than the ones in use: --force replaces them with this copy's. Nothing in it was changed`);
      await entry.drain();
      return `the database ${where} holds ${held} memories, left as they are: it outlives an installation, so they may be newer than this copy (--force replaces them with it)`;
    }
    log(`the database ${where} holds ${held} memories: replaced (--force)`);
  }
  log(`loading the memory into ${where} ...`);
  await docker.must(emptyDatabaseArgs({ claim, tenant: ctx.tenantId }), `emptying the database ${where}`, { env });
  await docker.sink(loadStreamArgs(env.PGDATABASE), `loading the database ${where}`, entry.stream, { env });
  await docker.must(markDatabaseArgs({ claim, tenant: ctx.tenantId, state: "serving" }), `marking the database ${where}`, { env });
  return null;
}

/**
 * Hindsight's volume is emptied and Hindsight started on it, so that it makes its database and migrates it as it does on a first start; once it answers (a migration is over), that database
 * is emptied and the dump is loaded into it (`hindsight-db.mjs`). A dump that does not load fails the restore. Hindsight is stopped again: the `up` that ends the restore starts it, on the
 * restored data. The embedding model it downloads on that first start is not in the copy.
 */
async function restorePostgres(entry, ctx, docker, { log, sleep }) {
  await freshHindsightDatabase(ctx, docker, { log, sleep });
  log("loading Hindsight's database ...");
  await docker.must(resetArgs(), "emptying the database Hindsight migrated");
  await docker.sink(restoreArgs(), "loading Hindsight's database", entry.stream);
  await docker.stop([HINDSIGHT_CONTAINER]);
}

/** The bundled database made again on an emptied volume by a Hindsight that migrated it, which is left running. The `up` needs `hindsight.env` to name no outside database. */
export async function freshHindsightDatabase(ctx, docker, { log, sleep }) {
  const volume = `${ctx.project}_hindsight-data`;
  if ((await docker.volumeLabels(volume)) !== null) {
    await docker.removeContainers([HINDSIGHT_CONTAINER]);
    /* The model's cache stays: a host whose model came from local files could not download it again. */
    await docker.emptyVolume(volume, ctx.helperImage, { keep: basename(HF_HOME) });
  }
  await docker.must([...ctx.composeArgs, "up", "-d", "hindsight"], "starting Hindsight");
  log("waiting for Hindsight to make its database (it downloads its embedding model the first time) ...");
  await waitFor(() => docker.healthOf(HINDSIGHT_CONTAINER).then((h) => h === "healthy"), "Hindsight", 900_000, sleep);
}

async function restoreVolume(entry, ctx, docker) {
  const { meta } = entry;
  const name = meta.role === "compose" ? `${ctx.project}_${meta.logical}` : meta.role === "extra" ? `${ctx.project}_${meta.logical}` : meta.volume;
  const labels = meta.role === "browser" ? meta.labels ?? {} : { "com.docker.compose.project": ctx.project, "com.docker.compose.volume": meta.logical ?? meta.key };
  if ((await docker.volumeLabels(name)) === null) await docker.createVolume(name, labels);
  await docker.tarVolumeIn(name, ctx.helperImage, entry.stream);
}
