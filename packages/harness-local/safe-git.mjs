// LOR-641: git run by a TRUSTED process (dispatch's reaper and worker runner) in a repository a coding agent may have written to. Git runs programs the
// repository's configuration names: `core.fsmonitor` on every `status`, hooks on a checkout, `core.sshCommand` on a fetch, a pager, an external diff, a
// credential helper. On the compose install the agent has the repository's git directory read-write (it commits there), so a prompt-injected agent
// that writes `[core] fsmonitor = <command>` into `.git/config` would have the next trusted `git status` run that command with the trusted side's
// environment. Two things close it: the agent's container sees `config`, `hooks` and `info` of the git directory read-only (`agent-container.mjs`), and every
// trusted-side git call goes through here, which overrides each setting that names a program on the command line (a `-c` outranks the repository's own
// file), reads no global or system configuration, and refuses prompts.
import { execFileSync } from "node:child_process";
import { pinMismatch, readPin } from "./worktree-pin.mjs";

/** git's own empty tree: attributes read "from" it are none. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** `-c` overrides for every setting a repository could use to make git run a program,. */
export const NEUTRAL_CONFIG = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "core.sshCommand=",
  "core.gitProxy=",
  "core.pager=cat",
  "core.attributesFile=/dev/null",
  "core.untrackedCache=false",
  "core.editor=true",
  "core.askPass=",
  "credential.helper=",
  "diff.external=",
  "protocol.ext.allow=never",
  "gc.auto=0",
  "maintenance.auto=false",
];

/** @param {string[]} args @returns {string[]} the argument list with the overrides first. */
export function safeGitArgs(args) {
  return [...NEUTRAL_CONFIG.flatMap((setting) => ["-c", setting]), ...args];
}

/** @param {NodeJS.ProcessEnv} [env] @returns {NodeJS.ProcessEnv} */
export function safeGitEnv(env = process.env) {
  const out = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" };
  for (const name of ["GIT_EXTERNAL_DIFF", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_PAGER", "GIT_EDITOR", "GIT_PROXY_COMMAND", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]) delete out[name];
  return out;
}

/**
 * LOR-813: `env` with git's environment configuration made to send `Authorization` for one host: a read-only installation token of the GitHub App, as the `http.<origin>/.extraHeader` of
 * that call alone. Scoped to the repository's own origin (a redirect to another host does not carry it); never in an address, on a command line or in a repository's `.git/config`.
 * Appended after any configuration `env` already carries (`GIT_CONFIG_COUNT`), so a box that sets its own keeps them.
 * @param {NodeJS.ProcessEnv} env @param {{ origin: string, token: string }} auth `origin` is `https://<host>`
 */
export function withExtraHeader(env, { origin, token }) {
  const at = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  return {
    ...env,
    GIT_CONFIG_COUNT: String(at + 1),
    [`GIT_CONFIG_KEY_${at}`]: `http.${origin}/.extraHeader`,
    [`GIT_CONFIG_VALUE_${at}`]: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

/** `execFileSync("git", ...)` with the overrides and the environment above. `options` are execFileSync's. */
export function safeGitSync(args, options = {}) {
  return execFileSync("git", safeGitArgs(args), { ...options, env: safeGitEnv(options.env ?? process.env) });
}

/** The oldest git whose `GIT_ATTR_SOURCE` the product relies on (attributes from a tree, so none from the worktree an agent writes). */
export const MIN_GIT = [2, 40];

/** @returns {{ version: string, ok: boolean }} */
export function gitVersion(run = execFileSync) {
  const out = String(run("git", ["--version"], { encoding: "utf8", env: safeGitEnv(process.env) })).trim();
  const m = out.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return { version: out, ok: false };
  const [maj, min] = [Number(m[1]), Number(m[2])];
  return { version: m.slice(1, 4).filter(Boolean).join("."), ok: maj > MIN_GIT[0] || (maj === MIN_GIT[0] && min >= MIN_GIT[1]) };
}

/** Fails closed: a container harness does not start on a git that cannot be told to ignore the worktree's attributes. */
export function assertGitVersion(run = execFileSync) {
  let got;
  try {
    got = gitVersion(run);
  } catch (e) {
    throw new Error(`dispatch: git cannot be run (${e.message}); the container harness needs git ${MIN_GIT.join(".")} or newer`);
  }
  if (!got.ok) throw new Error(`dispatch: git ${got.version} is older than ${MIN_GIT.join(".")}: the container harness reads attributes for its own git calls from an empty tree (GIT_ATTR_SOURCE) and will not start without it. Use the product's services image (Debian trixie, git 2.47) or install git ${MIN_GIT.join(".")} or newer`);
  return got;
}

/** The subcommands that look at the working tree or at differences, which descend into submodules (and open each one's own git directory) unless told not to. */
const SUBMODULE_AWARE = new Set(["status", "diff", "diff-index", "diff-files", "log", "show"]);

/**
 * Git on a worktree an agent has been writing in: with the directory, the common directory and the work tree taken from the trusted record (worktree-pin.mjs), so
 * the `.git` file and `commondir` the agent can edit are not read, with the worktree's own `.gitattributes` ignored (attributes come from the empty tree, so no
 * `filter`, `diff` or `merge` driver is ever selected), never descending into a submodule (whose git directory, under `<common>/modules`, the agent can write), and
 * refusing when what the agent can write no longer says what was recorded, including the per-worktree configuration file when the repository enables it.
 * A worktree with no record (one made before records existed, or a plain repository) is run as before, with the neutral configuration alone.
 *
 * None of the protections rests on `GIT_ATTR_SOURCE` alone: with it absent (git older than 2.40, which the container harness refuses at start) the definitions
 * a filter needs are still only where the agent cannot write them.
 *
 * @param {string[]} args git's arguments, without `-C`: it runs in the worktree.
 * @param {import("node:child_process").ExecFileSyncOptions & { attrSource?: boolean }} [options] `attrSource: false` leaves `GIT_ATTR_SOURCE` out (tests).
 */
export function worktreeGitSync(worktree, args, { attrSource = true, ...options } = {}) {
  const pin = readPin(worktree);
  const env = safeGitEnv(options.env ?? process.env);
  if (attrSource) env.GIT_ATTR_SOURCE = EMPTY_TREE;
  else delete env.GIT_ATTR_SOURCE;
  if (pin) {
    const why = pinMismatch(pin);
    if (why) throw Object.assign(new Error(`worktree ${worktree}: ${why}: the agent changed where its git directory is, so no git is run there`), { code: "EPINMISMATCH" });
    Object.assign(env, { GIT_DIR: pin.gitDir, GIT_COMMON_DIR: pin.commonDir, GIT_WORK_TREE: pin.worktree });
  }
  const verb = args[0];
  const withFlags = SUBMODULE_AWARE.has(verb) ? [verb, "--ignore-submodules=all", ...args.slice(1)] : args;
  const extra = ["-c", "diff.ignoreSubmodules=all", "-c", "status.submoduleSummary=false", "-c", "submodule.recurse=false", "-c", "fetch.recurseSubmodules=false", "-c", "core.fsmonitor=false"];
  return execFileSync("git", [...extra, ...safeGitArgs(withFlags)], { ...options, cwd: worktree, env });
}
