// LOR-794: the repositories an administrator adds from Settings (`dispatch.repos`), cloned into the installation's own repository folder
// (the first of `dispatch.repoRoots`: the services' `home/projects` on a compose install) and kept fetched, so `list_repos` offers them
// like any repository a person put there by hand.
//
// Declarative: Settings writes the list into the tenant file and this reads it, so there is one record of what an installation has, it is
// in the history with an undo, and the same code runs on a box with systemd and in the dispatch container, on either harness. Each pass
// compares the list with what it made before (`<state>/repo-sync.json`) and does the difference:
//
//   - a repository in the list with no folder is cloned into `.<name>.cloning-<pid>`, which the repository scan skips (a name that begins
//     with a dot), and moved into place only when the clone finished, so `list_repos` never offers a half clone;
//   - one it cloned is fetched every FETCH_EVERY_MS, and its checked-out branch moved forward when that is a fast-forward and nothing in
//     the folder was changed;
//   - a folder it made whose repository left the list is removed, unless an assignment still has a worktree of it (the reaper clears that
//     first; the next pass tries again). A folder it did not make is never touched: a name already taken by someone's own checkout is a
//     refusal that says so.
//
// A repository is cloned and fetched with a READ-ONLY installation token of the GitHub App narrowed to that one repository (`clone-token` of the Settings service,
// LOR-813; no person is asked, the sync has none), or without a token when the app cannot make one: a public repository still clones, and a private one fails with the
// code `app`, which says to install the app on it. After a clone the repository's setup command is read, from the same source a run uses
// (`setupCommandSource`: the tenant's `setupCommands`, else the checkout's lockfile), and shown with the repository.
//
// The token is given to the one git call through the environment as an `http.<host>/.extraHeader` scoped to the repository's own host (`withExtraHeader`), never in the
// address, in the repository's own configuration or on a command line, and the address the clone records as `origin` is the plain one. Every git call goes through
// `safe-git.mjs` (no configuration, hook, helper or program a repository names is run).
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseRepoUrl } from "@assistant/core/repo-url.mjs";
import { safeGitArgs, safeGitEnv, withExtraHeader } from "@assistant/harness-local/safe-git.mjs";
import { setupCommandSource } from "@assistant/harness-local/worker-runner.mjs";

export const FETCH_EVERY_MS = 30 * 60_000;
/** A repository whose clone or fetch failed is tried again this often (and at once when the list changes). */
export const RETRY_EVERY_MS = 5 * 60_000;
/** A repository that failed for want of the GitHub App is tried again sooner: installing it on the repository is a minute's work and the person is waiting for the clone. */
export const APP_RETRY_EVERY_MS = 60_000;
const CLONE_TIMEOUT_MS = 15 * 60_000;
const FETCH_TIMEOUT_MS = 5 * 60_000;
const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/** `~` and `~/x` against `home`; anything else as written. */
const expand = (path, home) => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);

/** What git said, as a code the Settings area words in the person's language and a short English sentence for the log and the API. Never carries a key. */
export function describeGitFailure(output) {
  const text = String(output ?? "");
  if (/terminal prompts disabled|could not read Username|Authentication failed|HTTP Basic: Access denied|returned error: 40[13]|Bad credentials/i.test(text)) {
    return { code: "auth", message: "the repository asked for a sign-in: it is private and the GitHub App's token was refused or could not be made" };
  }
  if (/not found|does not exist|returned error: 404/i.test(text)) {
    return { code: "not_found", message: "the repository was not found, or it is private and the GitHub App cannot read it" };
  }
  if (/Could not resolve host|Connection (timed out|refused|reset)|unable to access|Failed to connect|SSL|TLS|Temporary failure/i.test(text)) {
    return { code: "network", message: "the host could not be reached from this installation" };
  }
  return { code: "failed", message: "git could not finish; the operator can read the dispatch service's log" };
}

