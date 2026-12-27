// The versioned store of one tenant's configuration: git, because it gives a history, a diff and an undo for
// free and the operator can read it with the tools they already have.
//
// Where the repository is. A tenant directory that is already in a repository of its own (its own `.git`, or the tenants
// root's, the layout `docs/self-host/tenants.md` describes) keeps it: a change is one more commit there, touching only the tenant's
// own files, and the operator pushes it as they push anything else. A tenant directory in no repository gets one made
// in it. A repository further up (a home directory under version control, say) is never used.
//
// What is versioned. `tenant.yaml` and the folders the head may write (`prompts/`, `legal/`, `brand/`), nothing else:
// generated files (`build/`), credentials and state never enter it, and a commit names its paths, never `-A`.
//
// A commit's author is the admin who made the change; the committer is the service. The reason, the kind of change
// (`change`, `undo`, `import`, `snapshot`) and what an undo undid travel as `Settings-*` trailers in the message, so the
// history is readable with `git log` and the service reads it back from there.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

export const STORE_PATHS = ["tenant.yaml", "prompts", "legal", "brand"];
const SERVICE = { name: "Vera Settings", email: "settings@vera.invalid" };
export const HASH = /^[0-9a-f]{7,40}$/;

export class StoreError extends Error {
  constructor(message, { code = "store", status = 500 } = {}) {
    super(message);
    this.name = "StoreError";
    this.code = code;
    this.status = status;
  }
}

export function run(git, args, { cwd, env = {}, input, allowCodes = [] } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      git,
      ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.quotepath=off", ...args],
      { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...env }, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" },
      (err, stdout, stderr) => {
        if (err && !(typeof err.code === "number" && allowCodes.includes(err.code))) {
          reject(new StoreError(`git ${args[0]} failed: ${stderr.toString("utf8").trim() || err.message}`));
          return;
        }
        resolve({ stdout, stderr, code: err?.code ?? 0 });
      },
    );
    if (input !== undefined) child.stdin.end(input);
  });
}

export const clean = (value) => String(value ?? "").replace(/[<>\r\n\0]+/g, " ").trim().slice(0, 120);

const isText = (buf) => !buf.includes(0);
const same = (a, b) => (a === null || b === null ? a === b : a.equals(b));

