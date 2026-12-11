// LOR-778: restoring a backup onto an installation. The target is a fresh one (`assistant install` with the archive's tenant id, nothing yet said in
// the head): a restore replaces what an installation holds, so it refuses one that holds anything unless it is told to go on.
//
// In order, and nothing before the third step changes the machine:
//   1  the archive is read to its end (every frame's tag, every entry's checksum), so a wrong passphrase, a damaged copy or a cut-off one is found now
//   2  it is checked against this installation: the same tenant, and, unless forced, nothing in it yet (no conversation, message or file, no
//      artifact, no made browser profile, no one but the installer's accounts)
//   3  the installation stops (the project and the tenant's browsers)
//   4  the entries are applied in the order they were written: the tenant (its history first), the keys and the credentials, then a render with
//      them, then every other directory, the database (its data directory emptied so it starts again with the restored password, then
//      `mongorestore`), and the volumes (emptied, then unpacked with their owners and labels)
//   5  the head's image is built again from the restored brand, and `up` starts everything and runs `doctor`
//
// Everything that touches the machine goes through `docker` (`docker.mjs`) and the injected `deps`, so the sequence is tested with fakes and
// proved against a real engine with the same code.
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { openArchive, readEntry } from "./format.mjs";
import { ContextError, installContext, MONGO_CONTAINER, BROWSER_OWNER_LABEL, BROWSER_TENANT_LABEL, readTenantFile } from "./context.mjs";
import { firstMismatch, validateManifest } from "./manifest.mjs";

/** A restore that cannot go on, with the one thing to do about it. */
export class RestoreError extends Error {
  constructor(message) {
    super(message);
    this.name = "RestoreError";
  }
}

/** The uid of the user Chrome runs as in the browser image (`deploy/browser-container/Dockerfile`): a profile imported from another machine is made theirs. */
export const BROWSER_UID = 10001;
const PHASE_A = new Set(["history:tenant", "tree:tenant", "tree:config", "tree:credentials", "tree:credentials-shared"]);
const INSTALLER_ACCOUNTS = 2;
const GIT_IDENTITY = { GIT_AUTHOR_NAME: "Assistant Restore", GIT_AUTHOR_EMAIL: "restore@assistant.invalid", GIT_COMMITTER_NAME: "Assistant Restore", GIT_COMMITTER_EMAIL: "restore@assistant.invalid" };

/** Reads the archive end to end and returns its manifest; throws an `ArchiveError` (wrong secret, damaged, incomplete) or a `ManifestError`. */
export async function verifyArchive({ open, secret }) {
  const reader = openArchive(open(), secret);
  let manifest = null;
  const metas = [];
  let bytes = 0;
  for await (const entry of reader.entries()) {
    if (manifest === null) {
      if (entry.meta.kind !== "manifest") throw new RestoreError("this backup does not start with its manifest");
      manifest = validateManifest(JSON.parse((await readEntry(entry)).toString("utf8")));
      continue;
    }
    metas.push(entry.meta);
    for await (const chunk of entry.stream) bytes += chunk.length;
  }
  if (manifest === null) throw new RestoreError("this backup has no manifest");
  const problem = firstMismatch(manifest, metas);
  if (problem) throw new RestoreError(`this backup is not consistent: ${problem}`);
  return { manifest, bytes };
}

/** What makes an installation not fresh, from what was found in it. An empty list is a fresh installation. */
export function freshReasons({ counts, artifactEntries = 0, madeProfiles = [], accounts = INSTALLER_ACCOUNTS }) {
  const reasons = [];
  for (const [one, many, n] of [["conversation", "conversations", counts?.conversations], ["message", "messages", counts?.messages], ["uploaded file", "uploaded files", counts?.files]]) {
    if (n > 0) reasons.push(`${n} ${n === 1 ? one : many}`);
  }
  if (counts?.users > accounts) reasons.push(`${counts.users} accounts (the installer makes at most ${accounts})`);
  if (artifactEntries > 0) reasons.push(`${artifactEntries} saved artifact${artifactEntries === 1 ? "" : "s"}`);
  if (madeProfiles.length) reasons.push(`${madeProfiles.length} browser profile${madeProfiles.length === 1 ? "" : "s"} made in Settings (${madeProfiles.join(", ")})`);
  return reasons;
}