/** The failure of a clone or fetch that had no token: a repository that asks for a sign-in is one the GitHub App is not installed on (or is not set up for), and the words say so. */
export const APP_FAILURE = Object.freeze({ code: "app", message: "the repository is private and the GitHub App is not installed on it (or is not set up): install the app on this repository from Settings, then it is cloned" });

/** Runs git without blocking the server: `{ ok, output }`. `auth` is `{ origin, token }` for a repository the GitHub App can read. */
export function runGit(args, { cwd, auth, timeoutMs, env = process.env } = {}) {
  const childEnv = safeGitEnv(env);
  if (auth) {
    // The header is scoped to the repository's own host: a redirect to another host does not carry it.
    Object.assign(childEnv, withExtraHeader(childEnv, auth));
  }
  return new Promise((done) => {
    execFile("git", safeGitArgs(args), { cwd, env: childEnv, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      done({ ok: error === null, output: `${stderr ?? ""}${stdout ?? ""}`.slice(-2000) });
    });
  });
}

const readdirSafe = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * @param {{
 *   repos: () => { entries: Array<{ url: string }>, host?: string, setupCommands?: Record<string, string>, root: string, worktreeRoot: string } | null,
 *   cloneToken: (repo: { host: string, owner: string, repo: string }) => Promise<{ origin: string, token: string } | null>,
 *   stateFile: string,
 *   git?: typeof runGit,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} options `repos` reads the tenant's list afresh each pass (null when this installation has no worker harness); `cloneToken` is the
 *   GitHub App's read-only token for one repository (cached by its maker), or null (or a throw) when the app cannot make one.
 */
/** The file the clone sync keeps its record in (`<home>/.local/state/assistant-repos/repo-sync.json`). */
export const repoSyncStateFile = (home) => join(home, ".local", "state", "assistant-repos", "repo-sync.json");

/**
 * The folders the sync is taking away (LOR-940): the record says `removing`, because the entry left the list (or its last owner did) and an assignment still works
 * in the folder. Read from the file at each call, so a folder is never offered to anybody once the sync has said it is leaving; a missing or unreadable file is no folder.
 * @param {string} stateFile
 * @returns {Set<string>}
 */
export function leavingRepos(stateFile) {
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
    const rows = parsed && typeof parsed.repos === "object" && parsed.repos !== null ? parsed.repos : {};
    return new Set(Object.entries(rows).filter(([, row]) => row?.state === "removing").map(([name]) => name));
  } catch {
    return new Set();
  }
}

