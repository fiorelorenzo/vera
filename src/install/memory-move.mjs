// `veractl memory move`: the memory is copied from where it is (`hindsight.env`, as rendered) to where `tenant.yaml` now puts it, and only a copy whose every row is the same is
// switched to. A render never moves a memory (`update/database-stamp.mjs`); this is what does, in every direction: bundled to outside, back, or one server to another.
// The installation is stopped meanwhile. Its record says `loading` before anything is touched and `serving` once the target holds the memory, so a move that was killed is served by
// nothing: running it again finishes it, and running it with `memory.database` set back undoes it. The source's data is never changed; its mark ends `retired`, so that an address
// pointed back at it is refused rather than served as the memory it no longer is.
//
//   veractl memory move [--tenant <id>] [--root <dir>] [--replace] [--dry-run]
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { holdMaintenance } from "../shared/maintenance.mjs";
import { DATABASE_ENV, databaseEnv, databaseRefOf, databaseUrlOf, locationOf, parseDatabaseUrl } from "../services/memory-gate/hindsight-database.mjs";
import { HINDSIGHT_NETWORK } from "../services/memory-gate/hindsight-compose.mjs";
import { randomUUID } from "node:crypto";
import { createDocker } from "./backup/docker.mjs";
import { ContextError, installContext } from "./backup/context.mjs";
import { STOPPED_DIGEST, STOPPED_DUMP, stoppedDatabaseArgs, stoppedLoad, stoppedMark } from "./backup/hindsight-db.mjs";
import { CLIENT_MAJOR, analyzeArgs, checkDatabase, countMemoriesArgs, digestArgs, dumpToFileArgs, emptyDatabaseArgs, loadStreamArgs, markDatabaseArgs, probeDatabaseArgs, standingArgs, vectorArgs } from "./backup/outside-db.mjs";
import { freshHindsightDatabase } from "./backup/restore.mjs";
import { resolveRootAndTenant } from "./backup-cli.mjs";
import { hindsightCredentials, withoutOwned } from "./render-compose.mjs";
import { BUNDLED, adoptDatabase, beginLoading, checkRecordedDatabase, claimOf, endLoading, halfRestoredDump, halfRestoredWhy, memoryUnsettled, putRecordBack, readDatabaseClaim, readDatabaseMoved, readDatabaseStamp, retireOutside, unsettledWhy } from "./update/database-stamp.mjs";
import { parseSpace, probeArgs } from "./update/reembed.mjs";
import { holdBackupLock, holdMemoryLock, memoryBusy, moveDir, removeMoveDump, updateRunning } from "./update/state.mjs";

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
 * @param {boolean} [args.dryRun] - check, and write nothing anywhere
 * @returns {Promise<{ from: string, to: string, digest?: string, undone?: boolean, exitCode: number }>}
 */
export async function moveMemory(args) {
  const { stateDir, dryRun = false } = args;
  if (memoryBusy(stateDir)) throw new MoveError("another move or a restore of the memory is running: try again when it has finished (one that was killed is forgotten two minutes after it died)");
  removeMoveDump(stateDir);
  // Held until the move ends: nothing else renders, starts, updates, copies or restores the installation meanwhile.
  const release = dryRun ? () => {} : holdMemoryLock(stateDir);
  try {
    return await moveLocked(args);
  } finally {
    release();
  }
}