const mongoEnv = (ctx, extra = {}) => ({ MDB: ctx.mongo.db, MUSER: ctx.mongo.user ?? "", MPASS: ctx.mongo.password ?? "", ...extra });
const MONGO_ENV_FLAGS = ["-e", "MDB", "-e", "MUSER", "-e", "MPASS"];
const MONGOSH_COUNTS = 'exec mongosh --quiet --host 127.0.0.1 ${MUSER:+--username "$MUSER" --password "$MPASS" --authenticationDatabase admin} "$MDB" --eval \'JSON.stringify({ conversations: db.conversations.countDocuments({}), messages: db.messages.countDocuments({}), files: db.files.countDocuments({}), users: db.users.countDocuments({}) })\'';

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
    case "skills": return { base: ctx.skillsDir ?? join(ctx.home, ".local", "share", "assistant", ctx.tenantId, "skills"), secret: false };
    case "artifacts": return { base: ctx.artifactsDir ?? join(ctx.stateDir, "artifacts"), secret: false };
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
  // 1. the archive -----------------------------------------------------------------------------------------------------------
  log("reading the backup to its end before anything is changed ...");
  const { manifest, bytes } = await verifyArchive({ open, secret });
  log(`the backup is whole: ${manifest.entries.length} entries, taken ${manifest.createdAt}, ${manifest.source.kind === "devbox" ? "imported from a devbox layout" : "from an installation"} of tenant ${manifest.tenantId}`);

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
  if (!force) {
    const reasons = await freshnessOf(ctx, docker, { sleep, log });
    if (reasons.length) {
      throw new RestoreError(`this installation is not empty: it holds ${reasons.join(", ")}. A restore replaces everything an installation holds. Restore onto a fresh installation (install.sh with --id ${ctx.tenantId}), or pass --force if replacing this one is what you want.`);
    }
    log("this installation is fresh");
  }
  if (dryRun) {
    log(`[dry-run] would stop the installation, replace ${manifest.entries.map((e) => `${e.kind}:${e.key}`).join(", ")}, then start it again`);
    return { manifest, applied: [], skipped: [], bytes, dryRun: true };
  }

  // The browser the installation was made with: a devbox's tenant has none, and its Chrome profiles are put into profile volumes made the way this installation makes them.
  const installedBrowser = readTenantFile(ctx.tenantDir).containerBrowser ?? null;

  // 3. stop ------------------------------------------------------------------------------------------------------------------
  log("stopping the installation ...");
  await docker.run([...ctx.composeArgs, "stop"]);
  const browsers = await docker.runningWithLabels({ [BROWSER_TENANT_LABEL]: ctx.tenantId });
  await docker.stop(browsers);

  // 4. apply -----------------------------------------------------------------------------------------------------------------
  const applied = [];
  const skipped = [];
  const state = { ctx, rendered: false, historyImported: false, composeProfile: true, installedBrowser };
  const reader = openArchive(open(), secret);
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
    const note = await applyEntry(entry, state, manifest, { docker, log, sleep });
    if (note) skipped.push(`${id}: ${note}`);
    else applied.push(id);
  }
  if (!state.rendered) await boundary(state, deps, log);

  // 5. start -----------------------------------------------------------------------------------------------------------------
  if (!state.composeProfile) {
    log("the restored tenant is not on the compose profile (it is the devbox's): nothing was started. Make the tenant a compose install (`deploy.profile: compose`), run `install.sh` again to make the credentials it now needs, then `assistant up`.");
  } else if (skipUp) {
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
  const made = (await docker.listVolumes({ [BROWSER_OWNER_LABEL]: "true", [BROWSER_TENANT_LABEL]: ctx.tenantId, "com.assistant.browser.created": "true" })).map((v) => v.replace(/^.*--(.+)--profile$/, "$1"));
  return freshReasons({ counts, artifactEntries: entriesOf(ctx.artifactsDir), madeProfiles: made });
}

