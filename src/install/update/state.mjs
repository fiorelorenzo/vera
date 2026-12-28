// What an installation remembers about its releases, under `<state>/update/`:
//
//   release.json     the release this installation runs (`ReleaseRecord`, below), written when an update finishes and by the installer
//   previous/        what an update replaced, whole enough to go back: `release.json`, `install.env`, `image`, `image.base` and the product's files
//   plan.json        the update that is running (what the updater container reads: the release, the options, who asked)
//   status.json      how far it has got, for the Settings service and for `veractl version`
//   update.log       what the updater printed
//   build/           where the head's overlay build leaves the `image` file it writes
//   data-copies.json the volumes an update copied aside while it runs (OpenWA's data, Hindsight's database), removed when it ends
//   hindsight-embedding-local.json  there when the embedding model was loaded from local files (`services/memory-gate/embedding-model.mjs`)
//   hindsight-embedding.json  the embedding model the vectors in Hindsight's volume belong to (`{ model }`, `reembed.mjs`): written when Hindsight is first rendered and when an update has re-embedded them, never by a render that changes the model
//   hindsight-database.json  the outside database the memory is in (`{ database: "host:port/name" }`, `database-stamp.mjs`): there only when it is not the bundled one
//   hindsight-dump/  the dump an update takes of an outside database before it moves Hindsight's image or embedding model, removed when it ends
//   volume-labels.json the volumes an update made again to give them the compose project's labels, and how far each got (`volume-labels.mjs`), removed when an update that made them stays
//
// Every file is written whole (a temporary file and a rename), so a reader never sees half of one. This module reads and writes them and knows no Docker.
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PRODUCT_DIRS = ["deploy/compose", "sidecars/gws", "sidecars/telegram", "skills"];

/** @param {string} stateDir */
export function updatePaths(stateDir) {
  const dir = join(stateDir, "update");
  return {
    dir,
    release: join(dir, "release.json"),
    previousDir: join(dir, "previous"),
    previousRelease: join(dir, "previous", "release.json"),
    /** What a rollback restores from: `previous/` as it was before the rollback's own snapshot replaced it. */
    rollbackSource: join(dir, "rollback-source"),
    /** What `previous/` held before an update's own snapshot replaced it: put back when the update is undone, so the rollback still goes to the release the last update that stayed replaced. */
    earlier: join(dir, "earlier"),
    plan: join(dir, "plan.json"),
    status: join(dir, "status.json"),
    log: join(dir, "update.log"),
    build: join(dir, "build"),
    lock: join(dir, "lock.json"),
    /** The copies an update made of a service's data volume, by name, so that a run that did not make them can still remove them (`data.mjs`). */
    data: join(dir, "data-copies.json"),
    /** The volumes an update made again to give them the project's labels, and the phase each is in (`volume-labels.mjs`). */
    volumeLabels: join(dir, "volume-labels.json"),
    /** The embedding model the vectors in Hindsight's volume belong to (`reembed.mjs`). */
    embeddingStamp: join(dir, "hindsight-embedding.json"),
    /** The outside database the memory is in (`database-stamp.mjs`); none for the bundled one. */
    databaseStamp: join(dir, "hindsight-database.json"),
    /** There when the embedding model was loaded from local files: every render then keeps Hindsight off the network for it (`embedding-model.mjs`). */
    embeddingLocal: join(dir, "hindsight-embedding-local.json"),
  };
}

/**
 * @typedef {Object} ReleaseRecord
 * @property {string | null} version - the release version, or null for an installation made before releases had versions
 * @property {{ head?: string, services?: string, worker?: string, browser?: string }} images - what runs, each as the install names it (a digest reference when it came from a release)
 * @property {string | null} overlay - the head image the install built from `images.head` (what `<state>/image` holds)
 * @property {string} installedAt - ISO time
 * @property {boolean} [reembedded] - the update that wrote this record moved Hindsight's embedding model and re-embedded its vectors: the release before it reads them no longer, so a rollback past it is refused
 */

