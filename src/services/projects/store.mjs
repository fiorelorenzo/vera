// One local git repository per project: every change is one commit with its author, so it can be listed and undone, and nothing is
// ever pushed. A write names the version it was built on (the git blob id of the file it read) and is refused when the file has
// moved on. Reads come from git's own objects, never from a working tree a writer is in the middle of changing.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { hasOtherAuthor, rewriteAuthors, versionsAuthoredBy } from "../../erasure/forget.mjs";

const exec = promisify(execFile);
const MiB = 1024 * 1024;

export const LIMITS = Object.freeze({
  pageBytes: MiB,
  fileBytes: 20 * MiB,
  projectBytes: 500 * MiB,
  files: 2000,
  depth: 6,
  segmentChars: 120,
  // A file system's own limit on one name, which non-Latin letters reach first.
  segmentBytes: 255,
  pathChars: 240,
  historyEntries: 200,
});

/** A refused operation. `code` is what a caller maps: `not_found`, `conflict`, `invalid`, `too_large`. */
export class ProjectError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "ProjectError";
    this.code = code;
    Object.assign(this, extra);
  }
}

const invalid = (message) => new ProjectError("invalid", message);

/** A repository's name: a head project id, or `frame-<user id>`. Anything else never becomes a path. */
const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const PAGE = /\.(md|txt)$/i;
const COMMIT = /^[0-9a-f]{40}$/;
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u001f\u007f\\]/;

/** A page's path inside its project, or a refusal. No segment starts with a dot, so `.git` and `..` cannot be named. */
export function checkPath(path, limits = LIMITS) {
  if (typeof path !== "string" || path.length === 0) throw invalid("a path is needed");
  const clean = path.normalize("NFC");
  if (clean.length > limits.pathChars) throw invalid(`a path is at most ${limits.pathChars} characters`);
  if (UNPRINTABLE.test(clean)) throw invalid("a path has no control characters or backslashes");
  const segments = clean.split("/");
  if (segments.length > limits.depth) throw invalid(`a path is at most ${limits.depth} folders deep`);
  for (const segment of segments) {
    if (segment === "" || segment.startsWith(".") || segment !== segment.trim() || segment.length > limits.segmentChars || Buffer.byteLength(segment) > limits.segmentBytes) {
      throw invalid(`"${clean.slice(0, 80)}" is not a page path: folders and names are not empty, do not start with a dot or end with a space`);
    }
  }
  return clean;
}

export const isPagePath = (path) => PAGE.test(path);

