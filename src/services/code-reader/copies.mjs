// The copies: one bare repository per GitHub repository id, shared by the projects that link it, under `<root>/repos/<id>/`.
//
//   git/        the bare repository. Its config is written here, whole, before every fetch: nothing of the repository's own reaches it.
//   meta.json   the links that use the copy (`<project>/<link>` -> branch), its size and whether its history is kept. Its modification time is
//               when it was last used. It never leaves the service: no answer says who else has a copy.
//
// A copy is a cache. It is not backed up, it is made again when missing, and it belongs to one process: the volume is this service's alone, so
// an installation that runs two of them gives each its own.
//
// A copy holds, for each linked branch, every file under `maxFileBytes`: first the branch's last commit alone (enough to read and search),
// then its history (for `log` and `blame`), which is left out when it does not fit the limits.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const LIMITS = Object.freeze({
  /** One repository's copy on disk. */
  repositoryBytes: 4 * 1024 ** 3,
  /** All the copies together; past it the least recently used go. */
  totalBytes: 20 * 1024 ** 3,
  /** A copy nobody used for this long goes. */
  idleMs: 30 * 24 * 3600_000,
  /** A larger file is never fetched, and a read says it was left out. */
  maxFileBytes: 2 * 1024 * 1024,
  /** One fetch, from start to end. */
  fetchMs: 15 * 60_000,
  /** Fetches at once, of different repositories: each may take a few hundred MB of memory. */
  fetches: 2,
});

/** Fetched packs beyond this many are put together. */
const PACKS = 20;
const WATCH_MS = 250;

/** `code` is `not_found`, `paused` (with `reason`), `invalid`, `too_large` or `unavailable`. */
export class CodeReaderError extends Error {
  constructor(code, message, reason) {
    super(message);
    this.name = "CodeReaderError";
    this.code = code;
    if (reason) this.reason = reason;
  }
}