export function readJson(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data !== null && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/** Writes `value` whole: a temporary file in the same directory, then a rename. */
export function writeJson(file, value, { mode = 0o644 } = {}) {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  renameSync(tmp, file);
}

const read = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim() : null);

/**
 * The release an installation runs now: its record when an update or the installer wrote one, else what its own files say (an installation made before this
 * existed: no version, the images `install.env` names, the head image `<state>/image` holds).
 * @param {{ state: string, installEnv: Record<string, string>, browserImage?: string | null }} where
 * @returns {ReleaseRecord}
 */
export function currentRecord({ state, installEnv, browserImage = null }) {
  const written = readJson(updatePaths(state).release);
  if (written) return written;
  return {
    version: null,
    images: {
      ...(installEnv.VERA_HEAD_IMAGE ? { head: installEnv.VERA_HEAD_IMAGE } : read(join(state, "image.base")) ? { head: read(join(state, "image.base")) } : {}),
      ...(installEnv.VERA_SERVICES_IMAGE ? { services: installEnv.VERA_SERVICES_IMAGE } : {}),
      ...(installEnv.VERA_WORKER_IMAGE ? { worker: installEnv.VERA_WORKER_IMAGE } : {}),
      ...(browserImage ? { browser: browserImage } : {}),
    },
    overlay: read(join(state, "image")),
    installedAt: "",
  };
}

/** Whether an updater is working now: its status says it runs and its heartbeat is under two minutes old (one with none for longer is a dead updater). */
export function updateRunning(stateDir, now = Date.now()) {
  const last = readJson(updatePaths(stateDir).status);
  return last?.outcome === "running" && now - Date.parse(last.heartbeat ?? 0) < 120_000;
}

/** The file a running backup keeps fresh, so that an update does not start while one reads the volumes it would change (and a backup does not start while an update runs: `updateRunning`). */
export const backupLockFile = (stateDir) => join(stateDir, "backup-running.json");

/** Whether a backup is working now: its lock's heartbeat is under two minutes old (the lock of one that died is not). */
export function backupRunning(stateDir, now = Date.now()) {
  const lock = readJson(backupLockFile(stateDir));
  return lock !== null && now - Date.parse(lock.heartbeat ?? 0) < 120_000;
}

/** The file `veractl vault` keeps fresh while it changes keys, so that a backup does not start: it copies what is sealed first and the keys after, and a key dropped in between would leave that copy unreadable. */
export const rekeyLockFile = (stateDir) => join(stateDir, "vault-rekey.json");

/** Whether keys are being changed now, on the same terms as `backupRunning`. */
export function rekeyRunning(stateDir, now = Date.now()) {
  const lock = readJson(rekeyLockFile(stateDir));
  return lock !== null && now - Date.parse(lock.heartbeat ?? 0) < 120_000;
}

/** Keeps `file` fresh, with a heartbeat every `every`, until the returned function is called. */
function holdLock(file, { now = () => Date.now(), every = 20_000 } = {}) {
  const beat = () => writeJson(file, { pid: process.pid, heartbeat: new Date(now()).toISOString() });
  beat();
  const timer = setInterval(() => { try { beat(); } catch { /* the next one */ } }, every);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    rmSync(file, { force: true });
  };
}

/** Says a backup is working, until the returned function is called. */
export const holdBackupLock = (stateDir, options) => holdLock(backupLockFile(stateDir), options);

/** Says keys are being changed, until the returned function is called. */
export const holdRekeyLock = (stateDir, options) => holdLock(rekeyLockFile(stateDir), options);

/** The file a move or a restore of the memory keeps fresh while it runs: nothing else renders, starts, updates or copies the installation then. */
export const memoryLockFile = (stateDir) => join(stateDir, "memory-moving.json");
const memoryLocksHeld = new Set();