async function merge(git, ours, base, theirs) {
  const tmp = await mkdtemp(join(tmpdir(), "settings-merge-"));
  try {
    const [a, b, c] = ["ours", "base", "theirs"].map((n) => join(tmp, n));
    await Promise.all([writeFile(a, ours), writeFile(b, base), writeFile(c, theirs)]);
    const res = await run(git, ["merge-file", "-p", a, b, c], { cwd: tmp, allowCodes: Array.from({ length: 127 }, (_, i) => i + 1) });
    return { content: res.stdout, conflicts: res.code };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * An undo's three-way merge per file, for either store: `made(rel)` is what the change being undone left, `before(rel)` what it
 * found and `now(rel)` what is there today, each the bytes or null.
 * @returns {Promise<{ files: Map<string, Buffer|null>, conflicts: string[] }>}
 */
export async function planRestore({ git = "git", names, made, before, now }) {
  const files = new Map();
  const conflicts = [];
  for (const rel of names) {
    const base = await made(rel);
    const theirs = await before(rel);
    const ours = await now(rel);
    if (same(ours, base)) files.set(rel, theirs); // untouched since: back to the way it was
    else if (same(ours, theirs)) continue; // already the way it was
    else if (ours === null || base === null || theirs === null || !isText(ours) || !isText(base) || !isText(theirs)) conflicts.push(rel);
    else {
      const merged = await merge(git, ours, base, theirs);
      if (merged.conflicts > 0) conflicts.push(rel);
      else files.set(rel, merged.content);
    }
  }
  return { files, conflicts };
}

/**
 * @param {{ tenantDir: string, git?: string }} options
 */
export function openStore({ tenantDir, git = "git" }) {
  const dir = tenantDir;
  let root; // the repository's top, set by `init`
  let prefix = ""; // the tenant directory relative to it, "" or "<id>/"

  const g = (args, opts = {}) => run(git, args, { cwd: dir, ...opts });
  const text = async (args, opts) => (await g(args, opts)).stdout.toString("utf8");
  const only = (paths = STORE_PATHS) => ["--", ...paths];

  async function init() {
    let top = null;
    try {
      top = (await text(["rev-parse", "--show-toplevel"])).trim();
    } catch {
      top = null;
    }
    const own = top !== null && (top === dir || dirname(dir) === top);
    if (!own) {
      await text(["init", "-q", "-b", "main"]);
      top = dir;
    }
    root = top;
    const rel = relative(root, dir);
    prefix = rel ? `${rel.split(sep).join("/")}/` : "";
    return { root, prefix, ownRepository: root === dir };
  }

  const need = () => {
    if (root === undefined) throw new Error("the store is not initialised");
  };

  /** The commit that last touched the tenant's versioned files; "" before the first one. */
  async function head() {
    need();
    try {
      return (await text(["log", "-1", "--format=%H", ...only()])).trim();
    } catch {
      return "";
    }
  }

  /** Versioned files with changes not in any commit, as paths relative to the tenant directory. */
  async function dirty() {
    need();
    const out = await text(["status", "--porcelain=v1", "-z", "-uall", "--no-renames", ...only()]);
    return out
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(3))
      .map((p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p));
  }

  function identityEnv(author, when) {
    const env = {
      GIT_AUTHOR_NAME: clean(author.name) || clean(author.email),
      GIT_AUTHOR_EMAIL: clean(author.email),
      GIT_COMMITTER_NAME: SERVICE.name,
      GIT_COMMITTER_EMAIL: SERVICE.email,
    };
    if (when) {
      env.GIT_AUTHOR_DATE = when.toISOString();
      env.GIT_COMMITTER_DATE = when.toISOString();
    }
    return env;
  }

  /** Commits exactly `paths` (relative to the tenant directory), already written to disk. Returns the new commit. */
  async function commit({ paths, author, subject, body = "", trailers = {}, when }) {
    need();
    if (!author?.email) throw new StoreError("a commit needs an author", { code: "invalid", status: 400 });
    const lines = [clean(subject).slice(0, 100) || "Change settings", ""];
    if (body) lines.push(body.trim(), "");
    for (const [key, value] of Object.entries(trailers)) if (value !== undefined && value !== null && value !== "") lines.push(`Settings-${key}: ${String(value).replace(/[\r\n]+/g, " ").slice(0, 2000)}`);
    await g(["add", "-A", ...only(paths)]);
    await g(["commit", "-q", "--no-verify", "--no-gpg-sign", "-F", "-", ...only(paths)], { env: identityEnv(author, when), input: lines.join("\n") });
    return (await text(["rev-parse", "HEAD"])).trim();
  }

  /** Puts hand edits in a commit of their own, so nothing is ever lost or attributed to the wrong person. */
  async function snapshot({ when, subject = "Changes made outside Settings", author = "Edited by hand" } = {}) {
    const paths = await dirty();
    if (paths.length === 0) return null;
    return commit({ paths, author: { name: author, email: "operator@vera.invalid" }, subject, body: paths.map((p) => `- ${p}`).join("\n"), trailers: { Kind: "snapshot" }, when });
  }

  const TRAILER = /^Settings-([A-Za-z-]+): (.*)$/;
  function parseRecord(record) {
    const [hash, name, email, at, subject, body, names] = record.split("\x1f");
    // The trailers are the last paragraph and nothing else: a reason typed by a person is never read as one.
    const lines = body.trimEnd().split("\n");
    const gap = lines.lastIndexOf("");
    const tail = lines.slice(gap + 1);
    const trailers = {};
    const isTrailers = tail.length > 0 && tail.every((line) => TRAILER.test(line));
    if (isTrailers) for (const line of tail) trailers[TRAILER.exec(line)[1]] = TRAILER.exec(line)[2];
    const details = (isTrailers ? lines.slice(0, Math.max(gap, 0)) : lines).filter((line) => line.trim());
    return { id: hash, author: { name, email }, at, subject, details: details.join("\n"), kind: trailers.Kind ?? "outside", undoes: trailers.Undoes ?? null, fields: trailers.Fields ? trailers.Fields.split(", ") : [], restart: trailers.Restart ?? null, personal: trailers.Personal === "1", paths: names.split("\n").map((s) => s.trim()).filter(Boolean) };
  }

  /** The commits that touched the tenant's versioned files, newest first. Each says whether a later undo undid it. */
  async function history({ limit = 30, skip = 0 } = {}) {
    need();
    const out = await text(["log", "-n", String(limit), "--skip", String(skip), "--relative", "--name-only", "--no-renames", "--format=%x1e%H%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1f", ...only()]);
    const records = out.split("\x1e").filter((r) => r.trim()).map(parseRecord);
    // Which of them a later undo undid: read from the whole history, not just this page.
    const bodies = await text(["log", "--format=%b%x1e", ...only()]);
    const undone = new Set([...bodies.matchAll(/^Settings-Undoes: ([0-9a-f]{40})$/gm)].map((m) => m[1]));
    return records.map((r) => ({ ...r, undone: undone.has(r.id) }));
  }

  async function assertOurs(hash) {
    need();
    if (!HASH.test(hash)) throw new StoreError("that is not a version id", { code: "invalid", status: 400 });
    let full = "";
    try {
      full = (await text(["log", "-1", "--format=%H", hash, ...only()])).trim();
    } catch {
      full = "";
    }
    if (!full) throw new StoreError("there is no such change in this tenant's history", { code: "not_found", status: 404 });
    return full;
  }

  /** The patch of one commit, restricted to the tenant's versioned files, paths relative to the tenant directory. */
  async function show(hash) {
    const full = await assertOurs(hash);
    return text(["show", "--relative", "--format=", "--patch", "--no-renames", "--no-color", full, ...only()]);
  }

  /** The content of `rel` in commit `rev` (a hash or `<hash>^`), or null when it does not exist there. */
  async function fileAt(rev, rel) {
    try {
      return (await g(["show", `${rev}:./${rel}`])).stdout;
    } catch {
      return null;
    }
  }

  /** `rel` as it was after every commit that added or removed `words` in it, newest first. */
  async function versionsNaming(rel, words) {
    need();
    let hashes = [];
    try {
      hashes = (await text(["log", "--format=%H", `-S${words}`, "--", rel])).split("\n").filter(Boolean);
    } catch {
      return []; // no commit yet
    }
    const versions = await Promise.all(hashes.map((hash) => fileAt(hash, rel)));
    return versions.filter(Boolean).map((bytes) => bytes.toString("utf8"));
  }

  async function readWork(rel) {
    try {
      return await readFile(join(dir, rel));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  /**
   * What undoing `hash` would write, merged with everything changed since (`planRestore`). Returns the files to write
   * (`null` deletes) and the files whose later changes overlap so much that the undo is refused.
   */
  async function planUndo(hash) {
    const full = await assertOurs(hash);
    let parent;
    try {
      parent = (await text(["rev-parse", `${full}^`])).trim();
    } catch {
      throw new StoreError("this is the first version; there is nothing before it to go back to", { code: "conflict", status: 409 });
    }
    const names = (await text(["diff", "--relative", "--name-only", "--no-renames", parent, full, ...only()])).split("\n").filter(Boolean);
    const plan = await planRestore({ git, names, made: (rel) => fileAt(full, rel), before: (rel) => fileAt(parent, rel), now: readWork });
    return { commit: full, ...plan };
  }

  /** Restores the worktree files of `paths` to what the last commit holds (a failed change's rollback). */
  async function discard(paths) {
    need();
    const tracked = [];
    for (const p of paths) {
      if (await fileAt("HEAD", p) !== null) tracked.push(p);
      else await rm(join(dir, p), { force: true });
    }
    if (tracked.length > 0) await g(["checkout", "-q", "HEAD", "--", ...tracked]);
  }

  return { init, head, dirty, snapshot, commit, history, show, planUndo, discard, versionsNaming, readWork, root: () => root, STORE_PATHS };
}
