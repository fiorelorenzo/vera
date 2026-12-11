// The worker runner (LOR-606..608): reserve a run, create the worktree it branches from, start the worker, remove the worktree when the run is over (the types below): a worker is omp speaking its RPC protocol, started in a container of the worker image by a detached supervisor process
// (`worker-supervisor.mjs`), in a plain `git worktree` this module creates under a root the tenant chooses. Nothing here names Orca, a terminal or a vendor CLI other than `git`
// and the shell that runs a repo's setup command.
//
// `createWorkerRunner(settings)` takes the tenant's `dispatch:` block (`packages/core/tenant.mjs`,
// every field defaulted there; the defaults are repeated in `DEFAULTS` below and a test keeps the
// two equal) and returns the runner of the types below.
//
// Where Orca's behaviour went:
//   worktree create        `git worktree add` under `<worktreeRoot>/<repo>/<name>`, on a new branch
//                          `<branchPrefix>/<name>` cut from the repo's default branch (`origin/HEAD`,
//                          fetched first; the local HEAD when the repo has no remote).
//   `--setup run`          Orca ran the repo's setup script, which lived in Orca's own settings
//                          (nine repos on this box had `pnpm install`, the rest none), not in the repo.
//                          The same command is found here without reading Orca's store:
//                          `dispatch.setupCommands[<repo name>]` if the tenant names one, else detected
//                          from the lockfile (pnpm-lock.yaml -> `pnpm install`, package-lock.json ->
//                          `npm ci`, yarn.lock -> `yarn install`, bun.lock -> `bun install`), else none.
//                          A failing setup is recorded and reported, and does not stop the run:
//                          the agent can still read the code and say what is broken.
//   repo list              a scan of `dispatch.repoRoots` (three levels deep) for directories holding a
//                          `.git` directory, plus `dispatch.extraRepos`.
//   orca linear ...        Linear's API with the owner's key (`linear-api.mjs`).
//   terminal create        `startWorker`: a detached supervisor; its pid is the handle.
//   worktree rm            `git worktree remove --force`, found from the worktree itself, so a worktree
//                          an earlier substrate created is removed the same way.

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "./harnesses.mjs";
import { RESEARCH_APPROVAL, approvalOverlay } from "./approval-overlay.mjs";
import { KEY_ENV_NAMES, ompPoolProvider, relayEnv } from "./pool-env.mjs";
import { OMP_DEFAULT_SETTINGS, installationRulesSection, ompConfigOf } from "./omp-config.mjs";
import { createLinear } from "./linear-api.mjs";
import { mcpFiles } from "./omp-mcp.mjs";
import { prepareWorkerSkills, rulesSection } from "./worker-skills.mjs";
import { remoteUrlsOf, stageOmpContainerDir } from "./agent-stage.mjs";
import { runGithubEnv } from "./github-run-env.mjs";
import { withExtraHeader } from "./safe-git.mjs";
import { pinFile, pinMismatch, readPin, recordPin } from "./worktree-pin.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR = join(HERE, "worker-supervisor.mjs");
const GATE_BROKER = join(HERE, "gate-broker.mjs");
const GATE_EXTENSION = join(HERE, "omp-gate-extension.mjs");

/** Mirrors `DispatchSettingsSchema` in packages/core/tenant.mjs; `worker-runner.test.mjs` asserts they agree. */
export const DEFAULTS = {
  worktreeRoot: "~/.local/state/agent-pickup/worktrees",
  repoRoots: ["~/projects"],
  extraRepos: [],
  repos: [],
  branchPrefix: "dispatch",
  askTimeoutMinutes: 30,
  eventsMaxBytes: 8_388_608,
  maxLiveRuns: 2,
  port: 8319,
  setupCommands: {},
};

const SETUP_TIMEOUT_MS = 900_000;
const SCAN_DEPTH = 3;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", "vendor", ".cache", ".local", ".npm", ".pnpm-store"]);