/** A branch name git would accept. One that starts with `-` is valid and is only ever passed inside `refs/heads/<name>`. */
export function isBranch(name) {
  return (
    typeof name === "string" && name.length > 0 && name.length <= 250 &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u0020\u007f~^:?*[\\]/.test(name) && !name.includes("..") && !name.includes("@{") && !name.endsWith(".") &&
    name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

const FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** The local name of a branch: its own name never becomes a path or an argument. */
export const refOf = (branch) => `refs/vera/${createHash("sha256").update(branch).digest("hex").slice(0, 32)}`;

/** Why a fetch failed, from what git said. `corrupt` is everything this does not know: the copy may be at fault. */
function failureOf(result, limits) {
  if (result.timedOut) return new CodeReaderError("too_large", `GitHub did not finish sending this repository within ${Math.round(limits.fetchMs / 60_000)} minutes`);
  if (result.aborted) return Object.assign(new CodeReaderError("too_large", `this repository is larger than the ${Math.round(limits.repositoryBytes / 1024 ** 2)} MB a copy may take`), { oversize: true });
  const said = result.stderr;
  if (/couldn't find remote ref/i.test(said)) return new CodeReaderError("not_found", "the linked branch is not on GitHub any more");
  if (/authentication failed|could not read (username|password)|returned error: 40[13]|invalid username/i.test(said)) return new CodeReaderError("unavailable", "GitHub refused the read access");
  if (/repository '.*' not found|returned error: 404/i.test(said)) return new CodeReaderError("not_found", "GitHub has no such repository");
  if (/no space left/i.test(said)) return new CodeReaderError("unavailable", "there is no room left for copies of repositories");
  if (/unable to access|could not resolve host|failed to connect|connection (refused|reset|timed out)|early eof|rpc failed|unexpected disconnect|hung up|returned error: 5\d\d|transfer closed|curl \d+/i.test(said)) {
    return new CodeReaderError("unavailable", "GitHub could not be reached");
  }
  return Object.assign(new CodeReaderError("unavailable", "the copy of this repository could not be updated"), { corrupt: true });
}

async function sizeOf(dir) {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile()) total += (await stat(join(entry.parentPath, entry.name)).catch(() => null))?.size ?? 0;
  }
  return total;
}

/** What a fetch that was cut off leaves behind. Only this process writes here, one fetch per copy at a time, so anything found is stale. */
async function clearLeftovers(gitDir) {
  const entries = await readdir(gitDir, { withFileTypes: true, recursive: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && /\.(lock|keep)$|^tmp_|^shallow_|^gc\.pid$/.test(entry.name)) await rm(join(entry.parentPath, entry.name), { force: true });
  }
}

/**
 * @param {object} deps
 * @param {string} deps.root
 * @param {ReturnType<import("./git.mjs").createGit>} deps.git
 * @param {Partial<typeof LIMITS>} [deps.limits]
 */
export function createCopies({ root, git, limits: overrides, now = Date.now, log = () => {} }) {
  const limits = { ...LIMITS, ...overrides };
  const repos = join(root, "repos");
  const trash = join(root, "trash");
  mkdirSync(repos, { recursive: true, mode: 0o700 });
  mkdirSync(trash, { recursive: true, mode: 0o700 });

  /** Per repository: `chain` serialises what writes, `readers` and `writers` keep a copy from being removed under them, `doomed` removes it after. */
  const states = new Map();
  const stateOf = (id) => {
    let state = states.get(id);
    if (!state) states.set(id, (state = { chain: Promise.resolve(), readers: 0, writers: 0, doomed: false }));
    return state;
  };
  function locked(id, fn) {
    const state = stateOf(id);
    state.writers += 1;
    const run = state.chain.then(fn);
    state.chain = run.then(() => {}, () => {}).then(() => {
      state.writers -= 1;
      settle(id);
    });
    return run;
  }

  let fetching = 0;
  const waiting = [];
  async function slot(fn) {
    while (fetching >= limits.fetches) await new Promise((resolve) => waiting.push(resolve));
    fetching += 1;
    try {
      return await fn();
    } finally {
      fetching -= 1;
      waiting.shift()?.();
    }
  }

  const dirOf = (id) => {
    if (!Number.isSafeInteger(id) || id <= 0) throw new CodeReaderError("invalid", "not a repository id");
    return join(repos, String(id));
  };
  const gitDirOf = (id) => join(dirOf(id), "git");
  const metaOf = (id) => join(dirOf(id), "meta.json");

  async function readMeta(id) {
    try {
      const meta = JSON.parse(await readFile(metaOf(id), "utf8"));
      return { links: {}, ...meta };
    } catch {
      return { links: {} };
    }
  }
  async function writeMeta(id, meta) {
    const file = metaOf(id);
    await writeFile(`${file}.tmp`, JSON.stringify(meta), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    await touch(id);
  }
  const touch = (id) => utimes(metaOf(id), new Date(now()), new Date(now())).catch(() => {});

  /** Gone from where anybody looks in one step, then deleted. */
  function remove(id) {
    const target = join(trash, `${id}-${randomBytes(6).toString("hex")}`);
    try {
      renameSync(dirOf(id), target);
    } catch (error) {
      if (error.code === "ENOENT") return Promise.resolve();
      throw error;
    }
    log({ level: "info", msg: "copy removed", repositoryId: id });
    return rm(target, { recursive: true, force: true });
  }

  /** A copy nobody links any more goes once nothing is on it. */
  function settle(id) {
    const state = states.get(id);
    if (!state || state.readers > 0 || state.writers > 0) return;
    if (state.doomed) remove(id).catch((error) => log({ level: "error", msg: "removing a copy failed", repositoryId: id, error: error.message }));
    states.delete(id);
  }

  async function prepare(id, url) {
    const gitDir = gitDirOf(id);
    mkdirSync(gitDir, { recursive: true, mode: 0o700 });
    await clearLeftovers(gitDir);
    if (!existsSync(join(gitDir, "objects"))) {
      const made = await git.read(gitDir, ["init", "--quiet", "--bare", "--template="]);
      if (made.code !== 0) throw new CodeReaderError("unavailable", "the copy could not be made");
    }
    const config = [
      "[core]", "\trepositoryformatversion = 1", "\tfilemode = true", "\tbare = true",
      "[extensions]", "\tpartialClone = origin",
      '[remote "origin"]', `\turl = ${url}`, "\tpromisor = true", `\tpartialclonefilter = blob:limit=${limits.maxFileBytes}`, "",
    ].join("\n");
    await writeFile(join(gitDir, "config.tmp"), config, { mode: 0o600 });
    await rename(join(gitDir, "config.tmp"), join(gitDir, "config"));
    return gitDir;
  }

  /** One `git fetch`, stopped when it takes too long or grows the copy past its limit. */
  async function fetchOnce(gitDir, { ref, branch, origin, token, extra, deadline }) {
    const full = new AbortController();
    let measuring = false;
    const watch = setInterval(async () => {
      if (measuring) return;
      measuring = true;
      if ((await sizeOf(gitDir)) > limits.repositoryBytes) full.abort();
      measuring = false;
    }, WATCH_MS);
    try {
      const args = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", ...extra, `--filter=blob:limit=${limits.maxFileBytes}`, "origin", `+refs/heads/${branch}:${ref}`];
      const result = await git.remote(gitDir, args, { token, origin, timeoutMs: Math.max(1, deadline - Date.now()), signal: full.signal });
      // A small repository can finish between two looks.
      if (result.code === 0 && (await sizeOf(gitDir)) <= limits.repositoryBytes) return;
      const failure = failureOf(result.code === 0 ? { ...result, aborted: true } : result, limits);
      if (failure.corrupt) log({ level: "warn", msg: "fetch failed", said: result.stderr.split("\n").find((line) => /^(fatal|error):/.test(line))?.slice(0, 200) });
      throw failure;
    } finally {
      clearInterval(watch);
    }
  }

  async function update(id, { url, origin, branch, link, token }) {
    const gitDir = await prepare(id, url);
    const ref = refOf(branch);
    const meta = await readMeta(id);
    const deadline = Date.now() + limits.fetchMs;
    const shallow = join(gitDir, "shallow");
    const empty = (await git.read(gitDir, ["for-each-ref", "--count=1", "refs/vera/"])).stdout.length === 0;
    const one = { ref, branch, origin, token, deadline };
    // A first copy takes the last commit alone, so that reading is possible whatever the history weighs; a repository whose history did not fit stays that way.
    await fetchOnce(gitDir, { ...one, extra: empty || meta.history === false ? ["--depth=1"] : [] });

    if (meta.history !== false && existsSync(shallow)) {
      try {
        await fetchOnce(gitDir, { ...one, extra: ["--unshallow"] });
      } catch (error) {
        // Too much history is a fact about the repository, remembered; a network that failed is tried again next time. Either way the last commit is there to read.
        if (error.code === "too_large") meta.history = false;
        await clearLeftovers(gitDir);
        log({ level: "warn", msg: "history left out", repositoryId: id, why: error.message });
        // It arrived whole between two looks at its size: start over with the last commit alone.
        if (meta.history === false && !existsSync(shallow) && stateOf(id).readers === 0) {
          await rm(gitDir, { recursive: true, force: true });
          await prepare(id, url);
          await fetchOnce(gitDir, { ...one, extra: ["--depth=1"] });
        }
      }
    }

    meta.links[link] = branch;
    meta.repositoryId = id;
    const wanted = new Set(Object.values(meta.links).map(refOf));
    const held = (await git.read(gitDir, ["for-each-ref", "--format=%(refname)", "refs/vera/"])).stdout.toString().split("\n").filter(Boolean);
    for (const name of held) if (!wanted.has(name)) await git.read(gitDir, ["update-ref", "-d", name]);

    const packs = (await readdir(join(gitDir, "objects", "pack"))).filter((name) => name.endsWith(".pack")).length;
    if (packs > PACKS && stateOf(id).readers === 0) await git.read(gitDir, ["gc", "--quiet", "--prune=now"], { timeoutMs: limits.fetchMs });

    meta.bytes = await sizeOf(dirOf(id));
    await writeMeta(id, meta);
    // Somebody links it again, whatever was about to remove it.
    stateOf(id).doomed = false;
    const head = await git.read(gitDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
    return { commit: head.stdout.toString().trim(), history: !existsSync(shallow) };
  }

  async function list() {
    const found = [];
    for (const name of await readdir(repos)) {
      const id = Number(name);
      if (!Number.isSafeInteger(id)) continue;
      const meta = await readMeta(id);
      const used = (await stat(metaOf(id)).catch(() => null))?.mtimeMs;
      // No meta yet: a first copy being made, or one a crash cut off, aged by its directory.
      found.push({ id, meta, used: used ?? (await stat(dirOf(id)).catch(() => null))?.mtimeMs ?? 0, bytes: meta.bytes ?? (await sizeOf(dirOf(id))) });
    }
    return found;
  }

  /** Removes what was not used for too long, then the least recently used until everything fits. A copy in use stays. */
  async function sweep(keep) {
    // One removed just now may still be going: what is left of it is deleted next time.
    for (const name of await readdir(trash)) await rm(join(trash, name), { recursive: true, force: true }).catch(() => {});
    const all = (await list()).sort((a, b) => a.used - b.used);
    let total = all.reduce((sum, copy) => sum + copy.bytes, 0);
    for (const copy of all) {
      if (now() - copy.used <= limits.idleMs && total <= limits.totalBytes) continue;
      const state = states.get(copy.id);
      if (copy.id === keep || (state && (state.readers > 0 || state.writers > 0))) continue;
      total -= copy.bytes;
      await remove(copy.id);
    }
  }

  return {
    limits,

    /**
     * Brings the copy to the branch's head, making it when there is none.
     * @returns {Promise<{ commit: string, history: boolean }>}
     */
    async refresh({ repositoryId: id, fullName, remote, branch, link, token }) {
      if (typeof fullName !== "string" || !FULL_NAME.test(fullName)) throw new CodeReaderError("invalid", "not a repository name");
      if (!isBranch(branch)) throw new CodeReaderError("invalid", "not a branch name");
      dirOf(id);
      const request = { url: `${remote}/${fullName}.git`, origin: new URL(remote).origin, branch, link, token };
      const answer = await locked(id, () =>
        slot(async () => {
          try {
            return await update(id, request);
          } catch (error) {
            const made = Object.keys((await readMeta(id)).links).length > 0;
            // Made again from nothing, once, when nobody reads it: a copy git cannot update although GitHub answered, or one that outgrew
            // its limit with what earlier branch heads left in it.
            if (made && (error.corrupt || error.oversize) && stateOf(id).readers === 0) {
              await remove(id);
              return await update(id, request);
            }
            if (!made && stateOf(id).readers === 0) await remove(id);
            throw error;
          }
        }),
      );
      await sweep(id).catch((error) => log({ level: "error", msg: "eviction failed", error: error.message }));
      return answer;
    },

    /**
     * Runs `fn` on the copy's branch while holding it: it is not removed until `fn` ends. Null when this link never brought the branch here,
     * so what one project reads never depends on what another one fetched.
     * @template T
     * @param {(copy: { gitDir: string, head: string, history: boolean }) => Promise<T>} fn
     * @returns {Promise<T | null>}
     */
    async use(id, link, branch, fn) {
      const gitDir = gitDirOf(id);
      const state = stateOf(id);
      if (state.doomed) return null;
      state.readers += 1;
      try {
        if ((await readMeta(id)).links[link] !== branch) return null;
        const head = await git.read(gitDir, ["rev-parse", "--quiet", "--verify", `${refOf(branch)}^{commit}`]);
        if (head.code !== 0) return null;
        await touch(id);
        return await fn({ gitDir, head: head.stdout.toString().trim(), history: !existsSync(join(gitDir, "shallow")) });
      } finally {
        state.readers -= 1;
        settle(id);
      }
    },

    /**
     * Forgets the links of a project: the one named, or all but those in `keep`. A copy left with no link is removed, once nothing reads it.
     * @param {{ project: string, link?: string, keep?: Iterable<string> }} which
     */
    async forget({ project, link, keep }) {
      const kept = new Set([...(keep ?? [])].map((id) => `${project}/${id}`));
      const drops = (key) => (link ? key === `${project}/${link}` : key.startsWith(`${project}/`) && !kept.has(key));
      for (const { id, meta } of await list()) {
        // One being fetched may be about to take the link: wait for it too.
        if (!Object.keys(meta.links).some(drops) && !states.get(id)?.writers) continue;
        await locked(id, async () => {
          const current = await readMeta(id);
          const dropped = Object.keys(current.links).filter(drops);
          if (dropped.length === 0) return;
          for (const key of dropped) delete current.links[key];
          if (Object.keys(current.links).length === 0) stateOf(id).doomed = true;
          await writeMeta(id, current);
        });
      }
    },

    sweep: () => sweep(),

    async stats() {
      const all = await list();
      return { copies: all.length, bytes: all.reduce((sum, copy) => sum + copy.bytes, 0) };
    },
  };
}