async function moveLocked({ stateDir, docker, deps, replace = false, dryRun = false, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const ctx = installContext({ stateDir });
  const envFile = join(stateDir, "hindsight.env");
  const mapFile = join(stateDir, "memory-map.env");
  if (!ctx.tenant.features?.memory || !existsSync(envFile)) throw new MoveError("this installation has no memory running: switch features.memory on and run `veractl up` first");
  const half = halfRestoredDump(stateDir);
  if (half) throw new MoveError(halfRestoredWhy(half));
  const unsettled = memoryUnsettled(stateDir);
  if (unsettled?.by === "restore") throw new MoveError(unsettledWhy(unsettled));
  if (readDatabaseMoved(stateDir)) throw new MoveError("the address in hindsight.env is one this installation's mark was never found at: set memory.database back to the previous address, run `veractl up`, then change it and move");
  if (!ctx.hindsightImage) throw new MoveError("this release's compose file names no Hindsight");

  // What an unfinished move keeps: the files that named the source (the render may name the target by now) and the record as it was.
  const dir = moveDir(stateDir);
  const saved = { env: join(dir, "source.env"), map: join(dir, "source-map.env"), target: join(dir, "target.url") };
  if (unsettled && !existsSync(saved.env)) throw new MoveError(`${unsettledWhy(unsettled)}. What it kept of the source (${saved.env}) is gone: restore a backup`);
  const from = databaseUrlOf(readFileSync(unsettled ? saved.env : envFile, "utf8"));
  const ref = databaseRefOf(ctx.tenant);
  const to = ref ? hindsightCredentials(ctx.tenant, ctx.clientsDir)(ref) : null;
  if (to !== null) parseDatabaseUrl(to, ref);

  const volume = `${ctx.project}_hindsight-data`;
  const user = `${process.getuid()}:${process.getgid()}`;
  const onDatabase = (url, args, what) => docker.must(args, what, { env: databaseEnv(url) });
  const answer = async (url, args, what) => (await onDatabase(url, args, what)).stdout.trim();
  const exec = (args, options) => docker.run(args, options);
  const stopped = (steps, options) => stoppedDatabaseArgs({ image: ctx.hindsightImage, volume, steps, ...options });
  const inStopped = async (steps, what) => (await docker.must(stopped(steps), what)).stdout.trim();
  const stopAll = () => docker.must([...ctx.composeArgs, "stop"], "stopping the installation");
  const mark = (state) => ({ claim: claimOf(stateDir), tenant: ctx.tenantId, state });
  const markOutside = (url, state) => onDatabase(url, markDatabaseArgs(mark(state)), `marking ${said(url)} ${state}`);

  /** Puts the installation back on the source it has not stopped holding, and starts it. */
  const undo = async () => {
    for (const [file, copy] of [[envFile, saved.env], [mapFile, saved.map]]) {
      if (existsSync(copy)) writeFileSync(file, readFileSync(copy), { mode: 0o600 });
      else rmSync(file, { force: true });
    }
    // The source may have been retired: it serves again. A target that was emptied stays marked `loading`, ours to load over.
    if (from !== null) await markOutside(from, "serving");
    else await inStopped(stoppedMark(mark("serving")), "marking the bundled database serving");
    // What the move leaves holds a copy, whole or half: marked left behind, so that pointing back at it is refused.
    if (existsSync(saved.target)) {
      await retireOutside({ url: readFileSync(saved.target, "utf8"), claim: claimOf(stateDir), tenant: ctx.tenantId, project: ctx.project, exec }).catch((err) => {
        log(`warning: the target could not be marked left behind (${err.message}): do not point memory.database at it without a move`);
      });
    } else await docker.run(stopped(stoppedMark(mark("retired"))));
    putRecordBack(stateDir);
    rmSync(dir, { recursive: true, force: true });
    const back = await docker.run([...ctx.composeArgs, "up", "-d"]);
    if (back.code !== 0) throw new MoveError(`starting the installation again failed (${back.stderr.trim().slice(-300)}): run \`veractl up\``);
  };

  const place = { from: placeOf(from), to: placeOf(to) };
  if (unsettled) {
    if (place.to === unsettled.from) {
      log(`undoing the move to ${unsettled.to}: the memory stays in ${said(from)}`);
      if (dryRun) return { from: unsettled.from, to: unsettled.to, undone: false, exitCode: 0 };
      await stopAll();
      await undo();
      return { from: unsettled.from, to: unsettled.to, undone: true, exitCode: 0 };
    }
    if (place.to !== unsettled.to) throw new MoveError(unsettledWhy(unsettled));
    log(`finishing the move from ${said(from)} to ${said(to)}`);
  } else {
    if (place.to === place.from) throw new MoveError(`the memory is already in ${said(from)}: set memory.database in tenant.yaml to where it should go (or take it out, for the bundled one), then move`);
    if (readDatabaseStamp(stateDir) === place.to) throw new MoveError(`the memory is already in ${said(to)}: run \`veractl up\``);
    log(`the memory moves from ${said(from)} to ${said(to)}`);
  }
  // A move that was killed after it retired the source finds it so.
  const sourceStates = unsettled ? ["serving", "retired"] : ["serving"];

  // ---- what has to hold before anything is stopped, asked without writing ------------------------------------------------------
  if ((await docker.run(["network", "inspect", HINDSIGHT_NETWORK.name])).code !== 0) {
    if (dryRun) throw new MoveError("Hindsight's network is not there to ask the database from: run `veractl up` first");
    await docker.must([...ctx.composeArgs, "create", "hindsight"], "making Hindsight's container");
  }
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
    await checkRecordedDatabase({ state: stateDir, url: from, tenant: ctx.tenantId, project: ctx.project, states: sourceStates, readOnly: true, exec });
    const source = await probe(from);
    if (source.major > CLIENT_MAJOR) throw new MoveError(`${said(from)} is PostgreSQL ${source.major} and this release's tools dump up to ${CLIENT_MAJOR}`);
    size = source.bytes;
  } else size = (await volumeSpace()).usedKb * 1024;
  if (to !== null) {
    const target = await probe(to);
    if (target.major < OLDEST_MAJOR || target.major > CLIENT_MAJOR) throw new MoveError(`${said(to)} is PostgreSQL ${target.major}: the memory moves to ${OLDEST_MAJOR} or ${CLIENT_MAJOR}`);
    if ((await answer(to, vectorArgs(), `asking ${said(to)} for pgvector`)) !== "t") throw new MoveError(`${said(to)} has no pgvector and its role cannot make it: an administrator runs CREATE EXTENSION vector on it once`);
    await checkDatabase({ url: to, claim: readDatabaseClaim(stateDir) ?? randomUUID(), tenant: ctx.tenantId, project: ctx.project, states: ["serving", "loading", "retired"], readOnly: true, exec });
    // What this move left there, finished or half, is its own to load over.
    if (!unsettled && !replace) {
      const standing = await answer(to, standingArgs(), `asking ${said(to)} how it stands`);
      const held = Number(await answer(to, countMemoriesArgs(), `asking ${said(to)} what it holds`));
      if (held > 0 && standing !== "loading") {
        throw new MoveError(`${said(to)} already holds ${held} memories of this installation${standing === "retired" ? ", older than the ones in use: an earlier move left them there" : ""}: pass --replace to overwrite them`);
      }
    }
  }
  const disk = statfsSync(stateDir);
  const free = disk.bavail * disk.bsize;
  if (free < size + GIB) throw new MoveError(`the disk has ${(free / GIB).toFixed(1)} GB free and the dump may take ${((size + GIB) / GIB).toFixed(1)} GB: free room first`);
  if (to === null) {
    const { availKb } = await volumeSpace();
    if (availKb * 1024 < 2 * size + GIB) throw new MoveError(`the disk ${volume} is on has ${((availKb * 1024) / GIB).toFixed(1)} GB free and the loaded memory may take ${((2 * size + GIB) / GIB).toFixed(1)} GB: free room first`);
  }
  if (dryRun) {
    log("everything the move needs is there; nothing was written");
    return { from: place.from, to: place.to, exitCode: 0 };
  }

  // ---- the move ------------------------------------------------------------------------------------------------------------------
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dumpFile = join(dir, "memory.dump");
  if (!unsettled) {
    writeFileSync(saved.env, readFileSync(envFile), { mode: 0o600 });
    if (existsSync(mapFile)) writeFileSync(saved.map, readFileSync(mapFile), { mode: 0o600 });
    else rmSync(saved.map, { force: true });
    // How the target is reached, which an undo needs when the tenant file no longer names it.
    if (to !== null) writeFileSync(saved.target, to, { mode: 0o600 });
    else rmSync(saved.target, { force: true });
    // From this write on, nothing serves or copies the memory until the move has finished or been undone.
    beginLoading(stateDir, { by: "move", from: place.from, to: place.to });
  }
  let digest;
  try {
    log("stopping the installation: nothing writes to the memory while it is copied ...");
    await stopAll();
    log(`dumping ${said(from)} ...`);
    if (from === null) {
      await pipeline(docker.source(stopped(STOPPED_DUMP), "dumping the bundled database"), createWriteStream(dumpFile, { mode: 0o600 }));
      digest = await inStopped(STOPPED_DIGEST, "reading the bundled database");
    } else {
      await checkRecordedDatabase({ state: stateDir, url: from, tenant: ctx.tenantId, project: ctx.project, alone: true, states: sourceStates, exec });
      await onDatabase(from, dumpToFileArgs(dumpFile, user), `dumping ${said(from)}`);
      chmodSync(dumpFile, 0o600);
      digest = await answer(from, digestArgs(), `reading ${said(from)}`);
    }
    if (!/^\d+ [0-9a-f]{32}$/.test(digest)) throw new MoveError(`${said(from)} did not say what it holds`);
    const memories = digest.split(" ")[0];

    log(`loading ${memories} memories into ${said(to)} ...`);
    let copied;
    if (to !== null) {
      // Marked `loading` as it is emptied: a half-loaded target is nobody's memory.
      await onDatabase(to, emptyDatabaseArgs(mark("loading")), `emptying ${said(to)}`);
      await docker.sink(loadStreamArgs(databaseEnv(to).PGDATABASE), `loading ${said(to)}`, createReadStream(dumpFile), { env: databaseEnv(to) });
      await onDatabase(to, analyzeArgs(), `analyzing ${said(to)}`);
      copied = await answer(to, digestArgs(), `reading ${said(to)}`);
    } else {
      // The bundled database is made again by Hindsight on an emptied volume, which needs the render that names no outside one.
      adoptDatabase(stateDir, null, claimOf(stateDir));
      await deps.render();
      await freshHindsightDatabase(ctx, docker, { log, sleep });
      await docker.stop(["vera-hindsight"]);
      await docker.sink(stopped(stoppedLoad(mark("loading")), { stdin: true }), "loading the bundled database", createReadStream(dumpFile));
      copied = await inStopped(STOPPED_DIGEST, "reading the bundled database");
    }
    if (copied !== digest) throw new MoveError(`the copy is not the memory: ${digest} in ${said(from)}, ${copied} in ${said(to)} (memories and their digest)`);
    log(`${said(to)} holds the same ${memories} memories, and every row beside them`);

    // The target serves, then the source is retired, then the installation is the target's: killed between any two, running the move again ends the same way.
    if (to !== null) await markOutside(to, "serving");
    else await inStopped(stoppedMark(mark("serving")), "marking the bundled database serving");
    if (from !== null) await markOutside(from, "retired");
    else await inStopped(stoppedMark(mark("retired")), "marking the bundled database retired");
    if (to !== null) adoptDatabase(stateDir, place.to, claimOf(stateDir));
    endLoading(stateDir, place.to);
  } catch (err) {
    log(`the move failed: putting the installation back on ${said(from)}`);
    try {
      await undo();
    } catch (again) {
      throw new MoveError(`${err.message}. Putting it back failed too (${again.message}): the memory is in ${said(from)}; run \`veractl memory move\` with memory.database set back to it`);
    }
    throw new MoveError(`${err.message}. The memory is where it was, in ${said(from)}; the installation was started on it again. Set memory.database back, or fix the cause and run the move again`);
  } finally {
    rmSync(dumpFile, { force: true });
  }
  if (to !== null) await deps.render();
  rmSync(dir, { recursive: true, force: true });
  const up = await deps.up();
  const remove = from === null
    ? "`docker exec vera-hindsight rm -rf /home/hindsight/.pg0/instances`"
    : `\`DROP DATABASE ${parseDatabaseUrl(from, DATABASE_ENV).database}\` on that server, as an administrator`;
  log(`the memory is in ${said(to)}. The copy in ${said(from)} is still there with everything in it, marked as left behind, and erasing a person does not reach it. When the way back is no longer wanted, remove it with ${remove}`);
  return { from: place.from, to: place.to, digest, exitCode: up.exitCode };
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