// Git on the REPOSITORY (its fetch, its worktree add and remove): its configuration, hooks and info are read-only to an agent's container and the
// administrator's own git configuration (credential helper, url rewrites) is what a fetch needs. Git on a WORKTREE, which an agent writes in, is
// `worktreeGitSync` (safe-git.mjs), pinned to the record this module makes.
function git(args, { cwd, timeout = 120_000, tolerate = false, env } = {}) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) }).trim();
  } catch (e) {
    if (tolerate) return null;
    throw new Error(`git ${args.join(" ")} failed: ${String(e.stderr || e.message).trim().slice(0, 300)}`);
  }
}

/**
 * The command that prepares a fresh worktree of this repo and where it comes from: `settings` (the tenant's `dispatch.setupCommands`, an empty string saying
 * none), `lockfile` (what the package manager's lockfile in the checkout says) or `none`. The Settings area shows it (LOR-781), and a run executes the same one.
 * @returns {{ command: string | null, source: "settings" | "lockfile" | "none" }}
 */
export function setupCommandSource(repoName, worktreePath, settings) {
  const named = settings.setupCommands?.[repoName];
  if (typeof named === "string") return { command: named.trim() || null, source: "settings" };
  const has = (f) => existsSync(join(worktreePath, f));
  const detected = has("pnpm-lock.yaml") ? "pnpm install" : has("package-lock.json") ? "npm ci" : has("yarn.lock") ? "yarn install" : has("bun.lock") || has("bun.lockb") ? "bun install" : null;
  return detected === null ? { command: null, source: "none" } : { command: detected, source: "lockfile" };
}

/** The command that prepares a fresh worktree of this repo, or null. */
export function setupCommandFor(repoName, worktreePath, settings) {
  return setupCommandSource(repoName, worktreePath, settings).command;
}