/** Says this process is moving or restoring the memory, until the returned function is called. */
export function holdMemoryLock(stateDir, options) {
  const file = memoryLockFile(stateDir);
  const release = holdLock(file, options);
  memoryLocksHeld.add(file);
  return () => {
    memoryLocksHeld.delete(file);
    release();
  };
}
export const holdsMemoryLock = (stateDir) => memoryLocksHeld.has(memoryLockFile(stateDir));

/** Whether another process is moving or restoring the memory, on the same terms as `backupRunning`. */
export function memoryBusy(stateDir, now = Date.now()) {
  if (holdsMemoryLock(stateDir)) return false;
  const lock = readJson(memoryLockFile(stateDir));
  return lock !== null && now - Date.parse(lock.heartbeat ?? 0) < 120_000;
}

/** What a move keeps while it runs: the files that named the source (`source.env`), and the dump. */
export const moveDir = (stateDir) => join(updatePaths(stateDir).dir, "memory-move");

/** The dump of a move that did not remove it (a killed one) holds the whole memory in the clear: every command that reads the state removes it, unless the move is at work. */
export function removeMoveDump(stateDir) {
  if (!memoryBusy(stateDir) && !holdsMemoryLock(stateDir)) rmSync(join(moveDir(stateDir), "memory.dump"), { force: true });
}

/** The release `rollback` returns to, or null. */
export const previousRecord = (stateDir) => readJson(updatePaths(stateDir).previousRelease);

/**
 * Saves what an update is about to change, so it can be put back whole: the record, `install.env`, the head image files and the product's copy of the compose
 * file, the compose profile's files and the product skills. An earlier snapshot is replaced.
 */
export function snapshot({ state, installEnvFile, product, record }) {
  const p = updatePaths(state);
  rmSync(p.previousDir, { recursive: true, force: true });
  mkdirSync(p.previousDir, { recursive: true });
  writeJson(p.previousRelease, record);
  if (existsSync(installEnvFile)) cpSync(installEnvFile, join(p.previousDir, "install.env"));
  for (const name of ["image", "image.base"]) if (existsSync(join(state, name))) cpSync(join(state, name), join(p.previousDir, name));
  for (const part of PRODUCT_DIRS) if (existsSync(join(product, part))) cpSync(join(product, part), join(p.previousDir, "product", part), { recursive: true });
}

/** Puts a `snapshot` back (`from`: the snapshot's directory, `previous/` unless a rollback names the copy it set aside): the files it holds replace today's, and a file it does not hold (the head image of a release with none) is removed. */
export function restoreSnapshot({ state, installEnvFile, product, from: dir = updatePaths(state).previousDir }) {
  if (!existsSync(join(dir, "release.json"))) throw new Error("there is no snapshot to go back to");
  if (existsSync(join(dir, "install.env"))) cpSync(join(dir, "install.env"), installEnvFile);
  for (const name of ["image", "image.base"]) {
    if (existsSync(join(dir, name))) cpSync(join(dir, name), join(state, name));
    else rmSync(join(state, name), { force: true });
  }
  rmSync(join(state, "image.next"), { force: true });
  for (const part of PRODUCT_DIRS) {
    const from = join(dir, "product", part);
    if (!existsSync(from)) continue;
    // The directory itself is kept and only its contents replaced: a running container has it bind-mounted, and a mount of a directory deleted and made again is an empty one.
    mkdirSync(join(product, part), { recursive: true });
    for (const entry of readdirSync(join(product, part))) rmSync(join(product, part, entry), { recursive: true, force: true });
    cpSync(from, join(product, part), { recursive: true });
  }
}

/** Appends a line to the update's log. */
export function appendLog(stateDir, line) {
  const { dir, log } = updatePaths(stateDir);
  mkdirSync(dir, { recursive: true });
  appendFileSync(log, `${line}\n`);
}