/** The version of a file's content: git's own blob id, so it matches what the repository lists. */
export function versionOf(content) {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

const ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1", GIT_COMMITTER_NAME: "vera-projects", GIT_COMMITTER_EMAIL: "vera-projects@localhost" });

/**
 * @param {object} config
 * @param {string} config.root  holds `<id>/` per repository
 * @param {Partial<typeof LIMITS>} [config.limits]
 */
export function createStore({ root, limits: overrides } = {}) {
  const limits = { ...LIMITS, ...overrides };
  const chains = new Map();

  /** Serialises every mutation of one repository. */
  function locked(id, fn) {
    const run = (chains.get(id) ?? Promise.resolve()).then(fn, fn);
    const settled = run.then(() => undefined, () => undefined);
    chains.set(id, settled);
    settled.then(() => chains.get(id) === settled && chains.delete(id));
    return run;
  }

  const dirOf = (id) => {
    if (!REPO_ID.test(id ?? "")) throw new ProjectError("not_found", "no such project");
    return join(root, id);
  };
  const exists = (id) => existsSync(join(dirOf(id), ".git"));

  const git = async (id, args, { encoding = "utf8", env } = {}) => {
    const { stdout } = await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false", "-c", "core.autocrlf=false", ...args], {
      cwd: dirOf(id),
      encoding,
      maxBuffer: 64 * MiB,
      timeout: 120_000,
      env: { ...process.env, ...ENV, ...env },
    });
    return stdout;
  };

  /** `[{ path, version, size }]` of the newest commit, empty for a repository with none. */
  async function files(id) {
    if (!exists(id)) return [];
    let raw;
    try {
      raw = await git(id, ["ls-tree", "-r", "-l", "-z", "HEAD"]);
    } catch {
      return [];
    }
    return raw
      .split("\0")
      .filter(Boolean)
      .map((row) => {
        const tab = row.indexOf("\t");
        const [, , version, size] = row.slice(0, tab).split(/ +/);
        return { path: row.slice(tab + 1), version, size: Number(size) };
      });
  }

  /** The bytes of one blob. */
  const blob = (id, version) => git(id, ["cat-file", "blob", version], { encoding: "buffer" });

  /** `{ path, version, size, content }`, or a `not_found`. */
  async function read(id, path) {
    const wanted = checkPath(path, limits);
    const entry = (await files(id)).find((file) => file.path === wanted);
    if (!entry) throw new ProjectError("not_found", `no page at ${wanted}`);
    return { ...entry, content: await blob(id, entry.version) };
  }

  /** The bytes the repository's history takes on disk. */
  async function historyBytes(id) {
    const out = await git(id, ["count-objects", "-v"]);
    const kib = (key) => Number(new RegExp(`^${key}: (\\d+)`, "m").exec(out)?.[1] ?? 0);
    return (kib("size") + kib("size-pack")) * 1024;
  }

  async function ensure(id) {
    if (exists(id)) return;
    mkdirSync(dirOf(id), { recursive: true, mode: 0o700 });
    await git(id, ["init", "-q", "-b", "main"]);
  }

  const oneLine = (value) => String(value).replace(/[\s\u0000-\u001f]+/g, " ").trim().slice(0, 200);

  /** `actor`: `{ kind: "person" | "voice" | "machine", email, voice?, machine?, chat? }`. */
  async function commit(id, subject, actor, extra = {}) {
    const email = oneLine(actor.email || "unknown").replace(/[<> ]/g, "");
    const by = actor.kind === "voice" ? `${actor.voice} for ${email}` : actor.kind === "machine" ? `${actor.app ?? actor.machine ?? "machine"} for ${email}` : email;
    const trailers = Object.entries({ Actor: actor.kind, Voice: actor.voice, Machine: actor.machine, App: actor.app, Chat: actor.chat, ...extra })
      .filter(([, value]) => value !== undefined && value !== null && value !== "")
      .map(([key, value]) => `${key}: ${oneLine(value)}`)
      .join("\n");
    await git(id, ["commit", "-q", "--no-verify", "-m", oneLine(subject), "-m", trailers], {
      env: { GIT_AUTHOR_NAME: oneLine(by).replace(/[<>]/g, "") || "vera", GIT_AUTHOR_EMAIL: email },
    });
    return (await git(id, ["rev-parse", "HEAD"])).trim();
  }

  /** Puts the working tree back on the newest commit after a change that failed half way. Only ever called by the one writer of a repository, so a lock left behind is stale. */
  async function discard(id) {
    for (const stale of ["index.lock", "HEAD.lock", "refs/heads/main.lock"]) rmSync(join(dirOf(id), ".git", stale), { force: true });
    await git(id, ["revert", "--quit"]).catch(() => {});
    await git(id, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "."]).catch(() => {});
    await git(id, ["reset", "-q", "--hard"]).catch(() => {});
    await git(id, ["clean", "-q", "-f", "-d"]).catch(() => {});
  }

  const conflict = (path, current) =>
    new ProjectError("conflict", current ? `${path} has changed since you read it: read it again and redo your change on top of it` : `${path} no longer exists`, { path, current });

  /**
   * Writes one change of one or more files as one commit.
   *
   * @param {string} id
   * @param {Array<{ path: string, content: Buffer | string | null, base?: string | null }>} changes `content: null` removes the file.
   *   `base` is the version the writer read; `null` or absent says the file must not exist yet.
   * @param {object} actor
   * @param {{ subject?: string, op?: string }} [meta]
   * @returns {Promise<{ commit: string | null, files: Array<{ path: string, version: string | null }> }>} `commit` is null when nothing changed
   */
  function write(id, changes, actor, { subject, op = "write" } = {}) {
    return locked(id, async () => {
      if (!Array.isArray(changes) || changes.length === 0) throw invalid("nothing to write");
      const current = new Map((await files(id)).map((file) => [file.path, file]));
      const next = new Map([...current].map(([path, file]) => [path, file.size]));
      const planned = new Map();
      for (const change of changes) {
        const path = checkPath(change.path, limits);
        if (planned.has(path)) throw invalid(`${path} is named twice`);
        const version = current.get(path)?.version ?? null;
        if ((change.base || null) !== version) {
          if (!change.base && version) throw new ProjectError("conflict", `${path} already exists: read it and write on top of its version`, { path, current: version });
          throw conflict(path, version);
        }
        if (change.content === null) {
          if (!version) throw new ProjectError("not_found", `no page at ${path}`);
          next.delete(path);
          planned.set(path, null);
          continue;
        }
        const content = Buffer.isBuffer(change.content) ? change.content : Buffer.from(String(change.content), "utf8");
        const cap = isPagePath(path) ? limits.pageBytes : limits.fileBytes;
        if (content.length > cap) throw new ProjectError("too_large", `${path} is ${content.length} bytes; the limit is ${cap}`);
        next.set(path, content.length);
        planned.set(path, content);
      }
      for (const path of planned.keys()) {
        if (planned.get(path) === null) continue;
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i += 1) {
          const folder = parts.slice(0, i).join("/");
          if (next.has(folder)) throw invalid(`${folder} is a page, not a folder`);
        }
        if ([...next.keys()].some((other) => other.startsWith(`${path}/`))) throw invalid(`${path} is a folder, not a page`);
      }
      if (next.size > limits.files) throw new ProjectError("too_large", `a project holds at most ${limits.files} pages and documents`);
      const added = [...planned].reduce((sum, [path, content]) => sum + (content && versionOf(content) !== current.get(path)?.version ? content.length : 0), 0);
      if (added > 0) {
        const used = (exists(id) ? await historyBytes(id) : 0) + [...next.values()].reduce((a, b) => a + b, 0);
        if (used + added > limits.projectBytes) throw new ProjectError("too_large", `this would pass the project's quota of ${limits.projectBytes} bytes, history included`);
      }
      await ensure(id);
      try {
        for (const [path, content] of planned) {
          const target = join(dirOf(id), path);
          if (content === null) {
            rmSync(target, { force: true });
            continue;
          }
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, content);
        }
        const paths = [...planned.keys()];
        await git(id, ["add", "-A", "-f", "--", ...paths]);
        const staged = await git(id, ["diff", "--cached", "--name-only"]);
        const results = paths.map((path) => ({ path, version: planned.get(path) === null ? null : versionOf(planned.get(path)) }));
        if (!staged.trim()) return { commit: null, files: results };
        const summary = subject ?? `${op} ${paths.length === 1 ? paths[0] : `${paths.length} files`}`;
        return { commit: await commit(id, summary, actor, { Op: op }), files: results };
      } catch (error) {
        await discard(id);
        throw error;
      }
    });
  }

  /** At the start of the service: whatever a stopped process left half done is dropped, so it never joins the next commit or blocks it. */
  async function recover() {
    const ids = existsSync(root) ? readdirSync(root).filter((id) => REPO_ID.test(id) && exists(id)) : [];
    for (const id of ids) await locked(id, () => discard(id));
  }

  /** The changes of a repository, newest first, optionally those that touched `path`. */
  async function history(id, { path, limit = 30 } = {}) {
    if (!exists(id)) return [];
    const count = Math.min(Math.max(Number(limit) || 30, 1), limits.historyEntries);
    let raw;
    try {
      raw = await git(id, ["log", `-n${count}`, "--no-renames", "--name-only", "-z", "--format=%x1e%H%x1f%cI%x1f%an%x1f%s%x1f%(trailers:only,unfold)%x1d", ...(path ? ["--", checkPath(path, limits)] : [])]);
    } catch {
      return [];
    }
    return raw
      .split("\x1e")
      .filter((record) => record.trim())
      .map((record) => {
        const [head, names = ""] = record.split("\x1d");
        const [sha, at, author, subject, trailers = ""] = head.split("\x1f");
        const t = Object.fromEntries(trailers.split("\n").filter((line) => line.includes(": ")).map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]));
        return {
          commit: sha,
          at,
          author,
          subject,
          actor: t.Actor ?? null,
          voice: t.Voice ?? null,
          chat: t.Chat ?? null,
          op: t.Op ?? null,
          undoes: t.Undoes ?? null,
          paths: names.split("\0").map((name) => name.replace(/^\n/, "")).filter(Boolean),
        };
      });
  }

  /** Every version, newest first, with the address it was made under, for a person's export (`export.mjs`). */
  async function versions(id) {
    // A repository with no version yet has no head; any other failure is one, and the export says it failed rather than give less.
    if (!exists(id) || !(await git(id, ["rev-parse", "--verify", "-q", "HEAD"]).then(() => true, (error) => error.code !== 1))) return [];
    // NUL separated: a line listing puts a name holding `"` in quotes, and a quoted name matches no page.
    const raw = await git(id, ["log", "--no-renames", "--name-only", "-z", "--format=%x1e%H%x1f%cI%x1f%an%x1f%ae%x1f%s%x1d"]);
    return raw
      .split("\x1e")
      .filter((record) => record.trim())
      .map((record) => {
        const [head, names = ""] = record.split("\x1d");
        const [sha, at, author, email, subject] = head.split("\x1f");
        return { commit: sha, at, author, email, subject, paths: names.split("\0").map((name) => name.replace(/^\n/, "")).filter(Boolean) };
      });
  }

  /** The page at `path` as `sha` left it, or null where that version removed it. */
  const blobAt = async (id, sha, path) => ((await git(id, ["ls-tree", sha, "--", path])).trim() ? git(id, ["show", `${sha}:${path}`], { encoding: "buffer" }) : null);

  /** The lines a version added to the page at `path`, without what stood around or gave way to them. */
  async function addedLines(id, sha, path) {
    // Literal: a name holding `*` or `[` is one page, never a pattern.
    const out = await git(id, ["--literal-pathspecs", "show", "--no-renames", "--unified=0", "--format=", sha, "--", path]);
    const lines = out.split("\n");
    return lines.slice(lines.findIndex((line) => line.startsWith("@@"))).filter((line) => line.startsWith("+")).map((line) => line.slice(1));
  }

  /** `path -> the newest change that touched it`, in one walk of the history. */
  async function lastChanges(id) {
    const out = new Map();
    for (const change of await history(id, { limit: limits.historyEntries })) {
      for (const path of change.paths) if (!out.has(path)) out.set(path, change);
    }
    return out;
  }

  /** Undoes one change with a new one. Refused, leaving everything as it was, when a later change stands on the same lines. */
  function undo(id, sha, actor) {
    return locked(id, async () => {
      if (!COMMIT.test(sha ?? "") || !exists(id)) throw new ProjectError("not_found", "no such change");
      try {
        await git(id, ["merge-base", "--is-ancestor", sha, "HEAD"]);
      } catch {
        throw new ProjectError("not_found", "no such change");
      }
      // The commit that started a project holds every starting page at once, and nothing seeds them again.
      if ((await git(id, ["show", "-s", "--format=%(trailers:key=Op,valueonly)", sha])).trim() === "frame") throw new ProjectError("invalid", "the starting pages cannot be undone: edit or delete them one by one");
      const paths = (await git(id, ["show", "--no-renames", "--name-only", "-z", "--format=", sha])).split("\0").filter(Boolean);
      try {
        await git(id, ["revert", "--no-commit", sha]);
        const staged = await git(id, ["diff", "--cached", "--name-only"]);
        if (!staged.trim()) throw new ProjectError("conflict", "that change is already undone");
        const id7 = sha.slice(0, 7);
        const revision = await commit(id, `undo ${id7} (${paths.length === 1 ? paths[0] : `${paths.length} files`})`, actor, { Op: "undo", Undoes: sha });
        await git(id, ["revert", "--quit"]).catch(() => {});
        return { commit: revision, paths };
      } catch (error) {
        await git(id, ["revert", "--quit"]).catch(() => {});
        await discard(id);
        if (error instanceof ProjectError) throw error;
        throw new ProjectError("conflict", "that change cannot be undone on its own: a later change stands on the same text");
      }
    });
  }

  /** The repositories there are. */
  const ids = () => (existsSync(root) ? readdirSync(root).filter((id) => REPO_ID.test(id) && exists(id)) : []);

  /** Removes a repository, pages and history; true when there was one. */
  const destroy = (id) =>
    locked(id, () => {
      const there = exists(id);
      rmSync(dirOf(id), { recursive: true, force: true });
      return there;
    });

  /** Replaces a person as the author of the versions they made (`../../erasure/forget.mjs`); true when a commit changed. */
  const forgetAuthor = (id, person) => locked(id, async () => exists(id) && (await rewriteAuthors({ dir: dirOf(id), person })) > 0);

  /** How many versions still name the person as their author. */
  const authored = (id, person) => locked(id, async () => (exists(id) ? versionsAuthoredBy({ dir: dirOf(id), person }) : 0));

  /** Whether somebody else made any version; yes too when the history cannot be read, so that nothing of theirs is destroyed by guessing. */
  const writtenByOthers = (id, person) => locked(id, async () => exists(id) && (await hasOtherAuthor({ dir: dirOf(id), person }).catch(() => true)));

  /** The machine whose change last wrote line `line` (from 1) of the page at `path`, or '' for a person's, a voice's or none. */
  async function machineOfLine(id, path, line) {
    const blamed = await git(id, ["blame", "--porcelain", "-L", `${line},${line}`, "HEAD", "--", checkPath(path, limits)]);
    return (await git(id, ["show", "-s", "--format=%(trailers:key=Machine,valueonly)", blamed.slice(0, 40)])).trim();
  }

  /** Whether any line of the page as it is now was written by `machine`. */
  async function writtenIn(id, path, machine) {
    const blamed = await git(id, ["blame", "--porcelain", "HEAD", "--", checkPath(path, limits)]);
    const commits = [...new Set(blamed.match(/^[0-9a-f]{40}(?= )/gm) ?? [])];
    if (commits.length === 0) return false;
    const machines = await git(id, ["show", "-s", "--format=%(trailers:key=Machine,valueonly)", ...commits]);
    return machines.split("\n").some((line) => line.trim() === machine);
  }

  /** The machine that created the page at `path` as it is now, or '' for a person's or a voice's. */
  async function machineOfPage(id, path) {
    return (await git(id, ["log", "-n1", "--diff-filter=A", "--no-renames", "--format=%(trailers:key=Machine,valueonly)", "HEAD", "--", checkPath(path, limits)])).trim();
  }

  return { machineOfPage, machineOfLine, writtenIn, limits, exists, files, read, blob, write, history, lastChanges, undo, recover, ids, destroy, forgetAuthor, authored, writtenByOthers, versions, blobAt, addedLines };
}