/** Git repositories (a `.git` directory: a linked worktree or a submodule has a `.git` file and is not one) under the roots. */
export function scanRepos(roots, extra = [], { skip = [] } = {}) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some((e) => e.name === ".git" && e.isDirectory())) {
      found.push(dir);
      return;
    }
    if (depth >= SCAN_DEPTH) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      const child = join(dir, e.name);
      if (skip.some((s) => child === s || child.startsWith(`${s}/`))) continue;
      walk(child, depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  for (const p of extra) {
    try { if (statSync(join(p, ".git")).isDirectory()) found.push(p); } catch { /* not a repo */ }
  }
  const byName = new Map();
  for (const p of [...new Set(found)].sort()) if (!byName.has(basename(p))) byName.set(basename(p), p);
  return [...byName].map(([name, path]) => ({ name, path })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The tools that do work with no `tool_call` for the gate to judge, switched off in every run (the guards deny them as well, `run-guards.mjs`, and omp's own approval does, `approval-overlay.mjs`): an eval cell (Python or JavaScript) can start any
 * process, `git push` included, and its prelude helpers (`browser.*`, `BrowserTab`, `computer.*`) are host bridge calls that emit no `tool_call` (omp's docs/hooks.md). With both eval
 * backends off omp does not offer the `eval` tool at all; the browser and computer preludes are eval's, and are off as well.
 */
export const OMP_UNGATED_OFF = "eval:\n  py: false\n  js: false\nbrowser:\n  enabled: false\ncomputer:\n  enabled: false\n";

/** omp's `ask` tool waits for the person for as long as they take (`ask.timeout: 0`: no deadline that submits the form's preselected answers by itself), and does not write a notification to the terminal its host does not have (LOR-1117). */
const OMP_ASK = 'ask:\n  timeout: 0\n  notify: "off"\n';

/**
 * What every run's omp is given beside its skills (LOR-1115, LOR-1120): the permission gate, the settings that go with it, and how the run's person asked omp to ask (`approval-overlay.mjs`). The gate is `omp-gate-extension.mjs`, copied to the stage directory as a
 * file of this run's own (read-only, removed when the run ends), because it is what `--trusted-extension` loads and a sandbox or a container sees only what was staged for it. The settings go
 * into the run's overlay (appended to the skills one, or made as one): the project-level MCP configuration is off (`mcp.enableProjectConfig`: the run's servers are `omp-mcp.mjs`'s and no
 * others), omp waits for them to connect before the first turn (`mcp.startupTimeoutMs: 0`), and a `tool_call` handler may wait as long as the owner has to answer a question
 * (`extensionHandlers.toolCallTimeoutMs`, which omp does not stop for a sub-agent's call), and the tools whose work the gate cannot see are off (`OMP_UNGATED_OFF`).
 */
function withOmpGate(staged, { stageDir, slug, askTimeoutMinutes, approval }) {
  mkdirSync(stageDir, { recursive: true });
  const text = `mcp:\n  enableProjectConfig: false\n  startupTimeoutMs: 0\nextensionHandlers:\n  toolCallTimeoutMs: ${Math.round(askTimeoutMinutes * 60_000) + 120_000}\n${OMP_ASK}${OMP_UNGATED_OFF}${approvalOverlay(approval)}`;
  const gate = join(stageDir, `dispatch-${slug}.omp-gate.mjs`);
  rmSync(gate, { force: true });
  copyFileSync(GATE_EXTENSION, gate);
  chmodSync(gate, 0o444);
  const existing = staged.skills?.ompConfig;
  if (existing) {
    appendFileSync(existing, text);
    return { ...staged, ompGate: gate, staged: [...staged.staged, gate] };
  }
  const file = join(stageDir, `dispatch-${slug}.omp-settings.yml`);
  writeFileSync(file, text);
  return { ...staged, skills: { ...staged.skills, ompConfig: file }, ompGate: gate, staged: [...staged.staged, file, gate] };
}

/**
 * @typedef {Object} ReserveArgs
 * @property {string} objective - one line: what this run is for, kept on the run record.
 *
 * @typedef {Object} ReserveResult
 * @property {string} runId - opaque id assigned to the run; passed to startWorker.
 */

/**
 * @typedef {Object} CreateWorktreeArgs
 * @property {string} repoPath - absolute path to the repo this worker branches from.
 * @property {string} name - the branch/worktree name.
 * @property {string} [linearIssue] - a Linear issue url or identifier this worktree is for, when the run has one.
 *
 * @typedef {Object} CreateWorktreeResult
 * @property {string} path - absolute path to the new worktree.
 * @property {string} branch - the branch name actually created (may differ from the requested name).
 * @property {{ command: string, ok: boolean, exitCode: number|null, tail: string }|null} setup - the repo's setup command and how it went; null when the repo has none.
 */

/**
 * @typedef {Object} RemoveWorktreeArgs
 * @property {string} path - a worktree this runner created.
 * @property {string} [repoPath] - the repo it belongs to, for a worktree whose directory is already gone.
 *
 * @typedef {Object} RemoveWorktreeResult
 * @property {boolean} removed - false when it could not be removed (the caller keeps the record and tries again).
 */

/**
 * @typedef {Object} StartWorkerArgs
 * @property {string} runId - `ReserveResult.runId`.
 * @property {string} identifier - the dispatch run's own identifier (`LOR-12`, `task-4f2a1c`): the key of its record and of its gates.
 * @property {string} worktreePath - `CreateWorktreeResult.path`.
 * @property {string} branch - the branch the run owns: the one a push is allowed to name.
 * @property {string} prompt - the worker's whole brief.
 * @property {Array<{ name: string, url: string, headers?: Record<string,string> }>} [mcpServers] - HTTP MCP servers this one session may use.
 * @property {string} eventsFile - where the typed events (`run-events.mjs`) are appended.
 * @property {string} [controlFile] - where the head leaves what it asks of the worker's supervisor while the run works: a note to the agent, a message to or the stopping of one of its sub-agents (`run-control.mjs`, LOR-1116).
 * @property {boolean} [plan] - the run starts in the agent's plan mode, and its plan is held until the person approves it in the task panel (LOR-1117). Ignored for a research run.
 * @property {{ channel: string, key: string, host: string, token: string }} [github] - the run's way to GitHub when the GitHub App covers its repository (LOR-813): its own channel's address, the key that opens that channel's `github-token` route for this run, the host, and the run's first installation token (given only to a process of the box, for `gh`). Not an app secret, not a user token.
 * @property {{ skills: Array<{ name: string, origin: string, files: Array<{ path: string, content?: string, contentBase64?: string }> }>, rules: { profile?: string, rules?: string, writing?: string } }} [library] - what the run's person's coding agents get of their library (LOR-925), as the skills service answers for that person alone: the skills with every file, and the always-on rules. Staged by `worker-skills.mjs`; a research run is given none.
 * @property {{ command: string, args: string[] }} [finish] - run when the worker has ended, with the exit code appended to `args`.
 * @property {"research"} [mode] - a research run: `worktreePath` is a scratch directory that holds no repository, `branch` is null, no product skills are staged, and the permission policy only allows or denies (it never asks the owner).
 * @property {string} [observer] - absolute path of a module `{ create({ identifier, eventsFile }) -> { onEvent(event), flush() } }` that sees each event as it is written.
 *
 * @typedef {Object} StartWorkerResult
 * @property {string} handle - opaque handle of the process that owns the worker (its pid, as a string); it outlives the caller.
 */

/**
 * @typedef {Object} WorkerRunner
 * @property {(args: ReserveArgs) => Promise<ReserveResult>} reserve
 * @property {(args: CreateWorktreeArgs) => Promise<CreateWorktreeResult>} createWorktree
 * @property {(args: RemoveWorktreeArgs) => Promise<RemoveWorktreeResult>} removeWorktree
 * @property {(args: StartWorkerArgs) => Promise<StartWorkerResult>} startWorker
 * @property {() => Promise<{ repos: Array<{ name: string, path: string }> }>} listRepos - the repos a run can work in, by directory name.
 * @property {(args: { identifier: string, tolerate?: boolean }) => Promise<{ issue: Issue | null }>} fetchIssue - the tracker issue a run is for; `tolerate` answers `{ issue: null }` instead of throwing, for a caller that must read "could not ask" as "keep everything".
 * @property {(args: { identifier: string, status: string }) => Promise<{ ok: boolean }>} setIssueStatus - never throws: a run that cannot move its issue still runs.
 * @property {(args: { identifier: string, body: string }) => Promise<{ ok: boolean }>} addIssueComment - never throws, for the same reason.
 */

/**
 * @typedef {Object} Issue
 * @property {string} identifier
 * @property {string} title
 * @property {string} url
 * @property {string} description
 * @property {string|null} state - the workflow state's name.
 * @property {string[]} labels
 */

/**
 * @param {Partial<typeof DEFAULTS> & { linearTokenFile?: string, linearTeamId?: string }} [given] - the tenant's `dispatch` block.
 * @param {{ linear?: ReturnType<typeof createLinear>, home?: string, tmpDir?: string, supervisorFile?: string, gateBrokerModule?: string, spawnFn?: typeof spawn, workerSkills?: false | { repoRoot?: string }, workerEnv?: () => Record<string, string>, githubClone?: (run: { remoteUrls: string[] }) => Promise<{ origin: string, token: string } | null> }} [deps] - `workerSkills: false` is the tenant's `skillTrees.workers: false`: the run gets no product skills. `workerEnv` is extra environment for the agent's process, evaluated at each start. `githubClone` answers, for a repository (its remotes), the read-only installation token its fetch is made with, or null (LOR-813).
 * @returns {WorkerRunner}
 */
export function createWorkerRunner(given = {}, deps = {}) {
  const settings = { ...DEFAULTS, ...given };
  const home = deps.home ?? homedir();
  const tmpDir = deps.tmpDir ?? process.env.TMPDIR ?? join(home, ".cache/tmp");
  const linear = deps.linear ?? createLinear({ tokenFile: settings.linearTokenFile });
  const spawnFn = deps.spawnFn ?? spawn;
  const worktreeRoot = resolve(expandHome(settings.worktreeRoot, home));

  return {
    async reserve() {
      return { runId: `run_${randomUUID().replaceAll("-", "").slice(0, 12)}` };
    },

    async createWorktree({ repoPath, name }) {
      if (!existsSync(join(repoPath, ".git"))) throw new Error(`${repoPath} is not a git repository`);
      const repoName = basename(repoPath);
      const path = join(worktreeRoot, repoName, name);
      const branch = `${settings.branchPrefix}/${name}`;
      mkdirSync(dirname(path), { recursive: true });

      // A setup command (a package manager's install, a repository's own script) runs code the repository names, and a worktree that was kept has been written in by an agent:
      // it runs only in a worktree this call made, never in a reused one.
      const fresh = !existsSync(path);
      if (!fresh) {
        // A re-dispatch of an issue whose worktree was kept: reuse it when it is this repo's, as the record (or, for one made before records, the pointer checked
        // against this repository, without running git in a directory an agent wrote in) says.
        let pin = readPin(path);
        try {
          pin ??= recordPin(path, repoPath);
        } catch (e) {
          throw new Error(`${path} already exists and is not a worktree of ${repoPath} (${e.message})`);
        }
        const why = pinMismatch(pin);
        if (why || realpathSync(join(repoPath, ".git")) !== pin.commonDir) throw new Error(`${path} already exists and is not a worktree of ${repoPath}${why ? ` (${why})` : ""}`);
      } else {
        // A repository the GitHub App covers is fetched with a read-only installation token of that one repository, as the sync that cloned it does: without it a private repository's
        // fetch is refused (tolerated) and the run would branch from the clone as the last sync left it, up to half an hour old (LOR-781, LOR-813). The header is this one call's, not the service's.
        const clone = await deps.githubClone?.({ remoteUrls: remoteUrlsOf(join(repoPath, ".git")) });
        const env = clone ? withExtraHeader(process.env, clone) : undefined;
        git(["fetch", "origin", "--quiet", "--no-recurse-submodules"], { cwd: repoPath, tolerate: true, timeout: 120_000, ...(env ? { env } : {}) });
        const originHead = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: repoPath, tolerate: true });
        const base = originHead && git(["rev-parse", "--verify", "--quiet", originHead], { cwd: repoPath, tolerate: true }) ? originHead : "HEAD";
        const branchExists = git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repoPath, tolerate: true }) !== null;
        if (branchExists) git(["worktree", "add", path, branch], { cwd: repoPath });
        else git(["worktree", "add", "--no-track", "-b", branch, path, base], { cwd: repoPath });
        // Before any agent has been given it: where this worktree's git directory is, as the trusted side knows it.
        recordPin(path, repoPath);
      }

      const command = fresh ? setupCommandFor(repoName, path, settings) : null;
      let setup = null;
      if (command) {
        try {
          const out = execFileSync("bash", ["-lc", command], {
            cwd: path,
            encoding: "utf8",
            timeout: SETUP_TIMEOUT_MS,
            stdio: ["ignore", "pipe", "pipe"],
            env: process.env,
            maxBuffer: 64 * 1024 * 1024,
          });
          setup = { command, ok: true, exitCode: 0, tail: out.slice(-400) };
        } catch (e) {
          setup = { command, ok: false, exitCode: typeof e.status === "number" ? e.status : null, tail: String(e.stderr || e.stdout || e.message).slice(-400) };
        }
      }
      return { path, branch, setup };
    },

    async removeWorktree({ path, repoPath }) {
      let main = repoPath ?? null;
      if (existsSync(path)) {
        // The repository from the record, not from the `.git` file an agent could have rewritten.
        const pin = (() => { try { return readPin(path); } catch { return null; } })();
        if (pin) main = dirname(pin.commonDir);
        else {
          const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: path, tolerate: true });
          if (common) main = dirname(common);
        }
      }
      if (!main) return { removed: !existsSync(path) };
      if (existsSync(path)) git(["worktree", "remove", "--force", path], { cwd: main, tolerate: true, timeout: 300_000 });
      git(["worktree", "prune"], { cwd: main, tolerate: true });
      if (!existsSync(path)) rmSync(pinFile(path), { force: true });
      return { removed: !existsSync(path) };
    },

    async startWorker({ identifier, worktreePath, branch, prompt, mcpServers = [], eventsFile, controlFile, plan, finish, observer, gateLabels, locale, userId, mode, approval = null, memory = null, relay = null, github = null, library = null, agent = OMP_DEFAULT_SETTINGS }) {
      // Every assignment runs in its own container of the worker image (`agent-container.mjs`); an installation that has none (`ASSISTANT_AGENT_IMAGE`, `ASSISTANT_AGENT_NETWORK`) starts nothing,
      // before anything is staged. The run is given a directory that holds only its gate address and its token, mounted read-only into that run's container alone (LOR-795).
      if (!deps.agentContainer) throw new Error("the agent was not started: every assignment runs in a container of the worker image, and this installation has none (ASSISTANT_AGENT_IMAGE and ASSISTANT_AGENT_NETWORK are not set for the dispatch service)");
      mkdirSync(tmpDir, { recursive: true });
      const slug = identifier.toLowerCase();
      // LOR-630: the product's shared and worker skills, as omp reads them natively.
      // LOR-925: and, for a run that is not a research run, what the run's person's coding agents get of their library, with their always-on rules (`library`, from the skills service).
      // A research run is given none: they are about repositories, pull requests and commits, and it has none of them. Every run is given the settings overlay of the gate (`withOmpGate`).
      const prepared = mode === "research"
        ? { skills: {}, staged: [] }
        : prepareWorkerSkills({ stageDir: tmpDir, slug, library, product: deps.workerSkills !== false, ...(deps.workerSkills || {}) });
      // How the run's person asked omp to ask (`packages/core/approval.mjs`, from the Settings service as the person: `dispatch.mjs`). A research run has nobody to ask and is given none; a repository's run that
      // was handed none starts in `always-ask`, the strictest mode that lets it work, rather than on a default nobody chose.
      const asking = mode === "research" ? RESEARCH_APPROVAL : approval ?? { mode: "always-ask", ask: [], allow: [], restrictedFolders: [] };
      const staged = withOmpGate(prepared, { stageDir: tmpDir, slug, askTimeoutMinutes: settings.askTimeoutMinutes, approval: asking });
      // The person's always-on text, in the brief: the agent's container has no agent directory of the person's own to put an AGENTS.md in. The installation's own comes first (`agent.rules`, Settings).
      const rules = staged.rules ?? "";
      // omp on the ChatGPT plan of the pool: a provider of its own at the relay (a `models.yml`).
      const ompModels = relay?.services?.includes("codex") && relay.chatgptModels?.length ? ompPoolProvider(relay) : null;
      const mcp = mcpFiles(mcpServers);
      // What omp is configured with is the installation's settings (`agent`, read from the tenant file as the run starts: Settings changes apply to the next run) and what only this run knows (`ompConfigOf`).
      const ompContainer = (deps.stageOmpContainerDir ?? stageOmpContainerDir)({ stageDir: tmpDir, identifier, config: ompConfigOf(agent, { memory, relay }), models: ompModels, mcp: mcp.json });
      const rulesInPrompt = `${installationRulesSection(agent.rules)}${rulesSection(rules)}`;
      const configFile = join(tmpDir, `dispatch-${slug}.supervisor.json`);
      const pin = mode === "research" ? null : (() => { try { return readPin(worktreePath); } catch { return null; } })();
      const remoteUrls = pin ? remoteUrlsOf(pin.commonDir) : [];
      // LOR-813: the run's way to GitHub, given to THIS run alone and only when dispatch found its repository covered by the GitHub App (`github`, from the run's own record): its channel, its key
      // and its host, from which git and gh (the worker image's credential helper and wrapper) ask for a fresh token each time (`github-run-env.mjs`). A research run, and a run anywhere else, is given nothing.
      const push = mode === "research" || !github ? null : { env: runGithubEnv(github), names: Object.keys(runGithubEnv(github)) };
      // Where omp keeps this run's conversation (`open_session`, `worker-supervisor.mjs`): in the container's own omp agent directory, which goes when the container does (a run whose container ended cannot be resumed, and says so).
      const sessionDir = "/tmp/.omp/agent/run-session";
      // LOR-811: omp spends the person's accounts of the subscription pool through the agents' relay (`relay`: its origin, the run's own token and the plans the person
      // holds, decided by dispatch as the run starts). Never the proxy's key and no prefix: the token alone, by name, in the supervisor's environment. A run given it is
      // not also given the installation's key variables: what somebody gave on purpose is what the run spends.
      const pooled = relay ? relayEnv(relay) : null;
      const config = {
        identifier,
        cwd: worktreePath,
        branch,
        prompt: `${prompt}${rulesInPrompt}`,
        mcpServers,
        eventsFile,
        // What the head asks of the supervisor while the run works (a note to the agent, stopping a sub-agent) and whether the run starts in plan mode (LOR-1116, LOR-1117).
        ...(controlFile ? { controlFile } : {}),
        ...(plan === true && mode !== "research" ? { plan: true } : {}),
        cleanup: [...staged.staged, ompContainer.dir],
        approval: asking,
        finish,
        observer,
        gateLabels,
        ...(locale ? { locale } : {}),
        // The run's stamp (LOR-637), so the permission question it raises is the same person's: written only when there is one.
        ...(userId ? { userId } : {}),
        ...(mode === "research" ? { mode } : {}),
        gateBrokerModule: deps.gateBrokerModule ?? GATE_BROKER,
        container: {
          ...deps.agentContainer,
          // By name only: the token is in the supervisor's environment (below), never in this file.
          passEnv: [...(pooled ? (deps.agentContainer.passEnv ?? []).filter((name) => !KEY_ENV_NAMES.includes(name)) : deps.agentContainer.passEnv ?? []), ...Object.keys(pooled ?? {}), ...(push?.names ?? [])],
        },
        settings: {
          approval: asking,
          askTimeoutMinutes: settings.askTimeoutMinutes,
          eventsMaxBytes: settings.eventsMaxBytes,
          skills: staged.skills,
          ompGate: staged.ompGate,
          sessionDir,
          ompContainerDir: ompContainer.dir,
          ...(ompContainer.config ? { ompAgentConfig: ompContainer.config } : {}),
          ...(ompContainer.models ? { ompModelsFile: ompContainer.models } : {}),
          ...(ompContainer.mcp ? { ompMcpFile: ompContainer.mcp } : {}),
        },
      };
      // 0600: it carries the worker's bearer token, and the supervisor deletes it as it starts.
      writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
      const logFd = openSync(join(tmpDir, `dispatch-supervisor-${slug}.log`), "a");
      const child = spawnFn(process.execPath, [deps.supervisorFile ?? SUPERVISOR, configFile], {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        // Not the worktree: a supervisor parked there would read as "a process is still working
        // here" to the reaper for as long as it lives. The agent gets the worktree as its own cwd.
        cwd: home,
        // `deps.workerEnv` (the container harness's credentials for the agents, read from their files at each
        // start, never copied anywhere) is passed to the container by name. A run on the pool carries none of the agent's key variables.
        env: (() => {
          // The run's egress key (LOR-1170) is the supervisor's and its sidecar's alone: it is not one of `push.names`, so the agent's container is never given it.
          const env = { ...process.env, ...(deps.workerEnv?.() ?? {}), ...(push?.env ?? {}), ...(github?.egressKey ? { ASSISTANT_EGRESS_KEY: github.egressKey } : {}) };
          // The service's own PATH is the supervisor's (it finds `docker`): no credential file moves it.
          if (process.env.PATH === undefined) delete env.PATH;
          else env.PATH = process.env.PATH;
          // omp's telemetry is off: nothing of the service's own OTEL_* settings reaches a worker (LOR-1113).
          for (const name of Object.keys(env)) if (name.startsWith("OTEL_")) delete env[name];
          for (const name of pooled ? KEY_ENV_NAMES : []) delete env[name];
          return { ...env, ...(pooled ?? {}) };
        })(),
      });
      child.unref();
      closeSync(logFd);
      return { handle: String(child.pid) };
    },

    async listRepos() {
      const skip = [worktreeRoot];
      const roots = settings.repoRoots.map((r) => resolve(expandHome(r, home)));
      return { repos: scanRepos(roots, settings.extraRepos.map((r) => resolve(expandHome(r, home))), { skip }) };
    },

    async fetchIssue({ identifier, tolerate }) {
      return { issue: await linear.fetchIssue({ identifier, tolerate }) };
    },
    setIssueStatus: ({ identifier, status }) => linear.setIssueStatus({ identifier, status }),
    addIssueComment: ({ identifier, body }) => linear.addIssueComment({ identifier, body }),
  };
}

/** The runner with every default, for a caller with no tenant at hand (a test, a one-off script). */
export const workerRunner = createWorkerRunner();

export { createLinear };
