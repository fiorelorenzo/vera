// What the coding work of earlier releases left on an installation's disk, and how it is exported and removed. Vera no longer does coding work: the dispatch service, the agents' runtime and the
// worker images are gone, but their files were left in place on purpose, because the run records are the only account of past assignments and deleting them at an update could not be undone.
// `veractl coding-data` (`coding-data-cli.mjs`) is the one way out: it lists the three places below with their sizes, writes the run records to an archive if the person wants one, and deletes
// only after a confirmation. Nothing here runs on its own: no update and no migration calls `removeTargets`.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DESKTOP_DIR, DRAFT_DIR } from "../services/workspace/desktop-shape.mjs";
import { SANDBOX_SCRATCH } from "../services/workspace/sandbox-shape.mjs";
import { RELAY_SPEND_FILE } from "../services/websearch/model-relay.mjs";

/** The run records' tree (a directory of the services' home): `runs/`, `events`, transcripts, `research/` and the git worktrees of each run. */
export const RUNS_DIR = "agent-pickup";
/** The part of `agent-pickup` an export leaves out: the worktrees are git checkouts of repositories that still exist elsewhere, and can be large. */
export const RUNS_EXPORT_EXCLUDE = `${RUNS_DIR}/worktrees`;

/**
 * What a backup leaves out of the trees it carries, by tree key. Under the head's data (`data`), the subscription proxy's `logs/`: files of refused requests, conversation included, that an
 * earlier config let it write beside the sign-ins. The rest is left out because the coding work that wrote it is gone: the run records live in the services' state (`svc-state`) and the sealed GitHub App records
 * under the Settings service's state (`state`, as `settings/github`). The clones (`home/projects`) were never in a copy. A restore of an older backup that still has them skips them with the same list.
 * Under the workspace (`workspace`), `scratch/`: the directories of offline runs and of project checks, which live only as long as their run and may hold a copy of a repository; and
 * `desktops/`: the documents and sockets of the open desktops, thrown away with them by design, so a copy never holds one; and `drafts/`: what was saved in a desktop and not copied back, kept a day, so a copy that lives longer never holds one.
 * Also left out of the services' state: the hour of research spend the model relay keeps across restarts, which is worth nothing later.
 */
export const BACKUP_LEFT_OUT = Object.freeze({ "svc-state": Object.freeze([`./${RUNS_DIR}`, `./${RELAY_SPEND_FILE}`]), state: Object.freeze(["settings/github"]), data: Object.freeze(["subscription-proxy/logs"]), workspace: Object.freeze([`./${SANDBOX_SCRATCH}`, `./${DESKTOP_DIR}`, `./${DRAFT_DIR}`]) });

/**
 * The three places, in the order they are shown and removed.
 * @param {{ svcHome: string, svcState: string, stateDir: string }} ctx - an installation's context (`installContext`).
 */
export function codingDataTargets(ctx) {
  return [
    { key: "runs", label: "run records, transcripts and worktrees", path: join(ctx.svcState, RUNS_DIR), exported: true },
    { key: "clones", label: "repository clones", path: join(ctx.svcHome, "projects"), exported: false },
    { key: "github", label: "sealed GitHub App records", path: join(ctx.stateDir, "settings", "github"), exported: false },
  ];
}

/** The size of a tree (the bytes of its files, symbolic links not followed), how many files it holds and whether some of it could not be read. */
export function measure(path) {
  const total = { bytes: 0, files: 0, unreadable: 0 };
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      total.unreadable += 1;
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        try {
          total.bytes += lstatSync(full).size;
          total.files += 1;
        } catch {
          total.unreadable += 1;
        }
      }
    }
  };
  walk(path);
  return total;
}

const isDir = (path) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** The targets that exist on this installation, each with its size. A path that is not there is not listed. */
export function scanCodingData(ctx) {
  return codingDataTargets(ctx)
    .filter((t) => isDir(t.path))
    .map((t) => ({ ...t, ...measure(t.path) }));
}

