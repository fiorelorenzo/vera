// `veractl memory move`: the memory is copied from where it is (`hindsight.env`, as rendered) to where `tenant.yaml` now puts it, and only a copy whose ids, texts and vectors are the
// same is switched to. A render never moves a memory (`update/database-stamp.mjs`); this is what does, in every direction: bundled to outside, back, or one server to another.
// The installation is stopped meanwhile, so nothing writes to the memory between the dump and the switch. The source is read and never changed: a move that fails leaves it, and the
// installation is started again on it.
//
//   veractl memory move [--tenant <id>] [--root <dir>] [--replace] [--dry-run]
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { holdMaintenance } from "../shared/maintenance.mjs";
import { DATABASE_ENV, databaseEnv, databaseRefOf, databaseUrlOf, locationOf, parseDatabaseUrl } from "../services/memory-gate/hindsight-database.mjs";
import { HINDSIGHT_NETWORK } from "../services/memory-gate/hindsight-compose.mjs";
import { createDocker } from "./backup/docker.mjs";
import { ContextError, installContext } from "./backup/context.mjs";
import { STOPPED_DIGEST, STOPPED_DUMP, STOPPED_LOAD, stoppedDatabaseArgs } from "./backup/hindsight-db.mjs";
import { CLIENT_MAJOR, analyzeArgs, checkDatabase, countMemoriesArgs, digestArgs, dumpToFileArgs, emptyDatabaseArgs, loadStreamArgs, markDatabaseArgs, probeDatabaseArgs, vectorArgs } from "./backup/outside-db.mjs";
import { freshHindsightDatabase } from "./backup/restore.mjs";
import { resolveRootAndTenant } from "./backup-cli.mjs";
import { hindsightCredentials, withoutOwned } from "./render-compose.mjs";
import { BUNDLED, adoptDatabase, checkRecordedDatabase, claimOf, halfRestoredDump, halfRestoredWhy, readDatabaseMoved } from "./update/database-stamp.mjs";
import { parseSpace, probeArgs } from "./update/reembed.mjs";
import { holdBackupLock, updatePaths, updateRunning } from "./update/state.mjs";

/** The oldest server a memory is moved onto: a dump made by the release's tools does not load into an older one. */
const OLDEST_MAJOR = 17;
const GIB = 1024 ** 3;

export class MoveError extends Error {
  constructor(message) {
    super(message);
    this.name = "MoveError";
  }
}

const said = (url) => (url === null ? "the bundled Postgres (the data volume)" : `the database ${locationOf(parseDatabaseUrl(url, DATABASE_ENV))}`);
const placeOf = (url) => (url === null ? BUNDLED : locationOf(parseDatabaseUrl(url, DATABASE_ENV)));

/**
 * @param {object} args
 * @param {string} args.stateDir
 * @param {ReturnType<typeof createDocker>} args.docker
 * @param {{ render: () => Promise<void>, up: () => Promise<{ exitCode: number }> }} args.deps
 * @param {boolean} [args.replace] - load over a target that already holds memories of this installation
 * @param {boolean} [args.dryRun] - check, and change nothing
 * @returns {Promise<{ from: string, to: string, digest?: string, exitCode: number }>}
 */
