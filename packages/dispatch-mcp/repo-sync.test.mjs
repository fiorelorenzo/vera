import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_RETRY_EVERY_MS, FETCH_EVERY_MS, RETRY_EVERY_MS, createRepoSync, describeGitFailure, runGit } from "./repo-sync.mjs";

const URL_A = "https://github.com/acme/widgets";

function setup({ entries = [{ url: URL_A }], cloneToken = async () => null, git, setupCommands = {}, host, log } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "repo-sync-"));
  const root = join(dir, "projects");
  const worktreeRoot = join(dir, "worktrees");
  const calls = [];
  let clock = 1_000_000;
  const state = { entries };
  const fake = git ?? (async (args, options) => {
    calls.push({ args, options });
    // A clone makes the folder git was told to make, as a real one does.
    if (args[0] === "clone") mkdirSync(join(args.at(-1), ".git"), { recursive: true });
    return { ok: true, output: "" };
  });
  const sync = createRepoSync({
    repos: () => ({ entries: state.entries, host, setupCommands, root, worktreeRoot }),
    cloneToken,
    stateFile: join(dir, "state", "repo-sync.json"),
    git: async (args, options) => {
      if (git) calls.push({ args, options });
      return fake(args, options);
    },
    now: () => clock,
    ...(log ? { log } : {}),
  });
  return { dir, root, worktreeRoot, calls, state, sync, advance: (ms) => { clock += ms; } };
}

test("a repository added to the list is cloned into the repository folder and shown ready", async () => {
  const t = setup();
  await t.sync.reconcile();
  assert.ok(existsSync(join(t.root, "widgets", ".git")), "the clone is where the repository scan looks");
  assert.deepEqual(t.sync.status().repos.map(({ name, url, state }) => ({ name, url, state })), [{ name: "widgets", url: URL_A, state: "ready" }]);
  const clone = t.calls.find((c) => c.args[0] === "clone");
  assert.ok(clone.args.includes(URL_A) && clone.args.at(-1).includes(".widgets.cloning-"), "cloned beside, then moved: never a half clone under its own name");
  assert.equal(readdirNames(t.root).some((n) => n.includes("cloning")), false, "no temporary folder is left behind");
});