/** `1.5 MiB`, `812 B`: the way a size is printed. */
export function human(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[i]}`;
}

/** The default name of an export, in the directory the backups go to. */
export function exportName(tenantId, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `coding-runs-${tenantId}-${stamp}.tar.gz`;
}

const run = (cmd, args, { stdout } = {}) =>
  new Promise((resolveRun, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", stdout ? "pipe" : "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    if (stdout) child.stdout.pipe(stdout);
    child.on("close", (code) => resolveRun({ code, stderr: stderr.trim() }));
  });

/**
 * Writes the run records (`agent-pickup`, without its worktrees) to `file`, a `tar.gz`, and reads it back to the end before it says so: the deletion that follows cannot be undone. The file is
 * made private (0600): transcripts hold whatever was said to an agent. It is written under a `.part` name and renamed only when whole, and an existing file is never replaced.
 *
 * @param {{ svcState: string }} ctx
 * @param {string} file - an absolute path.
 * @returns {Promise<{ file: string, bytes: number, entries: number }>}
 */
export async function exportRuns(ctx, file) {
  const part = `${file}.part`;
  if (existsSync(file)) throw new Error(`${file} exists: an export never replaces a file`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  rmSync(part, { force: true });
  const out = createWriteStream(part, { flags: "wx", mode: 0o600 });
  const done = new Promise((res, rej) => { out.on("finish", res); out.on("error", rej); });
  done.catch(() => {});
  try {
    const made = await run("tar", ["-C", ctx.svcState, "--numeric-owner", `--exclude=${RUNS_EXPORT_EXCLUDE}`, "-czf", "-", "--", RUNS_DIR], { stdout: out });
    await done;
    if (made.code !== 0) throw new Error(`tar exited ${made.code}${made.stderr ? `: ${made.stderr}` : ""}`);
    const listed = await new Promise((res, rej) => {
      const child = spawn("tar", ["-tzf", part], { stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      let stderr = "";
      child.stdout.on("data", (d) => { text += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", rej);
      child.on("close", (code) => (code === 0 ? res(text) : rej(new Error(`the archive does not read back (tar exited ${code}: ${stderr.trim()})`))));
    });
    renameSync(part, file);
    return { file, bytes: statSync(file).size, entries: listed.split("\n").filter(Boolean).length };
  } catch (err) {
    out.destroy();
    rmSync(part, { force: true });
    throw err;
  }
}

/** Whether `file` is inside any of `paths` (an export written into the tree it is about to delete would be deleted with it). */
export function insideAny(file, paths) {
  const f = resolve(file);
  return paths.some((p) => f === resolve(p) || f.startsWith(`${resolve(p)}${sep}`));
}

/**
 * Deletes each target, one after another, and reports what went and what did not (a file another user owns can refuse). A target that is already gone is not a failure.
 * @returns {{ removed: string[], failed: { path: string, error: string }[] }}
 */
export function removeTargets(targets) {
  const removed = [];
  const failed = [];
  for (const t of targets) {
    try {
      rmSync(t.path, { recursive: true, force: true });
      if (isDir(t.path)) throw new Error("it is still there");
      removed.push(t.path);
    } catch (err) {
      failed.push({ path: t.path, error: err.code ?? err.message });
    }
  }
  return { removed, failed };
}

/** The one line an update says when coding data is still on disk, or null. Reads sizes of nothing: only whether the three places exist. */
export function codingDataNotice({ svcHome, stateDir }) {
  const svcState = join(svcHome, ".local", "state");
  const left = codingDataTargets({ svcHome, svcState, stateDir }).filter((t) => isDir(t.path));
  if (left.length === 0) return null;
  return `coding work of earlier releases is still on disk (${left.map((t) => basename(t.path)).join(", ")}); \`install.sh coding-data\` lists it with its sizes, and \`install.sh coding-data remove\` deletes it after writing the run records to an archive. Nothing removes it by itself.`;
}