export function createRepoSync({ repos, cloneToken, stateFile, git = runGit, now = Date.now, log = () => {} }) {
  /** @type {Record<string, { url: string, state: string, fetchedAt?: number, error?: { code: string, message: string }, attemptedAt?: number }>} */
  let record = load();
  let running = null;
  let rerun = false;
  let timer = null;

  function load() {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
      return parsed && typeof parsed.repos === "object" && parsed.repos !== null ? parsed.repos : {};
    } catch {
      return {};
    }
  }

  function save() {
    mkdirSync(dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, repos: record }, null, 2), { mode: 0o600 });
    renameSync(tmp, stateFile);
  }

  const set = (name, patch) => {
    record[name] = { ...record[name], ...patch };
    save();
  };

  /** `{ origin, token }`: the read-only token of the GitHub App for this one repository, or null when the app cannot make one (a public repository still clones). Never throws. */
  async function authFor(wanted) {
    try {
      return (await cloneToken({ host: wanted.host, owner: wanted.owner, repo: wanted.repo })) ?? null;
    } catch {
      return null;
    }
  }

  /** What went wrong, from what git said: a sign-in asked of a call that had no token is the app missing, not a key refused. */
  const whyOf = (output, auth) => {
    const why = describeGitFailure(output);
    return why.code === "auth" && !auth ? APP_FAILURE : why;
  };

  async function clone(name, wanted, where) {
    const tmp = join(where.root, `.${name}.cloning-${process.pid}`);
    rmSync(tmp, { recursive: true, force: true });
    set(name, { url: wanted.url, state: "cloning", error: undefined, attemptedAt: now() });
    const auth = await authFor(wanted);
    const result = await git(["clone", "--quiet", "--no-recurse-submodules", "--", wanted.url, tmp], { auth: auth ?? undefined, timeoutMs: CLONE_TIMEOUT_MS });
    if (!result.ok) {
      rmSync(tmp, { recursive: true, force: true });
      const why = whyOf(result.output, auth);
      log(`repo ${name}: clone failed (${why.code})`);
      return set(name, { state: "failed", error: why });
    }
    renameSync(tmp, join(where.root, name));
    log(`repo ${name}: cloned`);
    return set(name, { state: "ready", error: undefined, fetchedAt: now() });
  }

  async function fetchOne(name, wanted, where) {
    const dir = join(where.root, name);
    const auth = await authFor(wanted);
    const fetched = await git(["fetch", "--prune", "--quiet", "--no-recurse-submodules", "origin"], { cwd: dir, auth: auth ?? undefined, timeoutMs: FETCH_TIMEOUT_MS });
    if (!fetched.ok) {
      const why = whyOf(fetched.output, auth);
      log(`repo ${name}: fetch failed (${why.code})`);
      return set(name, { state: "ready", error: why, attemptedAt: now() });
    }
    // The checked-out branch follows its upstream when that is a plain fast-forward; a folder someone changed is left as it is.
    await git(["merge", "--ff-only", "--quiet", "@{upstream}"], { cwd: dir, timeoutMs: FETCH_TIMEOUT_MS });
    return set(name, { state: "ready", error: undefined, fetchedAt: now(), attemptedAt: now() });
  }

  function remove(name, where) {
    const dir = join(where.root, name);
    if (!SAFE_NAME.test(name) || resolve(dirname(dir)) !== resolve(where.root)) return;
    // An assignment still working in a worktree of it: the folder stays until the reaper has cleared that.
    if (readdirSafe(join(where.worktreeRoot, name)).length > 0) {
      return set(name, { state: "removing", error: { code: "busy", message: "an assignment is still working in this repository; it is removed when that ends" } });
    }
    try {
      if (lstatSync(dir).isSymbolicLink()) unlinkSync(dir);
      else rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      if (error?.code !== "ENOENT") return set(name, { state: "removing", error: { code: "failed", message: "the folder could not be removed" } });
    }
    delete record[name];
    save();
    log(`repo ${name}: removed`);
  }

  const retryAfter = (have) => (have.error?.code === "app" ? APP_RETRY_EVERY_MS : RETRY_EVERY_MS);

  async function pass() {
    const where = repos();
    // An installation that never added a repository does nothing at all: not even the folder is made.
    if (where === null || (where.entries.length === 0 && Object.keys(record).length === 0)) return;
    const root = resolve(where.root);
    mkdirSync(root, { recursive: true });
    // A clone that was cut off by a restart leaves its temporary folder behind.
    for (const entry of readdirSafe(root)) if (/^\.[^/]+\.cloning-\d+$/.test(entry)) rmSync(join(root, entry), { recursive: true, force: true });

    const wanted = new Map();
    for (const entry of where.entries) {
      const parsed = parseRepoUrl(entry.url, { host: where.host });
      if (parsed.ok) wanted.set(parsed.name, parsed);
    }
    const context = { ...where, root };
    for (const [name, want] of wanted) {
      const have = record[name];
      const attempted = have?.attemptedAt ?? 0;
      if (!existsSync(join(root, name))) {
        // A repository that failed to clone is tried again every RETRY_EVERY_MS (APP_RETRY_EVERY_MS when the app was what was missing), not on every pass; a changed address is tried at once.
        if (have?.state === "failed" && have.url === want.url && have.error?.code !== "conflict" && now() - attempted < retryAfter(have)) continue;
        await clone(name, want, context);
      } else if (!have || (have.state === "failed" && have.error?.code === "conflict")) {
        record[name] = { url: want.url, state: "failed", error: { code: "conflict", message: "a folder with this name is already in the repository folder and was not made from Settings, so it is left as it is" } };
        save();
      } else if (have.url !== want.url) {
        set(name, { state: "failed", error: { code: "conflict", message: "this folder holds another repository: remove the repository from the list, then add it again" } });
      } else {
        const due = now() - (have.fetchedAt ?? 0) >= FETCH_EVERY_MS && now() - attempted >= (have.error ? retryAfter(have) : 0);
        if (due || have.state === "cloning") await fetchOne(name, want, context);
        else if (have.state !== "ready") set(name, { state: "ready" });
      }
    }
    for (const name of Object.keys(record)) {
      if (wanted.has(name)) continue;
      // A "conflict" record names a folder that is not ours: it never owned anything to remove.
      if (record[name].state === "failed" && record[name].error?.code === "conflict") {
        delete record[name];
        save();
      } else {
        remove(name, context);
      }
    }
  }

  /** One pass; a pass asked for while one runs is done once more right after it, so a change made mid-clone is never missed. */
  function reconcile() {
    if (running) {
      rerun = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          rerun = false;
          try {
            await pass();
          } catch (error) {
            log(`repo sync pass failed: ${String(error?.message ?? error).slice(0, 200)}`);
          }
        } while (rerun);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  function setupOf(name, where) {
    try {
      return setupCommandSource(name, join(resolve(where.root), name), { setupCommands: where.setupCommands ?? {} });
    } catch {
      return null;
    }
  }

  const iso = (at) => (at ? new Date(at).toISOString() : null);

  /** What Settings shows: each repository of the list with where it stands, and the ones on their way out. Never a key or a path. */
  function status() {
    const where = repos();
    if (where === null) return { enabled: false, repos: [] };
    const listed = [];
    const seen = new Set();
    for (const entry of where.entries) {
      const parsed = parseRepoUrl(entry.url, { host: where.host });
      if (!parsed.ok) continue;
      const have = record[parsed.name];
      seen.add(parsed.name);
      const current = have !== undefined && have.url === parsed.url;
      const state = current ? have.state : have?.state === "failed" ? "failed" : "pending";
      listed.push({
        name: parsed.name,
        url: parsed.url,
        state,
        ...(have?.error ? { error: have.error } : {}),
        fetchedAt: iso(have?.fetchedAt),
        // What a run would run to prepare a fresh worktree of it, read from the clone (the same source: `dispatch.setupCommands`, else its lockfile); null until there is a clone.
        setup: current && state === "ready" ? setupOf(parsed.name, where) : null,
      });
    }
    for (const [name, have] of Object.entries(record)) {
      if (!seen.has(name) && have.state === "removing") listed.push({ name, url: have.url, state: "removing", ...(have.error ? { error: have.error } : {}), fetchedAt: iso(have.fetchedAt) });
    }
    return { enabled: true, repos: listed };
  }

  return {
    reconcile,
    status,
    /** Starts the periodic pass (and one now). Returns the stop. */
    start({ everyMs = 15_000 } = {}) {
      reconcile();
      timer = setInterval(reconcile, everyMs);
      timer.unref?.();
      return () => clearInterval(timer);
    },
    stop: () => timer && clearInterval(timer),
  };
}

/** The repository folder and the worktree folder of a tenant's `dispatch` block, as dispatch resolves them. */
export function repoFolders(dispatch, home) {
  return { root: expand((dispatch.repoRoots ?? ["~/projects"])[0], home), worktreeRoot: expand(dispatch.worktreeRoot ?? "~/.local/state/agent-pickup/worktrees", home) };
}