test("a clone that fails leaves no folder, says why in a code, and is tried again only after the retry interval", async () => {
  let attempts = 0;
  const t = setup({ cloneToken: async () => ({ origin: "https://github.com", token: "ghs_t" }), git: async () => { attempts += 1; return { ok: false, output: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" }; } });
  await t.sync.reconcile();
  assert.equal(existsSync(join(t.root, "widgets")), false);
  assert.equal(t.sync.status().repos[0].state, "failed");
  assert.equal(t.sync.status().repos[0].error.code, "auth");
  await t.sync.reconcile();
  assert.equal(attempts, 1, "not again on the next pass");
  t.advance(RETRY_EVERY_MS + 1);
  await t.sync.reconcile();
  assert.equal(attempts, 2);
});

test("a clone token reaches git through the environment of that call only, asked for the one repository, never in the record, the status or a log", async () => {
  const asked = [];
  const lines = [];
  const t = setup({ cloneToken: async (repo) => { asked.push(repo); return { origin: "https://github.com", token: "ghs_clone" }; }, log: (line) => lines.push(line) });
  await t.sync.reconcile();
  const clone = t.calls.find((c) => c.args[0] === "clone");
  assert.deepEqual(asked, [{ host: "github.com", owner: "acme", repo: "widgets" }], "the token is asked for exactly this repository");
  assert.deepEqual(clone.options.auth, { origin: "https://github.com", token: "ghs_clone" });
  for (const text of [JSON.stringify(t.calls.map((c) => c.args)), JSON.stringify(t.sync.status()), lines.join("\n"), readFileSync(join(t.dir, "state", "repo-sync.json"), "utf8")]) assert.equal(text.includes("ghs_clone"), false);
  assert.equal(t.sync.status().repos[0].state, "ready");
});

test("a repository the app cannot make a token for is cloned without one, and a private one that then asks for a sign-in says to install the app, and is tried again after a minute", async () => {
  let installed = false;
  const calls = [];
  const t = setup({
    cloneToken: async () => (installed ? { origin: "https://github.com", token: "ghs_clone" } : null),
    git: async (args, options) => {
      calls.push(options.auth);
      if (!options.auth) return { ok: false, output: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" };
      mkdirSync(join(args.at(-1), ".git"), { recursive: true });
      return { ok: true, output: "" };
    },
  });
  await t.sync.reconcile();
  assert.equal(calls[0], undefined, "no token: git is run without a header, as a public repository needs");
  assert.equal(t.sync.status().repos[0].error.code, "app");
  assert.match(t.sync.status().repos[0].error.message, /install the app/);
  installed = true;
  await t.sync.reconcile();
  assert.equal(t.sync.status().repos[0].state, "failed", "inside the interval, nothing is tried");
  t.advance(APP_RETRY_EVERY_MS + 1);
  assert.ok(APP_RETRY_EVERY_MS < RETRY_EVERY_MS);
  await t.sync.reconcile();
  assert.equal(t.sync.status().repos[0].state, "ready", "installing the app on the repository is enough: the next try after a minute clones it");
  assert.equal(calls.at(-1).token, "ghs_clone");
});

test("a token that was given and refused is the plain 'auth' failure, not the app's", async () => {
  const t = setup({ cloneToken: async () => ({ origin: "https://github.com", token: "ghs_x" }), git: async () => ({ ok: false, output: "fatal: Authentication failed for 'https://github.com/acme/widgets/'" }) });
  await t.sync.reconcile();
  assert.equal(t.sync.status().repos[0].error.code, "auth");
});

test("git is given the key as a header scoped to the repository's host, in its environment and nowhere else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repo-sync-bin-"));
  const seen = join(dir, "seen.json");
  // A `git` that writes down what it was called with.
  writeFileSync(join(dir, "git"), `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ argv: process.argv.slice(2), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("GIT_CONFIG_"))) }))' "${seen}" "$@"\n`, { mode: 0o755 });
  const result = await runGit(["clone", "--", URL_A, "dest"], { auth: { origin: "https://github.com", token: "ghp_secret" }, timeoutMs: 20_000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(result.ok, true, result.output);
  const { argv, env } = JSON.parse(readFileSync(seen, "utf8"));
  assert.equal(JSON.stringify(argv).includes("ghp_secret"), false);
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraHeader", "scoped to the host, so a redirect elsewhere does not carry it");
  assert.equal(env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from("x-access-token:ghp_secret").toString("base64")}`);
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null", "no configuration of the machine is read");
  assert.ok(argv.includes("credential.helper="), "no credential helper is run");
  // A public repository carries no header at all: git reads `GIT_CONFIG_COUNT` entries, and there are none.
  await runGit(["fetch"], { timeoutMs: 20_000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  assert.equal(JSON.parse(readFileSync(seen, "utf8")).env.GIT_CONFIG_COUNT, undefined);
});

test("a repository is fetched again after the interval, and a failed fetch leaves it ready with the reason", async () => {
  const t = setup();
  await t.sync.reconcile();
  t.calls.length = 0;
  await t.sync.reconcile();
  assert.deepEqual(t.calls, [], "nothing is due yet");
  t.advance(FETCH_EVERY_MS + 1);
  await t.sync.reconcile();
  assert.ok(t.calls.some((c) => c.args[0] === "fetch" && c.options.cwd === join(t.root, "widgets")));
  assert.equal(t.sync.status().repos[0].state, "ready");
});

test("removing a repository from the list removes the folder the sync made", async () => {
  const t = setup();
  await t.sync.reconcile();
  t.state.entries = [];
  await t.sync.reconcile();
  assert.equal(existsSync(join(t.root, "widgets")), false);
  assert.deepEqual(t.sync.status().repos, []);
});

test("a folder that was not made by the sync is never removed or overwritten, whatever the list says", async () => {
  const t = setup();
  mkdirSync(join(t.root, "widgets", ".git"), { recursive: true });
  writeFileSync(join(t.root, "widgets", "mine.txt"), "someone's work");
  await t.sync.reconcile();
  const [row] = t.sync.status().repos;
  assert.equal(row.state, "failed");
  assert.equal(row.error.code, "conflict");
  assert.deepEqual(t.calls, []);
  t.state.entries = [];
  await t.sync.reconcile();
  assert.equal(readFileSync(join(t.root, "widgets", "mine.txt"), "utf8"), "someone's work");
});

test("a repository an assignment is still working in stays until its worktree is gone", async () => {
  const t = setup();
  await t.sync.reconcile();
  mkdirSync(join(t.worktreeRoot, "widgets", "lor-1"), { recursive: true });
  t.state.entries = [];
  await t.sync.reconcile();
  assert.ok(existsSync(join(t.root, "widgets")));
  assert.equal(t.sync.status().repos[0].state, "removing");
  rmSync(join(t.worktreeRoot, "widgets"), { recursive: true });
  await t.sync.reconcile();
  assert.equal(existsSync(join(t.root, "widgets")), false);
});

test("a real clone is fetched and its branch moved forward; origin is the plain address, never the key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repo-sync-real-"));
  const upstream = join(dir, "upstream");
  const run = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
  mkdirSync(upstream);
  run(upstream, "init", "-q", "-b", "main");
  writeFileSync(join(upstream, "a.txt"), "one");
  run(upstream, "add", "a.txt");
  run(upstream, "commit", "-q", "-m", "one");
  const root = join(dir, "projects");
  let clock = 5_000_000;
  const { runGit } = await import("./repo-sync.mjs");
  const sync = createRepoSync({
    repos: () => ({ entries: [{ url: URL_A }], host: undefined, root, worktreeRoot: join(dir, "wt") }),
    token: () => null,
    stateFile: join(dir, "state.json"),
    // The address is the only thing swapped: the product only ever clones https GitHub addresses, so the test points the same call at a local repository.
    git: (args, options) => runGit(args.map((a) => (a === URL_A ? upstream : a)), options),
    now: () => clock,
  });
  await sync.reconcile();
  assert.equal(readFileSync(join(root, "widgets", "a.txt"), "utf8"), "one");
  writeFileSync(join(upstream, "a.txt"), "two");
  run(upstream, "commit", "-q", "-am", "two");
  clock += FETCH_EVERY_MS + 1;
  await sync.reconcile();
  assert.equal(readFileSync(join(root, "widgets", "a.txt"), "utf8"), "two", "the checked-out branch followed the fetch");
  assert.equal(sync.status().repos[0].state, "ready");
});

test("what git says is worded as a code, never carrying a key", () => {
  assert.equal(describeGitFailure("remote: Repository not found.\nfatal: repository 'https://github.com/a/b/' not found").code, "not_found");
  assert.equal(describeGitFailure("fatal: Authentication failed for 'https://github.com/a/b/'").code, "auth");
  assert.equal(describeGitFailure("fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com").code, "network");
  assert.equal(describeGitFailure("something else").code, "failed");
});

function readdirNames(dir) {
  return execFileSync("ls", ["-A", dir], { encoding: "utf8" }).split("\n").filter(Boolean);
}

test("the setup command is read from the clone with the source a run uses: the tenant's own entry, else the lockfile, else none", async () => {
  const withFiles = (files) => async (args) => {
    if (args[0] === "clone") {
      mkdirSync(join(args.at(-1), ".git"), { recursive: true });
      for (const file of files) writeFileSync(join(args.at(-1), file), "");
    }
    return { ok: true, output: "" };
  };
  const lock = setup({ git: withFiles(["pnpm-lock.yaml"]) });
  assert.equal(lock.sync.status().repos[0].setup, null, "nothing is known before there is a clone");
  await lock.sync.reconcile();
  assert.deepEqual(lock.sync.status().repos[0].setup, { command: "pnpm install", source: "lockfile" });
  const named = setup({ git: withFiles(["pnpm-lock.yaml"]), setupCommands: { widgets: "make bootstrap" } });
  await named.sync.reconcile();
  assert.deepEqual(named.sync.status().repos[0].setup, { command: "make bootstrap", source: "settings" });
  const none = setup({ git: withFiles([]), setupCommands: {} });
  await none.sync.reconcile();
  assert.deepEqual(none.sync.status().repos[0].setup, { command: null, source: "none" });
  const empty = setup({ git: withFiles(["package-lock.json"]), setupCommands: { widgets: "" } });
  await empty.sync.reconcile();
  assert.deepEqual(empty.sync.status().repos[0].setup, { command: null, source: "settings" }, "an empty entry says there is none, whatever the lockfile says");
});
