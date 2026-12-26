// The copies: one bare repository per GitHub repository id and branch, shared by the projects that link that branch, under
// `<root>/repos/<id>-<hash of the branch>/`. Branches are kept apart so that what one costs or lacks never changes what another gets.
//
//   git/        the bare repository. Its config is written here, whole, before every fetch: nothing of the repository's own reaches it.
//   read/       what reads run in: the same objects (`alternates`) and the same `shallow`, and no remote. The files left out of a copy are
//               then just absent. A git that knows of a remote to get them from (2.56) tries to before it searches: it fails on the first
//               one, and walks the whole tree before printing a line.
//   meta.json   the repository, the branch, the links that use the copy (`<project>/<link>`), its size and whether its history is kept. Its
//               modification time is when it was last used. It never leaves the service: no answer says who else has a copy.
//
// A copy is a cache. It is not backed up, it is made again when missing, and it belongs to one process: the volume is this service's alone, so
// an installation that runs two of them gives each its own.
//
// A copy holds every file under `maxFileBytes`: first the branch's last commit alone (enough to read and search), then its history (for `log`
// and `blame`), which is left out when it does not fit the limits.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CodeReaderError, complete } from "./errors.mjs";
import { createGate } from "./gate.mjs";

export const LIMITS = Object.freeze({
  /** One copy on disk. */
  repositoryBytes: 4 * 1024 ** 3,
  /** All the copies together; past it the least recently used go. */
  totalBytes: 20 * 1024 ** 3,
  /** A copy nobody used for this long goes. */
  idleMs: 30 * 24 * 3600_000,
  /** A larger file is never fetched, and a read says it was left out. */
  maxFileBytes: 2 * 1024 * 1024,
  /** One fetch, from start to end. */
  fetchMs: 15 * 60_000,
  /** Fetches at once, of different copies: each may take a few hundred MB of memory. */
  fetches: 2,
  /** Fetches that wait for one of those; past it a new one is refused. */
  waiting: 16,
  /** How long a repository found too large is refused without being downloaded again. */
  tooLargeMs: 3600_000,
  /** The same for one GitHub did not finish sending in time. */
  slowMs: 10 * 60_000,
});

/** Fetched packs beyond this many are put together. */
const PACKS = 20;
const WATCH_MS = 250;
/** The one ref of a copy: the branch's own name never becomes a path or an argument. */
export const HEAD_REF = "refs/vera/head";
const COPY_NAME = /^(\d+)-[0-9a-f]{32}$/;

const keyOf = (id, branch) => {
  if (!Number.isSafeInteger(id) || id <= 0) throw new CodeReaderError("invalid", "not a repository id");
  return `${id}-${createHash("sha256").update(branch).digest("hex").slice(0, 32)}`;
};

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

/**
 * Why a fetch failed, from what git said. `oversize` is a fact about the repository, `timeout` may not be, and `corrupt` is everything this
 * does not know: the copy may be at fault.
 */