export async function moveMemory({ stateDir, docker, deps, replace = false, dryRun = false, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const ctx = installContext({ stateDir });
  const envFile = join(stateDir, "hindsight.env");
  if (!ctx.tenant.features?.memory || !existsSync(envFile)) throw new MoveError("this installation has no memory running: switch features.memory on and run `veractl up` first");
  const half = halfRestoredDump(stateDir);
  if (half) throw new MoveError(halfRestoredWhy(half));
  if (readDatabaseMoved(stateDir)) throw new MoveError("the address in hindsight.env is one this installation's mark was never found at: set memory.database back to the previous address, run `veractl up`, then change it and move");
  if (!ctx.hindsightImage) throw new MoveError("this release's compose file names no Hindsight");
  const from = databaseUrlOf(readFileSync(envFile, "utf8"));
  const ref = databaseRefOf(ctx.tenant);
  const to = ref ? hindsightCredentials(ctx.tenant, ctx.clientsDir)(ref) : null;
  if (to !== null) parseDatabaseUrl(to, ref);
  if (placeOf(from) === placeOf(to)) throw new MoveError(`the memory is already in ${said(from)}: set memory.database in tenant.yaml to where it should go (or take it out, for the bundled one), then move`);
  log(`the memory moves from ${said(from)} to ${said(to)}`);

  const volume = `${ctx.project}_hindsight-data`;
  const claim = claimOf(stateDir);
  const dumpFile = join(updatePaths(stateDir).dir, "memory-move", "memory.dump");
  const user = `${process.getuid()}:${process.getgid()}`;
  const onDatabase = (url, args, what) => docker.must(args, what, { env: databaseEnv(url) });
  const answer = async (url, args, what) => (await onDatabase(url, args, what)).stdout.trim();
  const exec = (args, options) => docker.run(args, options);
  const check = (url, alone = false) => checkRecordedDatabase({ state: stateDir, url, tenant: ctx.tenantId, project: ctx.project, alone, exec });
  const stopped = (steps, options) => stoppedDatabaseArgs({ image: ctx.hindsightImage, volume, steps, ...options });

  // ---- what has to hold before anything is stopped ----------------------------------------------------------------------------
  if ((await docker.run(["network", "inspect", HINDSIGHT_NETWORK.name])).code !== 0) await docker.must([...ctx.composeArgs, "create", "hindsight"], "making Hindsight's container");
  const probe = async (url) => {
    const [bytes, version] = (await answer(url, probeDatabaseArgs(user), `asking ${said(url)} for its size`)).split("|").map(Number);
    if (!(bytes >= 0 && version > 0)) throw new MoveError(`${said(url)} did not say its size and version`);
    return { bytes, major: Math.floor(version / 10_000) };
  };
  const volumeSpace = async () => {
    const space = parseSpace((await docker.must(probeArgs(ctx.helperImage, volume), `reading the size of ${volume}`)).stdout);
    if (!space) throw new MoveError(`could not read how much room ${volume} and its disk have`);
    return space;
  };
  let size;
  if (from !== null) {
    await check(from);
    const source = await probe(from);
    if (source.major > CLIENT_MAJOR) throw new MoveError(`${said(from)} is PostgreSQL ${source.major} and this release's tools dump up to ${CLIENT_MAJOR}`);
    size = source.bytes;
  } else size = (await volumeSpace()).usedKb * 1024;
  if (to !== null) {
    const target = await probe(to);
    if (target.major < OLDEST_MAJOR || target.major > CLIENT_MAJOR) throw new MoveError(`${said(to)} is PostgreSQL ${target.major}: the memory moves to ${OLDEST_MAJOR} or ${CLIENT_MAJOR}`);
    if ((await answer(to, vectorArgs(), `asking ${said(to)} for pgvector`)) !== "t") throw new MoveError(`${said(to)} has no pgvector and its role cannot make it: an administrator runs CREATE EXTENSION vector on it once`);
    await checkDatabase({ url: to, claim, tenant: ctx.tenantId, project: ctx.project, exec });
    const held = Number(await answer(to, countMemoriesArgs(), `asking ${said(to)} what it holds`));
    if (held > 0 && !replace) throw new MoveError(`${said(to)} already holds ${held} memories of this installation (what a move back left there, or a move that did not finish): pass --replace to overwrite them`);
  }
  const disk = statfsSync(stateDir);
  const free = disk.bavail * disk.bsize;
  if (free < size + GIB) throw new MoveError(`the disk has ${(free / GIB).toFixed(1)} GB free and the dump may take ${((size + GIB) / GIB).toFixed(1)} GB: free room first`);
  if (to === null) {
    const { availKb } = await volumeSpace();
    if (availKb * 1024 < 2 * size + GIB) throw new MoveError(`the disk ${volume} is on has ${((availKb * 1024) / GIB).toFixed(1)} GB free and the loaded memory may take ${((2 * size + GIB) / GIB).toFixed(1)} GB: free room first`);
  }
  if (dryRun) {
    log("everything the move needs is there; nothing was changed");
    return { from: placeOf(from), to: placeOf(to), exitCode: 0 };
  }

  // ---- the move ------------------------------------------------------------------------------------------------------------------
  // What a switch writes, kept to be put back: a render cannot (the tenant file names the target by now).
  const written = [envFile, join(stateDir, "memory-map.env"), updatePaths(stateDir).databaseStamp].map((file) => [file, existsSync(file) ? readFileSync(file, "utf8") : null]);
  let switched = false;
  let emptied = false;
  const switchTo = async () => {
    adoptDatabase(stateDir, to === null ? null : placeOf(to), claim);
    switched = true;
    await deps.render();
  };
  let digest;
  log("stopping the installation: nothing writes to the memory while it is copied ...");
  await docker.must([...ctx.composeArgs, "stop"], "stopping the installation");
  try {
    rmSync(dirname(dumpFile), { recursive: true, force: true });
    mkdirSync(dirname(dumpFile), { recursive: true, mode: 0o700 });
    log(`dumping ${said(from)} ...`);
    if (from === null) {
      await pipeline(docker.source(stopped(STOPPED_DUMP), "dumping the bundled database"), createWriteStream(dumpFile, { mode: 0o600 }));
      digest = (await docker.must(stopped(STOPPED_DIGEST), "reading the bundled database")).stdout.trim();
    } else {
      await check(from, true);
      await onDatabase(from, dumpToFileArgs(dumpFile, user), `dumping ${said(from)}`);
      chmodSync(dumpFile, 0o600);
      digest = await answer(from, digestArgs(), `reading ${said(from)}`);
    }
    if (!/^\d+ [0-9a-f]{32}$/.test(digest)) throw new MoveError(`${said(from)} did not say what it holds`);

    log(`loading ${digest.split(" ")[0]} memories into ${said(to)} ...`);
    let copied;
    if (to !== null) {
      emptied = true;
      await onDatabase(to, emptyDatabaseArgs(), `emptying ${said(to)}`);
      await docker.sink(loadStreamArgs(databaseEnv(to).PGDATABASE), `loading ${said(to)}`, createReadStream(dumpFile), { env: databaseEnv(to) });
      await onDatabase(to, markDatabaseArgs({ claim, tenant: ctx.tenantId }), `marking ${said(to)}`);
      await onDatabase(to, analyzeArgs(), `analyzing ${said(to)}`);
      copied = await answer(to, digestArgs(), `reading ${said(to)}`);
    } else {
      // The bundled database is made again by Hindsight on an emptied volume, which needs the render that names no outside one.
      await switchTo();
      await freshHindsightDatabase(ctx, docker, { log, sleep });
      await docker.stop(["vera-hindsight"]);
      await docker.sink(stopped(STOPPED_LOAD, { stdin: true }), "loading the bundled database", createReadStream(dumpFile));
      copied = (await docker.must(stopped(STOPPED_DIGEST), "reading the bundled database")).stdout.trim();
    }
    if (copied !== digest) throw new MoveError(`the copy is not the memory: ${digest} in ${said(from)}, ${copied} in ${said(to)} (memories and their digest)`);
    log(`${said(to)} holds the same ${digest.split(" ")[0]} memories: ids, texts and vectors`);
    if (to !== null) await switchTo();
  } catch (err) {
    log(`the move failed: putting the installation back on ${said(from)}`);
    for (const [file, text] of switched ? written : []) {
      if (text === null) rmSync(file, { force: true });
      else writeFileSync(file, text, { mode: 0o600 });
    }
    // A target that was emptied is left empty, so that the next move finds nothing of a half one.
    if (emptied) await docker.run(emptyDatabaseArgs(), { env: databaseEnv(to) });
    const back = await docker.run([...ctx.composeArgs, "up", "-d"]);
    const running = back.code === 0 ? "the installation was started on it again" : `starting the installation again failed (${back.stderr.trim().slice(-300)}): run \`docker compose up -d\``;
    throw new MoveError(`${err.message}. The memory is where it was, in ${said(from)}; ${running}. Set memory.database back, or fix the cause and run the move again`);
  } finally {
    rmSync(dirname(dumpFile), { recursive: true, force: true });
  }
  const up = await deps.up();
  log(`the memory is in ${said(to)}. What was in ${said(from)} is left there, unused: remove it when the way back is no longer wanted`);
  return { from: placeOf(from), to: placeOf(to), digest, exitCode: up.exitCode };
}

export const MEMORY_USAGE = "usage: veractl memory move [--tenant <id>] [--root <dir>] [--replace] [--dry-run]\n       Copies the memory from where it is to where tenant.yaml's memory.database now puts it (none: the bundled one), and switches to it.";

/** @param {string[]} argv - the arguments after `memory`. */
export function parseMemoryArgs(argv) {
  const [verb, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--replace") opts.replace = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if ((arg === "--tenant" || arg === "--root") && rest[i + 1] !== undefined && !rest[i + 1].startsWith("--")) opts[arg.slice(2)] = rest[(i += 1)];
    else throw new MoveError(`${arg} is not an argument of this command, or lacks its value\n${MEMORY_USAGE}`);
  }
  if (verb !== "move") throw new MoveError(MEMORY_USAGE);
  return opts;
}

/** @param {string[]} argv @param {{ runUp: Function, runRender: Function, env?: NodeJS.ProcessEnv, log?: (line: string) => void }} deps */
export async function runMemoryCommand(argv, { runUp, runRender, env = process.env, log = console.log }) {
  let release = null;
  try {
    if (argv.includes("--help")) {
      log(MEMORY_USAGE);
      return 0;
    }
    const opts = parseMemoryArgs(argv);
    const { id, stateDir } = resolveRootAndTenant(opts, env);
    const ctx = installContext({ stateDir });
    // The lock first, then the look at the updater, as a backup does: an update that starts at the same moment sees the lock.
    if (!opts.dryRun) release = holdBackupLock(stateDir);
    if (!opts.dryRun && updateRunning(stateDir)) throw new MoveError("an update is running: try again when it has finished");
    const done = opts.dryRun ? () => {} : holdMaintenance(stateDir, "memory-move");
    const deps = {
      render: () => runRender({ repoRoot: ctx.product, tenant: id, target: "all" }),
      up: () => runUp({ repoRoot: ctx.product, tenant: id, compose: ctx.composeFile }),
    };
    try {
      const result = await moveMemory({ stateDir, docker: createDocker({ env: withoutOwned(env) }), deps, replace: opts.replace, dryRun: opts.dryRun, log });
      return result.exitCode;
    } finally {
      done();
    }
  } catch (err) {
    if (err instanceof MoveError || err instanceof ContextError || err.refused !== undefined || err.name === "UsageError" || /^memory:|^render:/.test(err.message)) {
      console.error(`memory move: ${err.message}`);
      return 1;
    }
    throw err;
  } finally {
    release?.();
  }
}