/** After the tenant, the keys and the credentials are in: render with them, and read where everything goes from what the render wrote. */
async function boundary(state, deps, log) {
  state.rendered = true;
  const tenant = readTenantFile(state.ctx.tenantDir);
  state.composeProfile = tenant.deploy?.profile === "compose";
  if (!state.composeProfile) {
    log(`the restored tenant's deployment profile is ${tenant.deploy?.profile ?? "not set"}, not compose: it is not rendered`);
    return;
  }
  log("rendering with the restored tenant and credentials ...");
  await deps.render();
  state.ctx = installContext({ stateDir: state.ctx.stateDir });
}

async function applyEntry(entry, state, manifest, { docker, log, sleep }) {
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
      const replaceAll = meta.whole && !(meta.key === "credentials" && manifest.source.kind === "devbox");
      if (replaceAll) emptyDir(base);
      else if (meta.key === "tenant") {
        if (!state.historyImported) rmSync(join(base, ctx.tenantId), { recursive: true, force: true });
      } else for (const p of meta.paths ?? []) rmSync(join(base, p), { recursive: true, force: true });
      await docker.sink(["-C", base, "--no-same-owner", "-xpf", "-"], `restoring ${meta.key}`, entry.stream, { cmd: "tar" });
      if (secret) secureDirs(base, meta);
      if (meta.key === "tenant") await commitTenant(ctx, docker);
      return null;
    }
    case "mongo": {
      await restoreMongo(entry, ctx, docker, { log, sleep });
      return null;
    }
    case "volume": {
      await restoreVolume(entry, ctx, docker);
      return null;
    }
    case "profile": {
      return restoreProfile(entry, ctx, docker, { log, state });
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

async function restoreVolume(entry, ctx, docker) {
  const { meta } = entry;
  const name = meta.role === "compose" ? `${ctx.project}_${meta.logical}` : meta.role === "extra" ? `${ctx.project}_${meta.logical}` : meta.volume;
  const labels = meta.role === "browser" ? meta.labels ?? {} : { "com.docker.compose.project": ctx.project, "com.docker.compose.volume": meta.logical ?? meta.key };
  if ((await docker.volumeLabels(name)) === null) await docker.createVolume(name, labels);
  await docker.tarVolumeIn(name, ctx.helperImage, entry.stream);
}

async function restoreProfile(entry, ctx, docker, { log, state }) {
  const { meta } = entry;
  const containerBrowser = readTenantFile(ctx.tenantDir).containerBrowser ?? state.installedBrowser;
  if (!containerBrowser) {
    await entry.drain();
    return "the installation has no browser (install with --features full): the profile stays in the backup";
  }
  const [{ ContainerBrowserSchema, namesFor }, { createBrowserProfiles }, { createDocker: createHarnessDocker }] = await Promise.all([
    import("@assistant/harness-container/config.mjs"),
    import("@assistant/harness-container/index.mjs"),
    import("@assistant/harness-container/docker.mjs"),
  ]);
  const config = ContainerBrowserSchema.parse(containerBrowser);
  // The harness makes the profile (its volume, its labels, its port from the range the tenant names); this only fills it.
  const profiles = createBrowserProfiles({ tenantId: ctx.tenantId, config, masterSecret: () => "not-used-here", docker: createHarnessDocker() });
  const names = namesFor({ prefix: config.prefix, tenantId: ctx.tenantId, profile: meta.profile });
  try {
    await profiles.create({ name: meta.profile, purpose: meta.purpose ?? "Imported from the devbox" });
  } catch (err) {
    if (err.name !== "ProfileExistsError") throw err;
  }
  if ((await docker.volumeLabels(names.profileVolume)) === null) await docker.createVolume(names.profileVolume, { [BROWSER_OWNER_LABEL]: "true", [BROWSER_TENANT_LABEL]: ctx.tenantId, "com.assistant.browser.profile": meta.profile });
  await docker.tarVolumeIn(names.profileVolume, ctx.helperImage, entry.stream, { owner: BROWSER_UID });
  log(`browser profile ${meta.profile} restored into ${names.profileVolume}`);
  return null;
}