function failureOf(result, limits) {
  const failure = (code, message, more) => Object.assign(new CodeReaderError(code, message), more);
  if (result.timedOut) return failure("unavailable", `GitHub did not finish sending this repository within ${Math.ceil(limits.fetchMs / 60_000)} minutes`, { timeout: true });
  if (result.aborted) return failure("too_large", `this repository is larger than the ${Math.round(limits.repositoryBytes / 1024 ** 2)} MB a copy may take`, { oversize: true });
  const said = result.stderr;
  if (/couldn't find remote ref/i.test(said)) return failure("not_found", "the linked branch is not on GitHub any more");
  if (/authentication failed|could not read (username|password)|returned error: 40[13]|invalid username/i.test(said)) return failure("unavailable", "GitHub refused the read access");
  if (/repository '.*' not found|returned error: 404/i.test(said)) return failure("not_found", "GitHub has no such repository");
  if (/no space left/i.test(said)) return failure("unavailable", "there is no room left for copies of repositories");
  if (/unable to access|could not resolve host|failed to connect|connection (refused|reset|timed out)|early eof|rpc failed|unexpected disconnect|hung up|returned error: 5\d\d|transfer closed|curl \d+/i.test(said)) {
    return failure("unavailable", "GitHub could not be reached");
  }
  return failure("unavailable", "the copy of this repository could not be updated", { corrupt: true });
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

  /** Per copy: `chain` serialises what writes, `readers` and `writers` keep it from being removed under them, `doomed` removes it after. */
  const states = new Map();
  const stateOf = (key) => {
    let state = states.get(key);
    if (!state) states.set(key, (state = { chain: Promise.resolve(), readers: 0, writers: 0, doomed: false }));
    return state;
  };
  function locked(key, fn) {
    const state = stateOf(key);
    state.writers += 1;
    const run = state.chain.then(fn);
    state.chain = run.then(() => {}, () => {}).then(() => {
      state.writers -= 1;
      settle(key);
    });
    return run;
  }

  const slot = createGate({ running: limits.fetches, waiting: limits.waiting });
  /** The refreshes of a link that have not started fetching yet: a second one asked meanwhile is the same one. */
  const pending = new Map();
  /** Copies not to fetch for a while: `key` -> `{ until, error }`. And those whose history is not to be asked for. */
  const refused = new Map();
  const historyLater = new Map();

  const dirOf = (key) => join(repos, key);
  const gitDirOf = (key) => join(dirOf(key), "git");
  const readDirOf = (key) => join(dirOf(key), "read");
  const metaOf = (key) => join(dirOf(key), "meta.json");

  async function readMeta(key) {
    try {
      const meta = JSON.parse(await readFile(metaOf(key), "utf8"));
      return { links: {}, ...meta };
    } catch {
      return { links: {} };
    }
  }
  async function writeMeta(key, meta) {
    const file = metaOf(key);
    await writeFile(`${file}.tmp`, JSON.stringify(meta), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    await touch(key);
  }
  const touch = (key) => utimes(metaOf(key), new Date(now()), new Date(now())).catch(() => {});

  /** Gone from where anybody looks in one step, then deleted. */
  function remove(key) {
    const target = join(trash, `${key}-${randomBytes(6).toString("hex")}`);
    try {
      renameSync(dirOf(key), target);
    } catch (error) {
      if (error.code === "ENOENT") return Promise.resolve();
      throw error;
    }
    log({ level: "info", msg: "copy removed", copy: key });
    return rm(target, { recursive: true, force: true });
  }

  /** A copy nobody links any more goes once nothing is on it. */
  function settle(key) {
    const state = states.get(key);
    if (!state || state.readers > 0 || state.writers > 0) return;
    if (state.doomed) remove(key).catch((error) => log({ level: "error", msg: "removing a copy failed", copy: key, error: error.message }));
    states.delete(key);
  }

  async function prepare(key, url) {
    const gitDir = gitDirOf(key);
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
    await replace(join(gitDir, "config"), config);
    await makeView(readDirOf(key));
    return gitDir;
  }

  /** A file of a copy, swapped in whole: a read going on while the copy is fetched again never sees it half written. */
  async function replace(file, content) {
    await writeFile(`${file}.tmp`, content, { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  async function makeView(view) {
    mkdirSync(join(view, "objects", "info"), { recursive: true, mode: 0o700 });
    mkdirSync(join(view, "refs"), { recursive: true, mode: 0o700 });
    await replace(join(view, "HEAD"), "ref: refs/heads/none\n");
    await replace(join(view, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = true\n");
    await replace(join(view, "objects", "info", "alternates"), "../../git/objects\n");
    await symlink(join("..", "git", "shallow"), join(view, "shallow")).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }

  /** One `git fetch`, stopped when it takes too long or grows the copy past its limit. */
  async function fetchOnce(gitDir, { branch, origin, token, extra, deadline }) {
    const full = new AbortController();
    let measuring = false;
    const watch = setInterval(async () => {
      if (measuring) return;
      measuring = true;
      if ((await sizeOf(gitDir)) > limits.repositoryBytes) full.abort();
      measuring = false;
    }, WATCH_MS);
    try {
      const args = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", ...extra, `--filter=blob:limit=${limits.maxFileBytes}`, "origin", `+refs/heads/${branch}:${HEAD_REF}`];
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

  async function update(key, { repositoryId, url, origin, branch, link, token }) {
    const gitDir = await prepare(key, url);
    const meta = await readMeta(key);
    const shallow = join(gitDir, "shallow");
    const present = await git.read(gitDir, ["for-each-ref", "--count=1", HEAD_REF]);
    // git refuses a ref whose object is gone: the copy is at fault, and made again.
    if (present.code > 0) throw Object.assign(new CodeReaderError("unavailable", "the copy of this repository could not be updated"), { corrupt: true });
    const empty = complete(present).stdout.length === 0;
    const one = { branch, origin, token, deadline: Date.now() + limits.fetchMs };
    // A first copy takes the last commit alone, so that reading is possible whatever the history weighs; one without history stays so.
    await fetchOnce(gitDir, { ...one, extra: empty || existsSync(shallow) ? ["--depth=1"] : [] });

    if (meta.history !== false && existsSync(shallow) && !(historyLater.get(key) > now())) {
      try {
        await fetchOnce(gitDir, { ...one, extra: ["--unshallow"] });
      } catch (error) {
        // Too much history is a fact about the repository, remembered; a network that failed or was slow is tried again later. Either way the last commit is there to read.
        if (error.oversize) meta.history = false;
        if (error.timeout) historyLater.set(key, now() + limits.slowMs);
        await clearLeftovers(gitDir);
        log({ level: "warn", msg: "history left out", repositoryId, why: error.message });
        // It arrived whole between two looks at its size: start over with the last commit alone.
        if (meta.history === false && !existsSync(shallow) && stateOf(key).readers === 0) {
          await rm(gitDir, { recursive: true, force: true });
          await prepare(key, url);
          await fetchOnce(gitDir, { ...one, extra: ["--depth=1"] });
        }
      }
    }

    const packs = (await readdir(join(gitDir, "objects", "pack"))).filter((name) => name.endsWith(".pack")).length;
    if (packs > PACKS && stateOf(key).readers === 0) await git.read(gitDir, ["gc", "--quiet", "--prune=now"], { timeoutMs: limits.fetchMs });

    const head = complete(await git.read(gitDir, ["rev-parse", "--verify", `${HEAD_REF}^{commit}`]));
    meta.links[link] = true;
    Object.assign(meta, { repositoryId, branch, bytes: await sizeOf(dirOf(key)) });
    await writeMeta(key, meta);
    // Somebody links it again, whatever was about to remove it.
    stateOf(key).doomed = false;
    return { commit: head.stdout.toString().trim(), history: !existsSync(shallow) };
  }

  async function list() {
    const found = [];
    for (const key of await readdir(repos)) {
      if (!COPY_NAME.test(key)) continue;
      const meta = await readMeta(key);
      const used = (await stat(metaOf(key)).catch(() => null))?.mtimeMs;
      // No meta yet: a first copy being made, or one a crash cut off, aged by its directory.
      found.push({ key, meta, used: used ?? (await stat(dirOf(key)).catch(() => null))?.mtimeMs ?? 0, bytes: meta.bytes ?? (await sizeOf(dirOf(key))) });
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
      const state = states.get(copy.key);
      if (copy.key === keep || (state && (state.readers > 0 || state.writers > 0))) continue;
      total -= copy.bytes;
      await remove(copy.key);
    }
  }
  const evict = (keep) => sweep(keep).catch((error) => log({ level: "error", msg: "eviction failed", error: error.message }));

  /** The fetch of one refresh, once it has its turn: the token is minted here, so that waiting never uses it up. */
  async function bring(key, { repositoryId, branch, link, remote, grant }) {
    const given = await grant();
    if (given.repositoryId !== repositoryId || given.branch !== branch) throw new CodeReaderError("unavailable", "the link changed just now: try again");
    if (typeof given.fullName !== "string" || !FULL_NAME.test(given.fullName)) throw new CodeReaderError("invalid", "not a repository name");
    const request = { repositoryId, url: `${remote}/${given.fullName}.git`, origin: new URL(remote).origin, branch, link, token: given.token };
    const done = (answer) => ({ ...answer, folder: given.folder });
    try {
      return done(await update(key, request));
    } catch (error) {
      await clearLeftovers(gitDirOf(key));
      let made = Object.keys((await readMeta(key)).links).length > 0;
      try {
        // Made again from nothing, once, when nobody reads it: a copy git cannot update although GitHub answered, or one that outgrew its
        // limit with what earlier branch heads left in it.
        if (made && (error.corrupt || error.oversize) && stateOf(key).readers === 0) {
          made = false;
          await remove(key);
          return done(await update(key, request));
        }
        throw error;
      } catch (final) {
        if (final.timeout) refused.set(key, { until: now() + limits.slowMs, error: final });
        else if (final.oversize && !made) refused.set(key, { until: now() + limits.tooLargeMs, error: final });
        if (!made && stateOf(key).readers === 0) await remove(key);
        throw final;
      }
    }
  }

  const started = evict();

  return {
    limits,
    /** The eviction run when the service starts. */
    started,

    /**
     * Brings the copy of a link's branch to its head, making it when there is none. `grant` mints the read access and is called when the
     * fetch starts.
     * @param {{ repositoryId: number, branch: string, link: string, remote: string, grant: () => Promise<{ token: string, fullName: string, repositoryId: number, branch: string, folder?: string }> }} request
     * @returns {Promise<{ commit: string, history: boolean, folder?: string }>}
     */
    async refresh(request) {
      if (!isBranch(request.branch)) throw new CodeReaderError("invalid", "not a branch name");
      const key = keyOf(request.repositoryId, request.branch);
      const no = refused.get(key);
      if (no?.until > now()) throw new CodeReaderError(no.error.code, no.error.message);
      const same = `${key}|${request.link}`;
      const waiting = pending.get(same);
      if (waiting) return waiting;
      let succeeded = false;
      const run = (async () => {
        try {
          const answer = await locked(key, () =>
            slot("fetch", () => {
              // From here on a new request is a new fetch: a push made meanwhile must be in its answer.
              pending.delete(same);
              return bring(key, request);
            }),
          );
          succeeded = true;
          return answer;
        } finally {
          await evict(succeeded ? key : undefined);
        }
      })();
      pending.set(same, run);
      // One refused a place never started: it must not be handed to the next.
      run.catch(() => pending.get(same) === run && pending.delete(same));
      return run;
    },

    /**
     * Runs `fn` on a link's copy while holding it: it is not removed until `fn` ends. Null when this link never brought the branch here,
     * so what one project reads never depends on what another one fetched.
     * @template T
     * @param {(copy: { gitDir: string, head: string, history: boolean, tooLarge: boolean }) => Promise<T>} fn
     * @returns {Promise<T | null>}
     */
    async use(id, link, branch, fn) {
      const key = keyOf(id, branch);
      const gitDir = gitDirOf(key);
      const state = stateOf(key);
      if (state.doomed) return null;
      state.readers += 1;
      try {
        const meta = await readMeta(key);
        if (!meta.links[link]) return null;
        const head = complete(await git.read(gitDir, ["rev-parse", "--quiet", "--verify", `${HEAD_REF}^{commit}`]), [0, 1, 128]);
        if (head.code !== 0) return null;
        await touch(key);
        return await fn({ gitDir: readDirOf(key), head: head.stdout.toString().trim(), history: !existsSync(join(gitDir, "shallow")), tooLarge: meta.history === false });
      } finally {
        state.readers -= 1;
        settle(key);
      }
    },

    /**
     * Forgets the links of a project: the one named, or all but those in `keep` (a link that moved to another branch or repository leaves
     * the copy it had). A copy left with no link is removed, once nothing reads it.
     * @param {{ project: string, link?: string, keep?: { id: string, repositoryId: number, branch: string }[] }} which
     */
    async forget({ project, link, keep }) {
      const kept = new Map((keep ?? []).map((each) => [`${project}/${each.id}`, each]));
      const drops = (meta) => (name) => {
        if (link !== undefined) return name === `${project}/${link}`;
        if (!name.startsWith(`${project}/`)) return false;
        const still = kept.get(name);
        return still?.repositoryId !== meta.repositoryId || still.branch !== meta.branch;
      };
      for (const { key, meta } of await list()) {
        // One being fetched may be about to take the link: wait for it too.
        if (!Object.keys(meta.links).some(drops(meta)) && !states.get(key)?.writers) continue;
        await locked(key, async () => {
          const current = await readMeta(key);
          const dropped = Object.keys(current.links).filter(drops(current));
          if (dropped.length === 0) return;
          for (const name of dropped) delete current.links[name];
          if (Object.keys(current.links).length === 0) stateOf(key).doomed = true;
          await writeMeta(key, current);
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
