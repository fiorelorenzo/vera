#!/usr/bin/env node
// Single dispatch module (LOR-167; moved out of the agents corpus into this product by
// LOR-393, "the prompts were the same case, LOR-367"). Exports two entrances against Linear
// issues:
//
//   dispatchIssue({ identifier, reason, max?, workspace? })
//     -> { identifier, branch, worktree, runId }, throws on cap or duplicate.
//   listRuns()
//     -> [{ identifier, worktree, branch, state, startedAt }], read-only.
//
// Callers: the dispatch MCP server (dispatch-mcp/server.mjs, this same package) and the shell
// modes at the bottom of this file, and neither may be allowed to produce two
// worktrees for one issue, or more worktrees than the cap. That is why the lock and the cap
// live HERE, inside dispatchIssue, rather than in either caller: a caller-side check only
// protects that caller against itself.
//
// The mechanism: a fast, `flock`-protected RESERVATION (check the cap, check for a
// duplicate, decide the branch and predicted worktree path, write a state file) runs
// synchronously and returns in well under a second. The slow part (creating the real
// worktree and the worker, which can take up to fifteen minutes when a repo's setup command
// runs) happens in a DETACHED child process that dispatchIssue starts and never waits for.
// This is what lets the MCP tool answer inside a second while the actual dispatch keeps going
// after the HTTP response is sent, and it is also why dispatchIssue's return value carries no
// worker handle: it is not known yet when it returns. `listRuns()` reports it once
// materialization updates the state file.
//
// The worker is an agent speaking omp's RPC protocol to a supervisor process the
// worker runner starts detached (`packages/harness-local/worker-supervisor.mjs`, LOR-606/607), so
// restarting this service never kills a run. What the worker did is the typed event log
// `runs/<slug>.events.jsonl` (`@assistant/harness/run-events.mjs`); `runOutput`, the report
// and the head's live log all read it, and nothing parses text any more.
//
// State lives under ~/.local/state/agent-pickup/ (never /tmp: cron and systemd units do
// not share this box's TMPDIR convention, and this state has to survive both):
//   dispatch.lock       the flock file guarding the reservation critical section
//   runs/<slug>.json    one record per run, `<slug>` = identifier.toLowerCase()
//   runs/<slug>.events.jsonl  the typed events the run's supervisor appends
//
// DISPATCH_DRY_RUN=1 skips every Linear and git call during reservation and simulates an
// instant materialization, so the cap and the duplicate guard can be proven against a
// fake identifier without touching real infrastructure.
//
// Every worktree/worker/repo/issue call goes through `runner()` (`workerRunnerFor`, `packages/harness-local/tenant-runner.mjs`); a tenant with `features.dispatch` off is
// refused before `internalReserve` touches anything (see its own guard below), naming this
// tenant rather than reaching a raw CLI error. The tenant's `dispatch:` block
// (`packages/core/tenant.mjs`) carries every setting this file reads.

import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, readdirSync, statSync, renameSync, rmSync, openSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { AGENT_SOCKETS_ENV, agentChannelOrigin } from "@assistant/core/agent-sockets.mjs";
import { modelGatewayFor } from "@assistant/core/provider-gateway.mjs";
import { chatStrings, clipReadable } from "@assistant/core/chat-strings.mjs";
import { formatElapsed } from "@assistant/core/duration.mjs";
import { foldRunEvents, liteRows, readRunEvents, readRunEventsPage, renderRunText } from "@assistant/harness/run-events.mjs";
import { DEFAULTS as RUNNER_DEFAULTS, createLinear } from "@assistant/harness-local/worker-runner.mjs";
import { gateBroker } from "@assistant/harness-local/gate-broker.mjs";
import { containerKeyEnv, workerRunnerFor } from "@assistant/harness-local/tenant-runner.mjs";
import { gitRemoteNote, openPullRequestStep } from "./git-note.mjs";
import { finishNotice } from "./finish-notice.mjs";
import { ownsRecord, stampOf } from "@assistant/core/scope.mjs";
import { canUseRepo } from "@assistant/core/capabilities.mjs";
import { ompState } from "@assistant/harness-local/agent-state.mjs";
import { agentContainerFromEnv } from "@assistant/harness-local/agent-container.mjs";
import { awaitControlResult, controlPathOf, isSubagentId, sendControl } from "@assistant/harness-local/run-control.mjs";
import { KEY_ENV_NAMES } from "@assistant/harness-local/pool-env.mjs";
import { ompSettingsOf } from "@assistant/harness-local/omp-config.mjs";
import { safeGitSync, worktreeGitSync } from "@assistant/harness-local/safe-git.mjs";
import { supervisorAlive } from "./supervisor-alive.mjs";
import { tenantDir } from "./tenant-dir.mjs";
import { dispatchPort, dispatchTokenFile } from "./channel.mjs";
import { startAfterCreate } from "./start-now.mjs";
import { repoCatalog } from "./repo-catalog.mjs";
import { leavingRepos, repoSyncStateFile } from "./repo-sync.mjs";
import { GATE_LINK } from "./gate-kind.mjs";
import { renderMemorySection } from "./memory-section.mjs";
import { issueRunMemory, memoryStage, revokeRunMemory, runsHaveMemory } from "./run-memory.mjs";
import { chatgptModelsOf, personOfRecord, plansHeld, plansHeldSync, poolServed, issueRunRelay, revokeRunRelay, tenantPoolRoute, unavailableSentenceSync } from "./run-relay.mjs";
import { tenantApprovalRoute } from "./approval-route.mjs";
import { APPROVAL_MODES, effectiveApproval } from "@assistant/core/approval.mjs";
import { createRunIndex } from "./run-index.mjs";
import { createGithubSettings } from "@assistant/core/github-settings.mjs";
import { createRunGithub } from "./run-github.mjs";
import { createBrokerClient } from "@assistant/core/broker-client.mjs";
import { createRunLeases } from "./run-lease.mjs";
import { createRunLibrary, offersLibrary } from "./run-library.mjs";
import { readServiceIdentityKey } from "@assistant/core/identity-service.mjs";
import { serverTokenFile, tenantId } from "@assistant/core/tenant-dir.mjs";

const HOME = homedir();
// Overridable (`DISPATCH_STATE_DIR`, `DISPATCH_LOG_FILE`) so a second instance (a test, a rehearsal on a
// scratch repo) never shares records, the lock or the log with the live one.
const STATE_DIR = process.env.DISPATCH_STATE_DIR ?? join(HOME, ".local/state/agent-pickup");
const RUNS_DIR = join(STATE_DIR, "runs");
// conversation id -> runs (LOR-711), over the run files, which stay the truth (run-index.mjs).
const runIndex = createRunIndex({ dir: RUNS_DIR });
const LOCK = join(STATE_DIR, "dispatch.lock");
const LOG = process.env.DISPATCH_LOG_FILE ?? join(HOME, ".local/state/dispatch-reap.log");
// Beside this file, like `dispatch-task-prompt.md`: the worker
// contract for an issue run is product code, not corpus content.
const ISSUE_PROMPT_FILE = join(dirname(fileURLToPath(import.meta.url)), "dispatch-issue-prompt.md");
const TASK_PROMPT_FILE = join(dirname(fileURLToPath(import.meta.url)), "dispatch-task-prompt.md");
const RESEARCH_PROMPT_FILE = join(dirname(fileURLToPath(import.meta.url)), "dispatch-research-prompt.md");
// A research run has no repository: its agent works in a scratch directory of its own under the state directory, removed
// by the reaper once the run has ended and its report is in the event log (`reapResearch`, reap.mjs).
const RESEARCH_DIR = join(STATE_DIR, "research");
const DEFAULT_MAX = RUNNER_DEFAULTS.maxLiveRuns;
const LIVE_STATES = new Set(["starting", "running"]);
// Never /tmp: it is a tmpfs here, so a spec file or a materializer log there is RAM.
const TMP = process.env.TMPDIR || join(HOME, ".cache/tmp");
const THIS_FILE = fileURLToPath(import.meta.url);
// Beside this file: the observer the supervisor loads to post a run's milestones into the chat
// from the events as they are written (what `dispatch-render.mjs` did from omp's JSON stream).
const OBSERVER_FILE = join(dirname(THIS_FILE), "dispatch-observer.mjs");
// The periodic reap is the `reap` compose service (`reap.sh`); this is the on-demand entry the finish handler
// below spawns the instant a run's own shell exits.
const REAP_FILE = join(dirname(THIS_FILE), "reap.mjs");
// LOR-405: beside this file now, same reason as RENDER_FILE above (it speaks this route's
// own protocol, not a corpus-shared concern) rather than the corpus's shared chat helper it
// used to be (`packages/escalation/handoff.mjs` still imports the corpus copy independently).
const LIBRECHAT_SAY = join(dirname(THIS_FILE), "librechat-say.mjs");
// Where the chat lives is the tenant's own domain (`tenant.yaml`'s `domain`). Used to store which
// conversation an issue was discussed in ON the issue, so a later run still knows.

// The tenant this dispatch module runs for, resolved the same way `sync-agents.mjs` and every
// CLI command already do (`ASSISTANT_TENANT_DIR`, `ASSISTANT_TENANT` names one under `tenants/`; neither set is an error, see tenant-dir.mjs):
// this file has no per-request notion of tenant, since it is a single systemd unit and a
// single cron loop, both serving the one deployment.
//
// Lazy, not module-scope: `listRuns`/`runOutput`/the message and question channels, and a
// dry-run reservation, never touch the tenant at all, and this file is imported (directly or
// through `--internal-reserve`'s subprocess) in places with no `tenants/` submodule checked
// out at all, this repo's own CI gate among them (`submodules: false`, deliberately, since it
// never needed tenant content before). Loading eagerly at import time turned every one of
// those into `tenant.yaml: ... ENOENT`, measured on this issue's own PR run. The runner is
// resolved once per process on first real use.
let cachedTenant = null;
function tenant() {
  return (cachedTenant ??= loadTenant(tenantDir()));
}
let cachedRunner = null;
/** The worker runner of this tenant, also for the reaper, which cleans up after the runs this module starts. */
export const workerRunner = () => (cachedRunner ??= workerRunnerFor(tenant()));
const runner = workerRunner;

// The tenant's `dispatch:` block, or the defaults when no tenant can be loaded (a dry run, this
// repo's CI, which checks out no `tenants/`): the reads that must work without one.
let cachedSettings = null;
function settings() {
  if (cachedSettings) return cachedSettings;
  try {
    cachedSettings = tenant().dispatch ?? RUNNER_DEFAULTS;
  } catch {
    return RUNNER_DEFAULTS;
  }
  return cachedSettings;
}
const expandHome = (p) => (p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p);

let cachedLinear = null;
const linear = () => (cachedLinear ??= createLinear({ tokenFile: settings().linearTokenFile }));
const chatBase = () => `https://${tenant().domain}`;

mkdirSync(RUNS_DIR, { recursive: true });
mkdirSync(TMP, { recursive: true });

function log(m) {
  appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`);
}

// The repos a run can work in, by directory name: what the runner finds under the tenant's
// `dispatch.repoRoots` and `extraRepos`.
/** The tenant file as it is now (who is offered what, which repositories are listed, change from Settings without a restart), or the tenant this process started with when it cannot be read right now. */
function freshTenant() {
  try {
    return loadTenant(tenantDir());
  } catch {
    return tenant();
  }
}

async function repoMap(identifier = "a repo", caller) {
  const listed = (await runner().listRepos());
  // LOR-781: a repository added from Settings may be offered to chosen roles only. LOR-940: a personal one to its owners only, and a folder the clone sync is removing to nobody (read per call).
  const current = freshTenant();
  const leaving = leavingRepos(repoSyncStateFile(HOME));
  return new Map(listed.repos.filter((r) => canUseRepo(current, whoOf(caller), r.name, { leaving })).map((r) => [r.name, { path: r.path }]));
}

// The repo resolution `dispatch_repo_task` (kind: "task", below) and `dispatch_create_issue`
// (`createIssue`, near `dispatchIssue`/`dispatchTask`) both need: a name or absolute path of a
// repo this tenant offers, not free text a worktree could never be created from. One
// implementation, so the "have:" list in the error and the name-or-path acceptance never drift
// between the two callers.
async function resolveRepo(repo, caller) {
  const repos = await repoMap("a repo", caller);
  const entry = repos.get(repo) ?? [...repos.values()].find((r) => r.path === repo);
  if (!entry) throw new Error(`repo ${repo} is not one this tenant offers (have: ${[...repos.keys()].join(", ")})`);
  return entry;
}

// --- GitHub (LOR-813) ----------------------------------------------------------------------------------------------------------
// One GitHub App per installation, each person's own GitHub connected to it from Settings. Everything dispatch does with it is `run-github.mjs`; this file wires it to the
// run records and the bearer. The Settings service says who may use which repository and holds every secret: nothing here ever holds an app secret or a person's own token.
let cachedRunGithub = null;
/** The GitHub side of runs (`run-github.mjs`), made on first use: the reservation check, a run's tokens, its pull request tool, `list_repos`'s per-person marks. */
export function githubRun() {
  return (cachedRunGithub ??= createRunGithub({
    settings: createGithubSettings({ tenant }),
    tenant,
    bearer: () => readFileSync(dispatchTokenFile(tenant()), "utf8").trim(),
    readRun: (identifier) => readRun(identifier),
    noteRun: (identifier, patch) => {
      const record = readRun(identifier);
      if (record) writeRunAtomic(identifier, { ...record, ...patch, updatedAt: new Date().toISOString() });
    },
  }));
}

// --- Leases on keys (LOR-1149) -----------------------------------------------------------------------------------------------
let cachedRunLeases = null;
/** A run's leases on the keys it holds a grant on (`run-lease.mjs`), through the secrets broker, which is the only holder of a value. Made on first use. */
export function runLeases() {
  return (cachedRunLeases ??= createRunLeases({
    broker: createBrokerClient(),
    tenant,
    bearer: () => readFileSync(dispatchTokenFile(tenant()), "utf8").trim(),
    readRun: (identifier) => readRun(identifier),
    gates: runLeaseGates(),
  }));
}

/**
 * The gate store as a run's lease asks use it (LOR-1151): a question opens on the run, in the person's task panel, with the options to tap; it is read until it is answered and closed when it
 * is. The same store `worker-ask.mjs --gate` uses.
 */
function runLeaseGates() {
  return {
    async open({ runId, question, options, userId, form }) {
      const { gateId } = await gateBroker.create({ runId, kind: "gate", question, options, form, ...(userId ? { userId } : {}) });
      // The run keeps the gate's id so the head shows what it waits on; a failure to record it costs that view and not the question.
      try {
        attachGate(runId, { id: gateId, kind: "gate", question, options });
      } catch {
        /* the gate is open either way */
      }
      return gateId;
    },
    async read(gateId) {
      return (await gateBroker.list({ gateId })).gates[0] ?? null;
    },
    async close(identifier, gateId, resolution, by) {
      try {
        await gateBroker.resolve({ gateId, resolution });
      } catch (error) {
        if (error?.code !== "ALREADY_RESOLVED") throw error;
      }
      settleGate(identifier, gateId, { by });
    },
  };
}

// --- The person's library (LOR-925) ---------------------------------------------------------------------------------------------
let cachedRunLibrary = null;
/**
 * The skills service as a run reaches it (`run-library.mjs`); null when the tenant has no skills service. The tenant is read as it is at each call, so a service moved to another port in
 * the tenant file is followed without a restart of this process.
 */
export function runLibrary() {
  const current = freshTenant();
  if (!current.features?.skills || !current.skills) return null;
  return (cachedRunLibrary ??= createRunLibrary({
    baseUrl: () => `http://127.0.0.1:${freshTenant().skills?.port ?? current.skills.port}`,
    token: () => readFileSync(serverTokenFile("SKILLS_API_KEY", "SKILLS_TOKEN_FILE"), "utf8").trim(),
    tenant: freshTenant,
    identityKey: () => readServiceIdentityKey(tenantId()),
  }));
}

/** The kind of a run (`issue`, `task`, `research`), or null for one that is not recorded: what decides whether it is given the library. */
export function runKindOf(identifier) {
  const record = readRun(identifier);
  return record ? (record.kind ?? "issue") : null;
}

/**
 * The repository of `dispatch.repos` a run's checkout is (`{ host, repo }`) after the person was allowed it, or null for one that is not listed (no check, no token). Throws the Settings
 * service's own sentence when the person may not use it, and nothing was reserved yet: the person reads what to do (connect GitHub, install the app on it, ask for push access).
 */
async function guardGithub(caller, repoPath) {
  const cover = githubRun().coverOf(freshTenant().dispatch, repoPath);
  if (!cover) return { github: null, githubReadOnly: null };
  const { readOnly } = await githubRun().reserve(caller, cover);
  // Read only: a public repository the app does not cover. No `github` on the record means no token, no channel key and no push channel; `githubReadOnly` carries the words.
  return readOnly ? { github: null, githubReadOnly: readOnly } : { github: cover, githubReadOnly: null };
}

/**
 * What `list_repos` answers: every repo a run can work in with the line its own docs give for it, and, for a repository the GitHub App covers, whether THIS person could start a run on
 * it now (`github: { state: "ready" | "blocked" | "unknown", message? }`; Settings' own words on `blocked`). One question per such repository, a few at a time, held briefly; when Settings
 * cannot be asked the state is `unknown`, and a failure here never becomes a refusal of the list.
 */
export async function listTrackedRepos({ caller } = {}) {
  const repos = await repoMap("a repo", caller);
  const catalog = repoCatalog(repos);
  try {
    const dispatch = freshTenant().dispatch;
    const covers = catalog.map((row) => githubRun().coverOf(dispatch, repos.get(row.repo).path));
    if (!covers.some(Boolean)) return catalog;
    const uses = await githubRun().usesOf(caller, covers);
    return catalog.map((row, i) => (uses[i] ? { ...row, github: uses[i] } : row));
  } catch {
    return catalog;
  }
}

// --- omp must be ready for the person (LOR-730, LOR-1111) ------------------------------------------------------
// omp is the one coding agent, and every assignment runs in a container of the worker image. An installation with no worker image, or on which omp has no account to spend for the person, refuses the assignment with
// the sentence that says how to fix it, at reservation, before anything is created (`agent-state.mjs`).

/** Who a capability question is about: the person's email, or null for the host itself (the command line), which holds everything. */
const whoOf = (caller) => (caller ? caller.email ?? "" : null);

/**
 * Whose accounts a caller's run spends on a compose install: their own user id, the owner's for the host itself (no caller: the command line, a run with no stamp:
 * the owner's, `scope.mjs`) and for the owner when the identity carries no id, and nobody's for any other person whose identity has none.
 */
function poolUserIdOf(caller, ownerUserId) {
  const owner = ownerUserId ?? null;
  if (!caller) return owner;
  return caller.userId ?? (caller.isOwner ? owner : null);
}

let agentProbe = null;
/** Tests only: answer "what does this machine have" with `fn(caller) -> AgentState` instead of reading its files. */
export function useAgentProbe(fn) {
  agentProbe = fn;
}

/** The tenant and whose accounts `caller` spends, on an installation that runs agents (`features.dispatch`); `null` when the tenant has none. */
function composeOf(caller) {
  let current = null;
  try {
    current = tenant();
  } catch {
    return null;
  }
  if (!current?.features?.dispatch) return null;
  return { userId: poolUserIdOf(caller, current.access?.ownerUserId), tenant: current };
}

/**
 * LOR-811: which plans of the subscription pool `caller` holds a usable account of, on a compose install that serves its agents from it (the proxy on, the agents' bridge known),
 * else undefined. The question is the Settings service's own route (`pool-route.mjs`), asked as the person; a reservation reads it more than once, so an
 * answer is kept for a couple of seconds, and a reservation drops what is kept before it asks (`assertAgentReady`). A caller with no identity is the owner.
 */
const POOL_ANSWER_TTL_MS = 2_000;
const poolAnswers = new Map();
function poolHeldOf(current, caller, userId) {
  if (!poolServed(current)) return undefined;
  // `userId` is whose accounts this caller gets (`poolUserIdOf`): their own, the owner's for the host itself, nobody's for a person whose identity has none.
  const person = userId ? personOfRecord(current, { userId, userEmail: caller?.email ?? null }) : null;
  if (!person) return { claude: false, codex: false };
  const key = `${person.userId}\0${person.email}`;
  const cached = poolAnswers.get(key);
  if (cached && Date.now() - cached.at < POOL_ANSWER_TTL_MS) return cached.held;
  const route = poolRoute(current);
  const plans = plansHeldSync({ route, person });
  const held = { claude: plans.includes("claude"), codex: plans.includes("codex") };
  // None usable: does the person hold an account that is not working right now? The refusal says so (LOR-823) instead of saying none is given.
  if (plans.length === 0) {
    const unavailable = unavailableSentenceSync({ route, person });
    if (unavailable !== null) held.unavailable = unavailable;
  }
  poolAnswers.set(key, { at: Date.now(), held });
  return held;
}
let routeOverride = null;
/** Tests only: replace the Settings route client the pool questions use. */
export function usePoolRoute(route) {
  routeOverride = route;
  poolAnswers.clear();
}
const poolRoute = (current) => routeOverride ?? tenantPoolRoute(current);

/** What the installation has for omp, for `caller`. A dry run has no agent behind it (it proves the cap and the duplicate guard), so it is ready. */
function probeAgent(caller) {
  if (agentProbe) return agentProbe(caller);
  if (process.env.DISPATCH_DRY_RUN === "1") return { installed: true, signedIn: true, state: "ready", detail: "", via: null };
  const image = agentContainerFromEnv(process.env) !== null;
  const compose = composeOf(caller);
  if (!compose) return ompState({ image });
  // The keys the agent is given at the start of a run count here too: dispatch's own environment does not hold them, the credential files do.
  const env = { ...process.env, ...containerKeyEnv(compose.tenant) };
  return ompState({ env, image, poolHeld: poolHeldOf(compose.tenant, caller, compose.userId) });
}

/** Refuses, with the sentence that says how to fix it, a reservation for a person omp cannot take a run for now. */
function assertAgentReady(caller) {
  poolAnswers.clear();
  const state = probeAgent(caller);
  if (state.state !== "ready") throw new Error(state.detail);
}

// --- state file helpers -----------------------------------------------------

const slugOf = (identifier) => identifier.toLowerCase();
/** Where a research run's scratch directory is, and the only place `reapResearch` removes anything from. */
export const researchScratchRoot = () => RESEARCH_DIR;
const researchScratchOf = (identifier) => join(RESEARCH_DIR, slugOf(identifier));
/** What a run was asked for, in one string: the sentence of an ad-hoc task, the question of a research run, an issue's title. */
const subjectOf = (r) => (r.kind === "task" ? r.task : r.kind === "research" ? r.researchQuestion : r.title);
const runPath = (identifier) => join(RUNS_DIR, `${slugOf(identifier)}.json`);
// Where the worker's typed events land, beside its record, so it moves with the state
// directory and never depends on a TMPDIR the reader and the writer might not share.
const eventsPathOf = (identifier) => join(RUNS_DIR, `${slugOf(identifier)}.events.jsonl`);

function readRun(identifier, caller) {
  const p = runPath(identifier);
  if (!existsSync(p)) return null;
  let record;
  try { record = JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
  return isMine(record, caller) ? record : null;
}

// Whose a run is (LOR-637). No `caller` is the host itself (the CLI, the reaper, the escalation service's own
// housekeeping): it sees every run. A caller sees its own runs, and a run with no
// stamp is the owner's. A run that is not the caller's is
// answered as one that does not exist, never as a refusal.
const isMine = (record, caller) => !caller || ownsRecord(tenant(), caller, record?.userId);

/** One run's whole record (repo path, supervisor pid ...), for the reaper. */
export const readRunRecord = readRun;

// Write-then-rename: listRuns() or a concurrent reservation must never observe a
// half-written record.
function writeRunAtomic(identifier, record) {
  const p = runPath(identifier);
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  renameSync(tmp, p);
  runIndex.note(basename(p), record);
}

/** What the agent reported using, from the `run.ended` event of its log: null when the run has no such event or the agent reported nothing. */
function endedUsage(eventsFile) {
  const ended = readRunEvents(eventsFile).findLast((e) => e.type === "run.ended");
  const u = ended?.usage;
  return u && (u.inputTokens != null || u.outputTokens != null || u.costUsd != null) ? u : null;
}

/**
 * What a run that is still going has reported so far (LOR-724): the newest `usage` event of its log, with the newest cost
 * the agent ever put on one (a later update may carry the context window and no cost). Null when the log has none. Only a
 * live run is read, at most the dispatch cap of them, so the head's list does not parse every ended run's log each poll;
 * once the run ends its final `usage` is on the record (`endedUsage`) and this is no longer asked.
 */
function liveUsage(eventsFile) {
  let last = null;
  let costUsd = null;
  for (const e of readRunEvents(eventsFile)) {
    if (e.type !== "usage") continue;
    last = e;
    if (typeof e.costUsd === "number") costUsd = e.costUsd;
  }
  return last ? { costUsd, used: last.used ?? null, size: last.size ?? null } : null;
}

// LOR-1145: what the head's question stream compares (`escalation/asks-feed.mjs`): one line per live run holding an open plain
// question (a `worker-ask` with no gate), so a question reaches the head as fast as a gate does. A record is parsed again only when its
// file changed (size and mtime), because the stream looks every half second and most run files are not touched between two looks.
const questionLines = new Map();
export function openQuestionsSignature() {
  let names;
  try {
    names = readdirSync(RUNS_DIR).filter((f) => f.endsWith(".json"));
  } catch {
    return "";
  }
  const lines = [];
  const present = new Set(names);
  for (const name of questionLines.keys()) if (!present.has(name)) questionLines.delete(name);
  for (const name of names) {
    let line = "";
    try {
      const st = statSync(join(RUNS_DIR, name));
      const key = `${st.size}:${st.mtimeMs}`;
      const known = questionLines.get(name);
      if (known?.key === key) line = known.line;
      else {
        const r = JSON.parse(readFileSync(join(RUNS_DIR, name), "utf8"));
        const open = LIVE_STATES.has(r.state) && r.question && !r.question.answer && !r.question.expiredAt;
        line = open ? `${r.identifier}:${r.question.id}` : "";
        questionLines.set(name, { key, line });
      }
    } catch {
      // A record caught mid-write (or gone between the listing and the read) keeps what it last said: a half-written file is not a question withdrawn.
      line = questionLines.get(name)?.line ?? "";
    }
    if (line) lines.push(line);
  }
  return lines.sort().join("\n");
}

function allRuns(caller) {
  if (!existsSync(RUNS_DIR)) return [];
  return readdirSync(RUNS_DIR)
    .filter((f) => f.endsWith(".json") && !f.endsWith(".tmp"))
    .map((f) => { try { return JSON.parse(readFileSync(join(RUNS_DIR, f), "utf8")); } catch { return null; } })
    .filter((r) => r && isMine(r, caller));
}

// --- public: listRuns --------------------------------------------------------

// `consume` is for the surface that actually shows the rows to the owner (the MCP tool): a
// worker's note is marked relayed once it has been handed over, up to MAX_RELAYS times, so
// the same line does not sit in every future listing forever. The CLI leaves it alone, since
// looking at a list is not the same as repeating what is in it.
const MAX_RELAYS = 2;

// What a run is blocked on, as one row (LOR-598): the worker's question while it is open, and/or
// the gate the run has pending. `kind` says which surface answers it: `question` (a prose or
// options question: `answerRunFromHead`, or the model's `answer_run`), `gate` (a named-option choice:
// the escalation service's `/head/gate`), `handoff` (a screen, one option) and `password` (a typed
// value: the person types it in its own card in the head). A question that carries its own gate stays a `question`
// (answering it also closes the gate: `worker-ask.mjs` does that), and the row still names the gate.
//
// Only a LIVE run waits on anything: a worker that timed out, was killed or finished is not
// listening, so a question or gate it left behind is not shown as something to answer. The gate a
// live run waits on is always shown (LOR-673): the head's own cards answer every question, so there
// is no switch that hides it.
function waitingOf(r) {
  if (!LIVE_STATES.has(r.state)) return null;
  const q = r.question && !r.question.answer && !r.question.expiredAt ? r.question : null;
  const g = r.gate && !r.gate.resolvedAt ? r.gate : null;
  if (!q && !g) return null;
  return {
    question: q ? q.text : (g.question ?? ""),
    options: q ? (q.options ?? null) : (g.options ?? null),
    askedAt: q ? q.askedAt : g.createdAt,
    kind: q ? "question" : g.kind,
    questionId: q ? q.id : null,
    gate: g ? { id: g.id, kind: g.kind, options: g.options ?? null } : null,
  };
}

export function listRuns({ consume = false, forHead = false, caller, conversationId } = {}) {
  // `conversationId` is the head's read of one conversation's agents (LOR-711): the index, not every file.
  const runs = conversationId === undefined ? allRuns(caller) : runsOfConversation(conversationId, caller);
  if (consume) {
    for (const r of runs) {
      const pending = (r.messages ?? []).filter((m) => m.from === "worker" && !m.relayedAt);
      if (!pending.length) continue;
      const now = new Date().toISOString();
      const messages = r.messages.map((m) => {
        if (m.from !== "worker" || m.relayedAt) return m;
        const relays = (m.relays ?? 0) + 1;
        return { ...m, relays, relayedAt: relays >= MAX_RELAYS ? now : null };
      });
      writeRunAtomic(r.identifier, { ...r, messages });
    }
  }
  return runs.map((r) => ({
    identifier: r.identifier,
    kind: r.kind ?? "issue",
    repo: r.repoName ?? null,
    // An issue run is named by its identifier, an ad-hoc one by nothing at all, so without
    // this a list of `task-4f2a1c` rows says which runs exist and not one word about what
    // any of them is doing.
    subject: subjectOf(r) ?? null,
    worktree: r.worktree,
    branch: r.branch,
    state: r.state,
    // A run blocked on a question is not idle and not finished, and the difference is the
    // whole point of the channel: something is waiting for the owner, and the assistant is the
    // one that can carry the answer back.
    waitingOn: waitingOf(r),
    // Notes the worker sent up that nobody has repeated to the owner yet. Separate from
    // `waitingOn` because these do not block anything: they are what the run wants him to
    // know, and they are worth mentioning the next time the assistant talks to him.
    notes: (r.messages ?? [])
      .filter((m) => m.from === "worker" && !m.relayedAt)
      .map((m) => ({ id: m.id, text: m.text, at: m.at })),
    startedAt: r.startedAt,
    finishedAt: r.finishedAt ?? null,
    exitCode: r.exitCode ?? null,
    // Which coding agent the run was given (LOR-616).
    // The head's own reader (`forHead`, the `/head` surface) also needs where the run reports
    // to and, once it is over, what it concluded: the tray shows both without a second call per
    // run. The model's `list_runs` does not carry them, so its rows cost what they cost before.
    ...(forHead ? { conversationId: r.conversationId ?? null, runId: r.runId ?? null, report: reportOf(r), usage: r.usage ?? null, liveUsage: LIVE_STATES.has(r.state) && !r.usage ? liveUsage(r.eventsFile ?? eventsPathOf(r.identifier)) : null, seenAt: r.seenAt ?? null, dismissedAt: r.dismissedAt ?? null, artifacts: r.artifacts ?? [], pullRequest: r.pullRequest ?? null } : {}),
  }));
}

// --- public: a conversation's agents (LOR-711) ----------------------------------
// What the head's sidebar and its in-conversation chips read: the runs asked for in ONE conversation, counted per
// conversation, and one run's whole transcript in pages. The ownership rule is the one every read here has
// (`isMine`): another person's run is not listed, not counted and not readable, and is answered as one that does
// not exist.

/** The runs `caller` may see that were asked for in `conversationId`. */
function runsOfConversation(conversationId, caller) {
  runIndex.refresh();
  return runIndex.runsOf(String(conversationId)).filter((r) => isMine(r, caller));
}

/** Reads the run files into the index. The server calls it at start, so the first request does not pay for it. */
export function warmRunIndex() {
  runIndex.refresh();
}

/**
 * Per conversation, what the sidebar shows: `live` (agents working or waiting), `waiting` (live ones that wait on the
 * person) and `unseenEnded` (ended in the last week, neither opened nor cleared: the tray's own rule). A conversation
 * with nothing to show is left out. Ordered by attention, as Orca orders its sidebar: a conversation with an agent
 * waiting on the person first, then one with agents working, then one with something unseen; newest activity first
 * within each.
 */
export function runCounts({ caller } = {}) {
  runIndex.refresh();
  const now = Date.now();
  const counts = [];
  for (const { conversationId, runs } of runIndex.conversations()) {
    let live = 0;
    let waiting = 0;
    let unseenEnded = 0;
    let latest = 0;
    for (const r of runs) {
      if (!isMine(r, caller)) continue;
      latest = Math.max(latest, Date.parse(r.updatedAt ?? r.startedAt ?? "") || 0);
      if (LIVE_STATES.has(r.state)) {
        live++;
        if (waitingOf(r)) waiting++;
      } else if (!r.seenAt && !r.dismissedAt && now - (Date.parse(r.finishedAt ?? r.updatedAt ?? r.startedAt ?? "") || 0) <= REPORT_RECENT_MS) {
        unseenEnded++;
      }
    }
    if (live || unseenEnded) counts.push({ conversationId, live, waiting, unseenEnded, latest });
  }
  const rank = (c) => (c.waiting > 0 ? 0 : c.live > 0 ? 1 : 2);
  counts.sort((a, b) => rank(a) - rank(b) || b.latest - a.latest);
  return counts.map(({ latest: _latest, ...c }) => c);
}

/**
 * A page of one run's typed events (the whole transcript, `harness/run-events.mjs`), after `cursor` (the sequence
 * number of the last event the reader has; 0 for the start). `nextCursor` is where the next page starts and `more`
 * says whether the file already holds more; a live run's reader asks again from `nextCursor` until `finished`.
 * `{ ok: false, code: "not-found" }` for a run that is not the caller's.
 */
export function runEvents(identifier, { cursor = 0, limit = 200, caller } = {}) {
  const record = readRun(String(identifier), caller);
  if (!record) return { ok: false, code: "not-found", reason: `no assignment recorded for ${identifier}` };
  const page = readRunEventsPage(record.eventsFile ?? eventsPathOf(record.identifier), { cursor, limit });
  return { ok: true, identifier: record.identifier, state: record.state, finished: !LIVE_STATES.has(record.state), ...page };
}

/**
 * What the head draws as a card when a run starts (LOR-710): the start tools return it as MCP `structuredContent`
 * beside their text. Null when the record is not there.
 */
export function startCard(identifier) {
  const r = readRun(identifier);
  if (!r) return null;
  const subject = String(subjectOf(r) ?? "").trim().split("\n")[0];
  return {
    runId: r.runId ?? null,
    identifier: r.identifier,
    kind: r.kind ?? "issue",
    title: clipReadable(subject, 160),
    repo: r.repoName ?? null,
    branch: r.branch ?? null,
    state: r.state,
    conversationId: r.conversationId ?? null,
  };
}

// The final report of a run that ended recently, for the head's list. Read from the run's own
// event log, so it is computed once per run and end time and kept: a poll every few seconds must
// not re-read every finished run's whole log. Live runs have no report yet, and a run that ended long
// ago is not in the tray any more. The window is the tray's retention bound for a run nobody opened
// (seven days, `RECENT_WINDOW_MS` in the head's `useTenantRuns.ts`: keep the two equal, LOR-675).
const REPORT_RECENT_MS = 7 * 24 * 3600_000;
const REPORT_MAX_CHARS = 4000;
// Only a report that was read is kept (a failed read or a run with no report yet is read again next
// time), keyed by the run and when it finished, and dropped when its run leaves the window.
const reportCache = new Map();
function reportOf(r) {
  if (LIVE_STATES.has(r.state)) return null;
  const endedAt = r.finishedAt ?? r.updatedAt ?? null;
  if (!endedAt || Date.now() - Date.parse(endedAt) > REPORT_RECENT_MS) return null;
  const key = `${r.identifier}:${r.finishedAt ?? ""}`;
  const kept = reportCache.get(key);
  if (kept) return kept.report;
  let report = null;
  try {
    report = foldRunEvents(readRunEvents(r.eventsFile ?? eventsPathOf(r.identifier))).report;
  } catch {
    return null;
  }
  if (!report) return null;
  if (report.length > REPORT_MAX_CHARS) report = `${report.slice(0, REPORT_MAX_CHARS)}…`;
  for (const [k, v] of reportCache) if (Date.now() - v.at > REPORT_RECENT_MS) reportCache.delete(k);
  reportCache.set(key, { report, at: Date.now() });
  return report;
}

// --- public: runOutput -------------------------------------------------------
// What the worker actually did and said, from its typed event log. For a Linear run the evidence is
// the PR and the comment on the issue, but an ad-hoc task has neither, so this is the only way its
// answer ever reaches the person who asked for it. `output` is the trace as plain lines, the last
// `tail` of them; `report` is the worker's final message; `stopReason`, `usage` and `exitCode` are
// fields of the log, not text found in it; `rows` (asked for by the head's live panel, never by
// the model) is the log as rows, a tool call being one row that goes from running to done.
export function runOutput(identifier, { tail = 120, rows = false, caller } = {}) {
  const record = readRun(identifier, caller);
  if (!record) throw new Error(`no assignment recorded for ${identifier}`);
  const events = readRunEvents(record.eventsFile ?? eventsPathOf(identifier));
  if (!events.length) {
    return { identifier, state: record.state, output: null, note: "the agent has not written anything yet" };
  }
  const folded = foldRunEvents(events);
  const lines = renderRunText(folded);
  const limit = Number(tail) > 0 ? Number(tail) : 120;
  return {
    identifier,
    state: record.state,
    exitCode: folded.exitCode,
    stopReason: folded.stopReason,
    error: folded.error,
    needsLogin: folded.needsLogin,
    truncated: lines.length > limit,
    report: folded.report,
    usage: folded.usage,
    plan: folded.plan,
    ...(rows ? { rows: liteRows(folded.rows) } : {}),
    output: lines.slice(-limit).join("\n"),
  };
}

// --- public: the question channel --------------------------------------------
// A worker that needs the owner has two ways to reach him and they are not interchangeable. A
// gate is a decision with options, answered from the head's task panel, and it blocks the run there. A
// question asked HERE is answered by whoever is with him: the assistant carries it into the
// chat he already has open on his phone and carries the answer back, which is the channel he
// asked for on 2026-09-12.
//
// Both write into the same place, the run record, so there is one truth about what a run is
// waiting on and one answer whichever surface produced it. The worker blocks on the record,
// not on a socket, so an assistant restart, a container restart or a closed chat cannot lose
// a question that was already asked.

export function runByWorktree(path, { caller } = {}) {
  const p = String(path || "");
  if (!p) return null;
  return allRuns(caller).find((r) => r.worktree && (p === r.worktree || p.startsWith(`${r.worktree}/`))) ?? null;
}

export function askRun(identifier, { text, options, caller } = {}) {
  if (!text || !String(text).trim()) throw new Error("askRun: a question needs text");
  const record = readRun(identifier, caller);
  if (!record) throw new Error(`no assignment recorded for ${identifier}`);
  const question = {
    id: randomUUID().slice(0, 8),
    text: String(text).trim(),
    options: Array.isArray(options) && options.length ? options.map(String) : null,
    askedAt: new Date().toISOString(),
    answer: null,
    answeredAt: null,
    answeredBy: null,
  };
  writeRunAtomic(identifier, { ...record, question, updatedAt: new Date().toISOString() });
  log(`ASKED ${identifier} (${question.id}): ${question.text.slice(0, 120)}`);
  return question;
}

export function answerRun(identifier, { answer, by = "assistant", key = null, caller } = {}) {
  if (!answer || !String(answer).trim()) throw new Error("answerRun: an answer needs text");
  const record = readRun(identifier, caller);
  if (!record) throw new Error(`no assignment recorded for ${identifier}`);
  if (!record.question) throw new Error(`${identifier} is not waiting on a question`);
  if (record.question.answer) throw new Error(`${identifier} was already answered at ${record.question.answeredAt}`);
  // Answering into the void is worse than refusing: the worker stopped when its wait ran out,
  // so an accepted answer would look delivered to whoever typed it and reach nobody.
  if (record.question.expiredAt) {
    throw new Error(`${identifier} stopped waiting at ${record.question.expiredAt}: the agent has moved on, so this answer would reach nobody. Read its report with run_output and give the assignment again if the work still has to happen.`);
  }
  const question = { ...record.question, answer: String(answer).trim(), answeredAt: new Date().toISOString(), answeredBy: by, ...(key ? { answeredKey: key } : {}) };
  writeRunAtomic(identifier, { ...record, question, updatedAt: new Date().toISOString() });
  log(`ANSWERED ${identifier} (${question.id}) by ${by}`);
  return { identifier, questionId: question.id, answeredAt: question.answeredAt };
}

// The same answer, from the head (LOR-598): his tap on a card in the chat, carried by the head's
// own route, never by the model. Three things differ from `answerRun`:
//   - the caller names the QUESTION it showed (`questionId`), so a tap on a card that has since
//     been replaced by a newer question answers nothing;
//   - an option is sent by its position and read back from the record, so the text that reaches
//     the worker is the one the worker offered, not whatever the browser sent; free text is the
//     other way to answer, and exactly one of the two is accepted;
//   - a retry with the same `idempotencyKey` (a double tap, a request that timed out on the way
//     back) gets the first answer's receipt instead of "already answered".
// A refusal is a result, not a throw: the route maps `code` to a status.
export function answerRunFromHead(identifier, { questionId, optionIndex, answer, idempotencyKey, caller } = {}) {
  const record = readRun(identifier, caller);
  if (!record) return refuse("not-found", `no assignment recorded for ${identifier}`);
  const q = record.question;
  if (!q) return refuse("no-question", `${identifier} is not waiting on a question`);
  if (!questionId || q.id !== questionId) return refuse("stale", `${identifier} is no longer waiting on that question`);
  if (q.answer) {
    // `answeredKey` is the receipt: the same key from the same head tap is the same request again.
    if (idempotencyKey && q.answeredKey === idempotencyKey) return { ok: true, replay: true, identifier, questionId: q.id, answeredAt: q.answeredAt };
    return refuse("answered", `${identifier} was already answered at ${q.answeredAt}`);
  }
  if (q.expiredAt) return refuse("expired", `${identifier} stopped waiting at ${q.expiredAt}: the worker has moved on`);
  const hasOption = optionIndex !== undefined && optionIndex !== null;
  const hasText = answer !== undefined && answer !== null && String(answer).trim() !== "";
  if (hasOption === hasText) return refuse("invalid", "send either an option by position or a text answer, not both and not neither");
  let text;
  if (hasOption) {
    if (!Number.isInteger(optionIndex) || !q.options || optionIndex < 0 || optionIndex >= q.options.length) {
      return refuse("invalid", "that option does not exist on this question");
    }
    text = q.options[optionIndex];
  } else {
    text = String(answer).trim();
    if (text.length > MAX_HEAD_ANSWER_CHARS) return refuse("invalid", `an answer is at most ${MAX_HEAD_ANSWER_CHARS} characters`);
  }
  const done = answerRun(identifier, { answer: text, by: "user", key: idempotencyKey || null, caller });
  return { ok: true, replay: false, ...done };
}
const MAX_HEAD_ANSWER_CHARS = 4000;

// --- public: clearing a finished run from the head's list (LOR-675) --------------------------
// What the head's tray shows of a run that ended is remembered ON THE RUN, per person because a run is one
// person's (`readRun` answers a run that is not the caller's as one that does not exist, LOR-637): `seenAt`
// when he opened it, `dismissedAt` when he cleared it. Either takes the run out of the tray's list and the
// composer chip, on every device he has, because the head reads this record and not its own storage. A run
// that ended and nobody opened stays listed until the head's retention bound, so a result is never lost
// silently. Only a run that ended can be cleared (a live one is the thing the tray exists to show), the
// call is idempotent, and `updatedAt` is left alone: the report's window is counted from `finishedAt`.
const markOf = (as) => (as === "seen" ? "seenAt" : as === "dismissed" ? "dismissedAt" : null);

export function clearRun(identifier, { as, caller } = {}) {
  const field = markOf(as);
  if (!field) return refuse("invalid", `a run is cleared as "seen" or "dismissed", not "${as}"`);
  const record = readRun(identifier, caller);
  if (!record) return refuse("not-found", `no assignment recorded for ${identifier}`);
  if (LIVE_STATES.has(record.state)) return refuse("live", `${identifier} is still running`);
  if (record[field]) return { ok: true, identifier: record.identifier, changed: false };
  writeRunAtomic(record.identifier, { ...record, [field]: new Date().toISOString() });
  return { ok: true, identifier: record.identifier, changed: true };
}

/** Dismisses every run of the caller that ended and was neither opened nor dismissed ("clear all finished").
 * Returns the identifiers it cleared. */
export function clearFinishedRuns({ caller } = {}) {
  const stamp = new Date().toISOString();
  const cleared = [];
  for (const record of allRuns(caller)) {
    if (LIVE_STATES.has(record.state) || record.seenAt || record.dismissedAt) continue;
    writeRunAtomic(record.identifier, { ...record, dismissedAt: stamp });
    cleared.push(record.identifier);
  }
  return { ok: true, cleared };
}

// --- public: what the person does about a run (LOR-1050, LOR-1051) ----------------------------
// Stop it, write to it, run it again, read what it changed. Each is the signed-in person's own tap on their own run (`isMine`: another
// person's run is answered as one that does not exist, so nothing here can reach it), and each is on the head's surface only: the model
// reaches dispatch through `/mcp`, which has none of them (`head-run-actions.test.mjs`).

const refuse = (code, reason) => ({ ok: false, code, reason });
/** The exit code a run that was cancelled ends with (`exitCodeOf("cancelled")`, packages/harness/run-events.mjs): the head reads it as "stopped". */
const CANCELLED_EXIT = 130;
const NOTE_MAX = 4000;
const KEY_SHAPE = /^[A-Za-z0-9._:-]{8,80}$/;

/**
 * Stops a run that is going: its supervisor is told to end the turn (`SIGTERM`: `session/cancel`, then the run ends as cancelled and the finish handler
 * records it). A run whose supervisor is already gone but whose record still says it works is closed on the record, so the person is never left with an
 * agent that cannot be stopped. A run that has only just been reserved has no supervisor yet: that is `starting`, and a second tap a moment later works.
 * Idempotent: a second stop of a run already told to stop changes nothing.
 */
export function stopRun(identifier, { caller } = {}) {
  const record = readRun(identifier, caller);
  if (!record) return refuse("not-found", `no assignment recorded for ${identifier}`);
  if (!LIVE_STATES.has(record.state)) return refuse("not-live", `${record.identifier} is not running`);
  const alive = supervisorAlive(record);
  if (record.stopRequestedAt && alive) return { ok: true, identifier: record.identifier, changed: false };
  if (!alive) {
    if (!Number(record.supervisorPid)) return refuse("starting", `${record.identifier} is still starting`);
    const at = new Date().toISOString();
    writeRunAtomic(record.identifier, { ...record, state: "failed", exitCode: CANCELLED_EXIT, finishedAt: at, stopRequestedAt: at, note: "stopped by the person; the agent's process was already gone", updatedAt: at });
    revokeRunTokens(record.identifier);
    log(`STOP ${record.identifier}: the supervisor was already gone; closed on the record`);
    return { ok: true, identifier: record.identifier, changed: true };
  }
  // The mark first: the supervisor's finish handler reads the record back and writes over it, so a mark written after the signal could be lost.
  writeRunAtomic(record.identifier, { ...record, stopRequestedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  try {
    process.kill(Number(record.supervisorPid), "SIGTERM");
  } catch (e) {
    return refuse("not-running", `${record.identifier} could not be told to stop: ${String(e.code ?? e.message)}`);
  }
  log(`STOP ${record.identifier} (supervisor ${record.supervisorPid}) by ${caller?.userId ?? "the host"}`);
  return { ok: true, identifier: record.identifier, changed: true };
}

/**
 * The person's own note to an agent that is going: the same channel the model's `dispatch_send_to_run` writes to, labelled as the person's. A retry with the
 * same `idempotencyKey` returns the first note, not a second one.
 */
export function messageRun(identifier, { text, idempotencyKey, caller } = {}) {
  const body = typeof text === "string" ? text.trim() : "";
  if (!body) return refuse("invalid", "a note needs text");
  if (body.length > NOTE_MAX) return refuse("invalid", `a note is at most ${NOTE_MAX} characters`);
  if (idempotencyKey !== undefined && !KEY_SHAPE.test(String(idempotencyKey))) return refuse("invalid", "idempotencyKey is malformed");
  const record = readRun(identifier, caller);
  if (!record) return refuse("not-found", `no assignment recorded for ${identifier}`);
  if (!LIVE_STATES.has(record.state)) return refuse("not-live", `${record.identifier} is not running: a note now would reach nobody`);
  const known = idempotencyKey === undefined ? null : (record.messages ?? []).find((m) => m.key === idempotencyKey);
  if (known) return { ok: true, identifier: record.identifier, id: known.id, at: known.at, repeated: true };
  const message = { id: randomUUID().slice(0, 8), from: "user", text: body, at: new Date().toISOString(), deliveries: 0, readAt: null, ...(idempotencyKey === undefined ? {} : { key: idempotencyKey }) };
  writeRunAtomic(record.identifier, { ...record, messages: [...(record.messages ?? []), message], updatedAt: new Date().toISOString() });
  log(`MESSAGE ${record.identifier} (${message.id}) from the person`);
  return { ok: true, identifier: record.identifier, id: message.id, at: message.at, repeated: false };
}

/**
 * The person's own note, and at once (the owner's answer of 3 December): written to the run's note channel as `messageRun` does, then carried to the agent through its supervisor with
 * omp's `steer` (or `follow_up` when it is idle), which answers within a second. A note the agent took that way is marked read, so the agent does not read it a second time with its notes.
 * When the supervisor cannot take it (it is not up yet, it does not answer, omp refuses) the note stays where `messageRun` left it, for the agent to read with its notes: the existing delivery
 * is the fallback. `delivery` says which: `steer`, `follow_up`, or `queued`.
 */
export async function messageRunNow(identifier, { text, idempotencyKey, caller } = {}) {
  const noted = messageRun(identifier, { text, idempotencyKey, caller });
  if (!noted.ok || noted.repeated) return noted;
  const record = readRun(identifier, caller);
  const via = record ? await carryOut(record, { type: "note", noteId: noted.id, text: String(text).trim() }) : null;
  if (via?.ok) {
    const current = readRun(identifier, caller);
    if (current) writeRunAtomic(current.identifier, { ...current, messages: (current.messages ?? []).map((m) => (m.id === noted.id ? { ...m, readAt: new Date().toISOString(), deliveredVia: via.via } : m)), updatedAt: new Date().toISOString() });
  }
  return { ...noted, delivery: via?.ok ? via.via : "queued" };
}

/** One request to a run's supervisor, and its answer: `{ ok, via?, cancelled? }`, `{ ok: false, error }` when it refused, `null` when it could not be asked or did not answer. */
async function carryOut(record, command, { timeoutMs = 3000 } = {}) {
  if (!Number(record.supervisorPid) || !supervisorAlive(record)) return null;
  const eventsFile = record.eventsFile ?? eventsPathOf(record.identifier);
  let reqId;
  try {
    reqId = sendControl(controlPathOf(eventsFile), command);
  } catch (e) {
    log(`CONTROL ${record.identifier}: could not be written (${String(e.code ?? e.message)})`);
    return null;
  }
  return await awaitControlResult(eventsFile, reqId, { timeoutMs });
}

/**
 * What the person does about one sub-agent of a run that is going (LOR-1116): `steer` sends it a message as its user, `cancel` stops it and leaves the agent and the other sub-agents going.
 * The signed-in person's own tap on their own run, on `/head` only. The supervisor does it with omp's `steer_subagent` and `cancel_subagent` and answers; a sub-agent that already ended
 * is not an error for a stop (`changed: false`), and for a message it is refused in omp's words.
 */
export async function subagentAction(identifier, { action, subagentId, text, caller } = {}) {
  if (action !== "steer" && action !== "cancel") return refuse("invalid", "a sub-agent is written to (steer) or stopped (cancel)");
  if (!isSubagentId(subagentId)) return refuse("invalid", "that is not a sub-agent's name");
  const body = typeof text === "string" ? text.trim() : "";
  if (action === "steer" && !body) return refuse("invalid", "a message needs text");
  if (body.length > NOTE_MAX) return refuse("invalid", `a message is at most ${NOTE_MAX} characters`);
  const record = readRun(identifier, caller);
  if (!record) return refuse("not-found", `no assignment recorded for ${identifier}`);
  if (!LIVE_STATES.has(record.state)) return refuse("not-live", `${record.identifier} is not running`);
  // A message can wait for a sub-agent between turns to start its next one: the answer is given longer.
  const answer = await carryOut(record, action === "steer" ? { type: "subagent.steer", subagentId, text: body } : { type: "subagent.cancel", subagentId }, { timeoutMs: action === "steer" ? 15_000 : 8000 });
  if (!answer) return refuse("unreachable", `${record.identifier}'s agent did not answer`);
  if (!answer.ok) return refuse("refused", String(answer.error ?? "the agent refused it"));
  log(`SUBAGENT ${action} ${record.identifier} ${subagentId} by ${caller?.userId ?? "the host"}`);
  return { ok: true, identifier: record.identifier, subagentId, changed: action === "steer" ? true : answer.cancelled === true };
}

/**
 * Gives a run that did not finish the same request again, as a new assignment: an issue keeps its identifier (a retry is a second run of the same
 * assignment), a task and a research get a new one. Refused for a run that is still going or that ended well. Resolves to `{ ok, identifier, branch,
 * }` with the new assignment's own, or `{ ok: false, code, reason }` with the reservation's own words (the agent limit, a repository the person may
 * no longer use). A retry with the same `idempotencyKey` returns the assignment the first one started; a second tap with another key while that one still
 * runs is refused, so one failed run is never retried twice at once.
 */
export function retryRun(identifier, { idempotencyKey, caller } = {}) {
  if (idempotencyKey !== undefined && !KEY_SHAPE.test(String(idempotencyKey))) return refuse("invalid", "idempotencyKey is malformed");
  const record = readRun(identifier, caller);
  if (!record) return refuse("not-found", `no assignment recorded for ${identifier}`);
  const kind = record.kind ?? "issue";
  const next = record.retry?.identifier ? readRun(record.retry.identifier, caller) : null;
  if (record.retry && idempotencyKey !== undefined && record.retry.key === idempotencyKey) return { ok: true, identifier: record.retry.identifier, repeated: true };
  if (LIVE_STATES.has(record.state)) return refuse("live", `${record.identifier} is still running`);
  if (record.state !== "failed" && record.state !== "stale" && !(record.exitCode != null && record.exitCode !== 0)) return refuse("not-failed", `${record.identifier} did not fail`);
  if (next && LIVE_STATES.has(next.state)) return refuse("already-retried", `${record.identifier} was already given again and that one is still running`);
  const common = { conversationId: record.conversationId ?? undefined, plan: record.plan === true, caller };
  let started;
  try {
    if (kind === "task") started = dispatchTask({ repo: record.repoName, task: record.task, reason: record.reason ?? undefined, ...common });
    else if (kind === "research") started = dispatchResearch({ question: record.researchQuestion, context: record.context, reason: record.reason ?? undefined, conversationId: common.conversationId, caller });
    else started = dispatchIssue({ identifier: record.identifier, reason: record.reason ?? undefined, ...common });
  } catch (e) {
    return refuse("refused", String(e.message || e));
  }
  // An issue's retry replaces its own record, which carries the new run's state: there is nothing older to mark.
  if (started.identifier !== record.identifier) writeRunAtomic(record.identifier, { ...readRun(record.identifier) ?? record, retry: { identifier: started.identifier, key: idempotencyKey ?? null, at: new Date().toISOString() } });
  log(`RETRY ${record.identifier} -> ${started.identifier} by ${caller?.userId ?? "the host"}`);
  return { ok: true, identifier: started.identifier, branch: started.branch ?? null, repeated: false };
}

// What a run changed, whole: the branch against where it started, by file, with each file's patch, and the state of the pull request the run opened. The
// diff is git's, taken on the run's worktree while it is there and on the repository's own branch once it is gone; a branch that is gone too (merged and
// deleted) is `gone`, and the head then shows what the agent's own log recorded. Bounded: a file's patch past `PATCH_MAX` bytes, files past `FILES_MAX` and
// patches past `PATCHES_TOTAL_MAX` are listed without a patch, never cut mid-line.
const FILES_MAX = 200;
const PATCH_MAX = 60_000;
const PATCHES_TOTAL_MAX = 600_000;
const PR_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/;
const BASE_CANDIDATES = ["origin/main", "main", "origin/master", "master"];

let pullRequestProbe = async (url) => {
  const { execFile } = await import("node:child_process");
  return await new Promise((resolve) => {
    execFile("gh", ["pr", "view", url, "--json", "state,isDraft"], { encoding: "utf8", timeout: 15_000 }, (error, out) => {
      if (error) return resolve(null);
      try { resolve(JSON.parse(out)); } catch { resolve(null); }
    });
  });
};
/** Replaces how a pull request's state is read (the tests': no network). `fn(url)` resolves to `{ state: "OPEN" | "MERGED" | "CLOSED", isDraft }` or null. */
export function usePullRequestProbe(fn) {
  pullRequestProbe = fn;
}

const PR_STATES = { OPEN: "open", MERGED: "merged", CLOSED: "closed" };

async function pullRequestOf(record) {
  const known = record.pullRequest;
  if (!known || !PR_URL.test(String(known.url ?? ""))) return null;
  const read = await pullRequestProbe(known.url).catch(() => null);
  return { number: known.number ?? null, url: known.url, state: PR_STATES[read?.state] ?? null, draft: read?.isDraft === true };
}

const parseNumstat = (out) => out.split("\n").filter(Boolean).map((line) => {
  const [added, removed, ...path] = line.split("\t");
  return { path: path.join("\t"), binary: added === "-", added: added === "-" ? 0 : Number(added), removed: removed === "-" ? 0 : Number(removed) };
});

export async function runChanges(identifier, { caller } = {}) {
  const record = readRun(identifier, caller);
  if (!record) return refuse("not-found", `no assignment recorded for ${identifier}`);
  const pullRequest = await pullRequestOf(record);
  if ((record.kind ?? "issue") === "research" || !record.branch) return { ok: true, identifier: record.identifier, branch: null, base: null, files: [], truncated: false, source: "none", pullRequest };
  const worktree = record.worktree && existsSync(record.worktree) ? record.worktree : null;
  const repo = record.repoPath && existsSync(record.repoPath) ? record.repoPath : null;
  if (!worktree && !repo) return { ...refuse("gone", "the checkout is no longer on this machine"), pullRequest };
  const git = (args, options = {}) => String(worktree ? worktreeGitSync(worktree, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024, ...options }) : safeGitSync(["-C", repo, ...args], { encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024, ...options }));
  const quiet = { stdio: ["ignore", "pipe", "ignore"] };
  const exists = (ref) => { try { git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], quiet); return true; } catch { return false; } };
  const head = `refs/heads/${record.branch}`;
  if (!exists(head)) return { ...refuse("gone", "the branch is no longer on this machine"), pullRequest };
  let base = null;
  try { base = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], quiet).trim() || null; } catch { /* no remote HEAD: the candidates below */ }
  base = [base, ...BASE_CANDIDATES].find((ref) => ref && exists(ref)) ?? null;
  if (!base) return { ...refuse("no-base", "the branch it started from is not on this machine"), pullRequest };
  const range = `${base}...${head}`;
  const flags = ["--no-ext-diff", "--no-textconv", "--no-renames"];
  try {
    const stat = parseNumstat(git(["diff", ...flags, "--numstat", range]));
    const status = new Map();
    const names = git(["diff", ...flags, "--name-status", "-z", range]).split("\0");
    for (let i = 0; i + 1 < names.length; i += 2) status.set(names[i + 1], names[i]);
    let total = 0;
    const files = stat.slice(0, FILES_MAX).map((f) => {
      let patch = null;
      if (!f.binary && total < PATCHES_TOTAL_MAX) {
        const text = git(["diff", ...flags, "-U3", range, "--", f.path]);
        if (Buffer.byteLength(text) <= PATCH_MAX) { patch = text; total += Buffer.byteLength(text); }
      }
      return { path: f.path, status: status.get(f.path) ?? "M", added: f.added, removed: f.removed, binary: f.binary, patch };
    });
    return { ok: true, identifier: record.identifier, branch: record.branch, base: base.replace(/^origin\//, ""), files, truncated: stat.length > FILES_MAX, source: "git", pullRequest };
  } catch (e) {
    return { ...refuse("unreadable", `git could not read the branch's changes: ${String(e.message || e).split("\n")[0].slice(0, 160)}`), pullRequest };
  }
}

// --- public: the gate a run is blocked on (LOR-598) ---------------------------------------
// A worker's gate (`worker-ask.mjs --gate`, or the supervisor's own question about a permission) is
// the gate broker's record; this is the run's record of it, so the head can show what the run waits
// on and the escalation service can tell which run a gate belongs to. One open gate per run: a second
// gate while the first is still open is NOT recorded (it returns `null`, and the escalation
// service then delivers it as a gate with no run, answered in the head's own question card),
// and a new id replaces the old one only once that was settled or its run stopped.
//
// A plain choice (`gate`) and a screen handoff (`handoff`: "I'm done") carry their question and
// options, and the head answers both (the owner, 2026-10-15). What never enters a record the model
// reads (`list_runs`) is a link: the screen's single-use address is
// fetched by the head from the escalation service at the moment he taps "open", never stored here.
// A `password` request keeps the kind and a link-free line and no options: the value is typed in
// the request's own card in the head, so there is nothing for the task panel to choose.
//
// `kind` is never read from the question's text: a worker writes its own questions, so a question
// that merely contains a link must not become a handoff. A caller that knows (`worker-ask`, the
// service's own handoff) says so; anything else is a plain `gate`.
export function attachGate(identifier, { id, kind, question = null, options = null, caller } = {}) {
  if (!id) throw new Error("attachGate: a gate needs its id");
  const record = readRun(identifier, caller);
  if (!record) throw new Error(`no assignment recorded for ${identifier}`);
  const k = ["gate", "handoff", "password", "plan", "ask"].includes(kind) ? kind : "gate";
  const choice = k !== "password";
  const cleanQuestion = question ? String(question).replace(GATE_LINK, "").replace(/\s*(?:->|→)\s*$/gm, "").trim().split(/\n[ \t]*\n/)[0] : null;
  const cleanOptions = choice && Array.isArray(options) && options.length ? options.map(String) : null;
  const existing = record.gate;
  if (existing?.id === id) {
    // Idempotent, and a later writer fills what an earlier one did not know (the worker knows
    // the question the escalation service's poll did not).
    const merged = {
      ...existing,
      // The service's own handoff says what it is, even when the gate poll recorded it first.
      kind: k === "handoff" ? "handoff" : existing.kind,
      question: existing.question ?? cleanQuestion,
      options: existing.options ?? cleanOptions,
    };
    if (JSON.stringify(merged) === JSON.stringify(existing)) return existing;
    writeRunAtomic(identifier, { ...record, gate: merged, updatedAt: new Date().toISOString() });
    return merged;
  }
  if (existing && !existing.resolvedAt && LIVE_STATES.has(record.state)) return null;
  const gate = { id, kind: k, question: cleanQuestion, options: cleanOptions, createdAt: new Date().toISOString(), resolvedAt: null, resolvedBy: null };
  writeRunAtomic(identifier, { ...record, gate, updatedAt: new Date().toISOString() });
  log(`GATE ${identifier} (${id}, ${k})`);
  return gate;
}

/** The run's own gate record, or null. The escalation service reads it to decide whether a head
 * request names a gate this run really has. */
export function readRunGate(identifier, { caller } = {}) {
  return readRun(identifier, caller)?.gate ?? null;
}

/** Marks the gate answered, wherever it was answered (`by`: `user` from the head or the decision
 * page, `gone` when it is no longer pending, `expired` when the worker stopped waiting).
 * Idempotent; false when this run does not hold that gate (or already settled it). */
export function settleGate(identifier, gateId, { by = "user" } = {}) {
  const record = readRun(identifier);
  if (!record?.gate || record.gate.id !== gateId || record.gate.resolvedAt) return false;
  writeRunAtomic(identifier, { ...record, gate: { ...record.gate, resolvedAt: new Date().toISOString(), resolvedBy: by }, updatedAt: new Date().toISOString() });
  log(`GATE ${identifier} (${gateId}) settled by ${by}`);
  return true;
}

// Called by the worker itself when its wait runs out, so the record stops advertising a
// question nobody is listening for any more.
export function expireQuestion(identifier, questionId) {
  const record = readRun(identifier);
  if (!record?.question || record.question.id !== questionId || record.question.answer) return false;
  writeRunAtomic(identifier, {
    ...record,
    question: { ...record.question, expiredAt: new Date().toISOString() },
    updatedAt: new Date().toISOString(),
  });
  log(`EXPIRED ${identifier} (${questionId}): no answer in time`);
  return true;
}

// Used by the worker's own blocking wait. Returns the answer text once it exists.
export function readAnswer(identifier, questionId) {
  const q = readRun(identifier)?.question;
  if (!q || q.id !== questionId) return null;
  return q.answer ? { answer: q.answer, answeredAt: q.answeredAt, answeredBy: q.answeredBy } : null;
}

// --- public: the message channel ---------------------------------------------
// A question blocks the worker and needs the owner. A MESSAGE does neither: it is a note that
// travels while both sides keep working, in either direction, and it is what makes the pair
// actually able to talk instead of taking turns at a single gate.
//
//   worker -> assistant   "the migration needs a second approval, I am going around it"
//   assistant -> worker   "he says leave the staging data alone", "stop, wrong repo"
//
// Same record as everything else, so there is still one truth per run. Unread messages are
// injected into the worker's next LLM call by the worker-inbox hook rather than waiting for
// the worker to remember to check, because a channel that depends on the model remembering
// is not a channel (measured 2026-09-12 on the assistant side, where exactly that failed).
// A message stops being delivered only when BOTH budgets are spent: three injections AND two
// minutes since it was sent. Measured 2026-09-14 on the first real run of this channel, where
// a count alone was not enough: a note sent at 08:38:08 was injected three times by 08:38:31,
// all of it inside one burst of tool-loop calls while the worker was sleeping, so the budget
// was gone before the worker got back to deciding anything. Calls are not a clock.
const MAX_DELIVERIES = 3;
const MIN_LIFETIME_MS = 120_000;

export function postToRun(identifier, { text, from = "assistant", caller } = {}) {
  if (!text || !String(text).trim()) throw new Error("postToRun: a message needs text");
  if (from !== "assistant" && from !== "worker" && from !== "user") throw new Error(`postToRun: unknown sender ${from}`);
  const record = readRun(identifier, caller);
  if (!record) throw new Error(`no assignment recorded for ${identifier}`);
  if (["done", "failed", "removed"].includes(record.state)) {
    throw new Error(`${identifier} is ${record.state}: a message now would reach nobody. Read its report with run_output.`);
  }
  const message = {
    id: randomUUID().slice(0, 8),
    from,
    text: String(text).trim(),
    at: new Date().toISOString(),
    deliveries: 0,
    readAt: null,
  };
  const messages = [...(record.messages ?? []), message];
  writeRunAtomic(identifier, { ...record, messages, updatedAt: new Date().toISOString() });
  log(`MESSAGE ${identifier} (${message.id}) from ${from}: ${message.text.slice(0, 120)}`);
  return message;
}

// Reading is destructive on purpose, with a bounded repeat: a message keeps being injected
// into the worker's context until it has been delivered MAX_DELIVERIES times AND is older
// than MIN_LIFETIME_MS, so no burst of calls can swallow it and no long run carries the same
// line forever.
export function takeMessages(identifier, { to = "worker", peek = false, caller } = {}) {
  const record = readRun(identifier, caller);
  if (!record) return [];
  // What goes down to the worker is the assistant's and the person's own notes; what comes up is the worker's.
  const all = record.messages ?? [];
  const due = all.filter((m) => (to === "worker" ? m.from !== "worker" : m.from === "worker") && !m.readAt);
  if (!due.length || peek) return due;
  const ids = new Set(due.map((m) => m.id));
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const messages = all.map((m) => {
    if (!ids.has(m.id)) return m;
    const deliveries = (m.deliveries ?? 0) + 1;
    const spent = deliveries >= MAX_DELIVERIES && nowMs - Date.parse(m.at) >= MIN_LIFETIME_MS;
    return { ...m, deliveries, readAt: spent ? now : null };
  });
  writeRunAtomic(identifier, { ...record, messages, updatedAt: new Date().toISOString() });
  return due;
}

// --- public: finishRun -------------------------------------------------------
// Used by reap.mjs's cleanup (reapFinished), which owns the decision of when a
// run is actually done: it verifies a merged PR before freeing the slot. Passing
// state: "removed" deletes the record outright (used for a Canceled issue, which needs
// no such verification).
export function finishRun(identifier, { state, note } = {}) {
  revokeRunTokens(identifier);
  const p = runPath(identifier);
  if (!existsSync(p)) return false;
  if (state === "removed") { rmSync(p, { force: true }); return true; }
  const cur = readRun(identifier) ?? { identifier };
  writeRunAtomic(identifier, { ...cur, state, note: note ?? cur.note ?? null, updatedAt: new Date().toISOString() });
  return true;
}

// --- reservation (locked) ----------------------------------------------------

// Runs the critical section in a subprocess wrapped by the real `flock(1)`, so the OS
// serializes it across every process on the box that calls dispatchIssue, not just
// threads or promises within one. `flock` creates the lock file itself if missing.
function runLocked({ identifier, reason, max, kind, repo, task, question, context, conversationId, plan, caller }) {
  mkdirSync(STATE_DIR, { recursive: true });
  // The machine's state is read here, in this process, before the lock: a refusal never takes a slot.
  assertAgentReady(caller);
  // `caller` rides along for a person (the CLI has none): the reservation stamps the record with it and tells a duplicate that is someone else's from its own.
  const payload = JSON.stringify({ identifier, reason: reason ?? null, max, kind, repo, task, question, context, conversationId, ...(plan === true ? { plan: true } : {}), ...(caller?.userId ? { caller: { userId: caller.userId ?? null, email: caller.email ?? null, isOwner: caller.isOwner === true } } : {}) });
  let out;
  try {
    out = execFileSync(
      "flock", ["-x", "-w", "30", LOCK, process.execPath, THIS_FILE, "--internal-reserve", payload],
      { encoding: "utf8", timeout: 40_000 },
    );
  } catch (e) {
    const stderr = String(e.stderr || "").trim();
    throw new Error(stderr || `reservation failed: ${String(e.message || e).slice(0, 200)}`);
  }
  const lastLine = out.trim().split("\n").filter(Boolean).pop();
  return JSON.parse(lastLine || "{}");
}

// The critical section itself: cap check, duplicate check, then a state file written
// before the lock is released. Runs single-threaded because flock holds every other
// caller out while this executes.
async function internalReserve({ identifier, reason, max, kind = "issue", repo, task, question, context, conversationId, plan, caller }) {
  const cap = Number(max) || settings().maxLiveRuns || DEFAULT_MAX;
  const runs = allRuns();

  // A state record is not a live run. Counting the record alone means one crashed dispatcher
  // wedges the cap forever: measured 2026-09-11, two abandoned dry-run records left the loop at
  // 2/2 with nothing running, and every real dispatch was refused until they were deleted by
  // hand. So the cap counts runs something still supports, and a record that nothing supports
  // is marked `stale` rather than deleted, because LOR-170's rule is that evidence survives.
  //
  // Three ways a record stops being live, all of them cheap to check inside the lock:
  //   - it was a dry run, which must never occupy a slot a real issue needs
  //   - its worktree is gone, so whatever it described does not exist any more
  //   - it never left `starting`, which takes seconds, so past the TTL the child died before
  //     it could materialize the worktree
  const STARTING_TTL_MS = 10 * 60 * 1000;
  const isLive = (r) => {
    if (!LIVE_STATES.has(r.state)) return false;
    if (r.dryRun) return false;
    // A run that is still `starting` has only a predicted path: the worktree does not exist yet.
    if (r.state === "running" && r.worktree && !existsSync(r.worktree)) return false;
    if (r.state === "starting" && Date.now() - Date.parse(r.startedAt ?? 0) > STARTING_TTL_MS) return false;
    return true;
  };

  const live = runs.filter(isLive);
  for (const r of runs) {
    if (LIVE_STATES.has(r.state) && !isLive(r)) {
      writeRunAtomic(r.identifier, { ...r, state: "stale", note: "no live worktree or process behind this record", updatedAt: new Date().toISOString() });
    }
  }
  if (live.length >= cap) {
    throw new Error(`agent limit reached: ${live.length}/${cap} assignment(s) in progress`);
  }
  // Same rule for the duplicate check: a stale record must not block the retry of the very
  // issue whose first attempt crashed, which is exactly when a retry is wanted.
  const existing = readRun(identifier);
  if (existing && isLive(existing)) {
    // Someone else's live run under this identifier: say that it is taken, and nothing of where it is or how far it got.
    if (caller && !ownsRecord(tenant(), caller, existing.userId)) throw new Error(`${identifier} already has an assignment in progress`);
    throw new Error(`${identifier} already has an assignment in progress (state=${existing.state}, worktree=${existing.worktree})`);
  }

  const dryRun = process.env.DISPATCH_DRY_RUN === "1";
  // Every call below (repo lookup, a Linear issue read, the run itself) is the worker runner's; a tenant with `features.dispatch` off cannot reserve a real run at all, and checking once
  // here, right where the branch that would touch it begins, keeps every one of those calls from
  // reaching something that was never wired for this tenant. `DISPATCH_DRY_RUN=1` is exempted: it
  // exists specifically to prove the cap/duplicate machinery above against a fake identifier with
  // no worker runner needed at all (see the module comment).
  if (!dryRun && !tenant().features.dispatch) {
    throw new Error(`${tenant().id} cannot start an agent: features.dispatch is off`);
  }
  // A research run owns no branch: it has no repository, and "its branch" would be a name nothing created.
  const branch = kind === "research" ? null : slugOf(identifier);
  let worktree, runId, meta = {};
  // Where the worktree WILL be: the runner creates it later, under the tenant's root, and a
  // record that names the path from the start lets the duplicate guard and the reaper find it.
  const plannedWorktree = (repoName) => join(resolve(expandHome(settings().worktreeRoot)), repoName, branch);
  const researchMeta = () => {
    if (!question || !String(question).trim()) throw new Error("a research assignment needs the question: nothing to hand an agent");
    return { kind, researchQuestion: String(question).trim(), ...(context && String(context).trim() ? { context: String(context).trim() } : {}), repoName: null, repoPath: null };
  };

  if (dryRun) {
    worktree = kind === "research" ? researchScratchOf(identifier) : plannedWorktree("dry-run");
    runId = process.env.DISPATCH_RUN_ID || `dry-${randomUUID()}`;
    if (kind === "task") meta = { kind, task, repoName: repo ?? null, repoPath: null };
    if (kind === "research") meta = researchMeta();
  } else if (kind === "research") {
    // No repo to resolve and no worktree to plan: the scratch directory is made when the run materializes.
    meta = researchMeta();
    worktree = researchScratchOf(identifier);
    runId = (await runner().reserve({ objective: "Research assignment" })).runId;
  } else if (kind === "task") {
    // An ad-hoc task has no issue to read a repo label from, so the repo is named by the
    // caller and still has to be one this tenant offers: a path the runner does not list cannot
    // be turned into a worktree. That check also keeps this from becoming "run an agent anywhere
    // on the box".
    const entry = await resolveRepo(repo, caller);
    if (!task || !String(task).trim()) throw new Error("an assignment needs a description of the work: nothing to hand an agent");
    worktree = plannedWorktree(basename(entry.path));
    // LOR-813: a repository the GitHub App covers is used by a person who may push to it, or not at all; refused here with the Settings service's words, before anything is reserved.
    const { github, githubReadOnly } = await guardGithub(caller, entry.path);
    const reserved = (await runner().reserve({ objective: `Ad-hoc task on ${basename(entry.path)}` }));
    runId = reserved.runId;
    meta = { kind, task: String(task).trim(), repoName: basename(entry.path), repoPath: entry.path, ...(github ? { github } : {}), ...(githubReadOnly ? { githubReadOnly } : {}) };
  } else {
    const { issue } = (await runner().fetchIssue({ identifier }));
    if (!issue) throw new Error(`issue ${identifier} not found`);
    const names = (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean);
    const repos = await repoMap(identifier, caller);
    const repoName = names.find((n) => repos.has(n));
    if (!repoName) throw new Error(`issue ${identifier}: no label matching a repo this tenant offers (labels: ${names.join(",") || "none"})`);
    const found = repos.get(repoName);
    worktree = plannedWorktree(basename(found.path));
    const { github, githubReadOnly } = await guardGithub(caller, found.path);
    runId = process.env.DISPATCH_RUN_ID || (await (async () => {
      const reserved = (await runner().reserve({ objective: "Linear issue dispatch" }));
      return reserved.runId;
    })());
    meta = { kind: "issue", title: issue.title, url: issue.url, description: issue.description, repoName, repoPath: found.path, ...(githubReadOnly ? { githubReadOnly } : {}), ...(github ? { github } : {}) };
  }

  writeRunAtomic(identifier, {
    identifier, reason: reason ?? null, branch, worktree, runId, dryRun,
    // The conversation this run was asked for in, so its notes and its outcome go back to
    // the thread the owner was in rather than to whichever one happens to be newest when the
    // run ends (LOR-336). Null for a shell dispatch, which has no thread behind
    // them; the inbox route then falls back to the most recent one.
    conversationId: conversationId ?? null,
    // The agent starts in plan mode and the person approves its plan before it works (LOR-1117): never for a research, which changes nothing.
    ...(plan === true && kind !== "research" ? { plan: true } : {}),
    ...stampOf(caller),
    // The person's email beside their id: the agents' relay asks the Settings service which accounts they may spend with both (`run-relay.mjs`), and the
    // Settings service identifies the person a run's GitHub calls are for by both (`run-github.mjs`).
    ...(caller?.userId && caller.email ? { userEmail: caller.email } : {}),
    // Whether the person is the owner: the run's memory bank is theirs (`bankFor`), and the record keeps only their id.
    ...(caller?.userId ? { ownerRun: caller.isOwner === true } : {}),
    state: "starting", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    supervisorPid: null, error: null, eventsFile: eventsPathOf(identifier), ...meta,
  });
  return { identifier, branch, worktree, runId, dryRun };
}

// --- materialization (detached) ----------------------------------------------

const memorySection = () => {
  try {
    return renderMemorySection(runsHaveMemory(freshTenant()));
  } catch {
    return "";
  }
};

/** Removes the run's tokens, the memory gate's and the agents' relay's, and ends the leases it holds on keys (LOR-1149): the run ended, failed to start or was reaped. Quiet when there is no tenant to name the directories. */
function revokeRunTokens(identifier) {
  void runLeases().endRun(identifier);
  try {
    revokeRunMemory({ tenantId: tenant().id, identifier });
  } catch (e) {
    log(`MEMORY TOKEN REVOKE FAILED ${identifier}: ${String(e.message || e).slice(0, 200)}`);
  }
  try {
    revokeRunRelay({ tenantId: tenant().id, identifier });
  } catch (e) {
    log(`RELAY TOKEN REVOKE FAILED ${identifier}: ${String(e.message || e).slice(0, 200)}`);
  }
}

/**
 * LOR-811: what the run is given of the agents' relay, or null when the pool does not serve it. Decided now, as the run starts, through the Settings service's route as the
 * run's person (the same question the reservation asked, here asked from where waiting is allowed): a person who holds a usable account of the agent's plan gets the relay and
 * a token of the run's own, and no key of the installation beside it (`worker-runner.mjs`); one who holds none runs on the installation's API key where there is one, and is
 * refused with the sentence that says to get an account given where there is not (the account may have been taken away since the reservation).
 */
async function runRelayFor({ record, identifier }) {
  const current = freshTenant();
  if (!poolServed(current)) return null;
  const person = personOfRecord(current, record);
  let services = person ? await plansHeld({ route: poolRoute(current), person }) : [];
  // omp spends a ChatGPT account through a provider that lists the tenant's ChatGPT models: with none listed there is nothing for it to pick.
  if (chatgptModelsOf(current).length === 0) services = services.filter((service) => service !== "codex");
  if (services.length === 0) {
    const keys = containerKeyEnv(current);
    if (KEY_ENV_NAMES.some((name) => keys[name])) return null;
    throw new Error(probeAgent(record.userId ? { userId: record.userId, email: record.userEmail } : null).detail || "omp has no account to spend: none is given to you. Ask an administrator to give you one under Settings, Models and accounts.");
  }
  return issueRunRelay({ tenant: current, record, identifier, services });
}

let approvalRouteOverride = null;
/** Tests only: replace the Settings route client the approval question uses. */
export function useApprovalRoute(route) {
  approvalRouteOverride = route;
}

/**
 * LOR-1120: how this run's omp is told to ask its person for approval: what they chose in their settings, or the installation's default (`dispatch.approval`), cut to what their role
 * allows (`packages/core/approval.mjs`), as the Settings service answers for the person's signed identity (`approval-route.mjs`), read from the tenant file as it is now so that a
 * role's cap lowered since the person last saved applies to this run. A person the run does not name (a one-user installation that signs nobody) is the owner at the default. Where the
 * Settings service cannot say what the person chose, the run asks for every write and every command (`always-ask`), whatever the default is: not on a mode nobody chose.
 * @returns {Promise<{ mode: string, ask: string[], allow: string[], restrictedFolders: string[] }>}
 */
export async function approvalFor(record) {
  const current = freshTenant();
  const person = personOfRecord(current, record);
  const fallback = effectiveApproval(current, person?.email ?? current.access?.owner ?? "").effective;
  if (!person) return fallback;
  const answer = await (approvalRouteOverride ?? tenantApprovalRoute(current)).inspect(person);
  if (answer === null) {
    log(`APPROVAL UNKNOWN ${record.identifier ?? ""}: the Settings service could not say how ${person.email} wants to be asked; the run asks for every write and command`);
    const strictest = Math.min(APPROVAL_MODES.indexOf(fallback.mode), APPROVAL_MODES.indexOf("always-ask"));
    return { ...fallback, mode: APPROVAL_MODES[strictest] };
  }
  // The answer is what the person chose, cut to their role by the service; cut again here against the file as it is now, so a cap lowered in between still applies.
  return effectiveApproval(current, person.email, answer).effective;
}

/** Step 7 of the issue prompt. The closing project update is written by a command this installation provides
 * (`ASSISTANT_PROJECT_UPDATE_COMMAND`, an install setting naming an executable); with none, the worker is told so
 * and asked to say in its comment whether its merge left the project with no open card. */
export function projectUpdateStep() {
  const command = process.env.ASSISTANT_PROJECT_UPDATE_COMMAND;
  if (!command) {
    return "**If your merge left the project with no open card, say so in your comment.** This installation has no project-update command, so do not write a project update yourself; the owner decides what the board says.";
  }
  return `**If your merge left the project with no open card, write its closing update.** Run
   \`${command} <client> "<project name>" --open-cards\`
   (\`<client>\` is the name of the Linear workspace's credential directory, the one the
   issue's key prefix belongs to); nothing printed means yours was the last. Then post the update with the same
   command and \`--health onTrack|atRisk|offTrack --body-file -\`: three sentences, what shipped
   and where you verified it, the health word and why, the next visible thing. A project
   that still has open cards gets no update from you; the audit reads the board and says so.`;
}

function buildSpec(identifier, record, branch) {
  // Two prompts, because the two kinds of run answer to different things. An issue run is
  // accountable to its issue: it comments there, it moves the state, dispatching it is the consent.
  // An ad-hoc task has no issue at all; it was asked for in a sentence, so its prompt carries
  // that sentence and its contract is to leave a branch and a PR and say what it found.
  const tpl = readFileSync(record.kind === "task" ? TASK_PROMPT_FILE : record.kind === "research" ? RESEARCH_PROMPT_FILE : ISSUE_PROMPT_FILE, "utf8");
  return tpl
    .replaceAll("{{QUESTION}}", (record.researchQuestion ?? "").trim())
    .replaceAll("{{CONTEXT}}", record.context ? `## What the owner already knows, and the limits\n\n${record.context}\n\n` : "")
    .replaceAll("{{SCRATCH}}", record.worktree ?? "")
    .replaceAll("{{TODAY}}", new Date().toISOString().slice(0, 10))
    .replaceAll("{{ISSUE}}", identifier)
    .replaceAll("{{TITLE}}", record.title ?? "")
    .replaceAll("{{URL}}", record.url ?? "")
    .replaceAll("{{REPO}}", record.repoName ?? "")
    .replaceAll("{{REPO_PATH}}", record.repoPath ?? "")
    .replaceAll("{{BRANCH}}", branch)
    .replaceAll("{{COMMIT}}", settings().commitEmail ? `\`git ${settings().commitName ? `-c user.name=${JSON.stringify(settings().commitName)} ` : ""}-c user.email=${settings().commitEmail} commit\`` : "`git commit` with the repository's own git identity")
    .replaceAll("{{GIT_REMOTE}}", gitRemoteNote(process.env, branch))
    .replaceAll("{{OPEN_PR}}", openPullRequestStep({ covered: Boolean(record.github), readOnly: Boolean(record.githubReadOnly), branch }))
    .replaceAll("{{OWNER}}", tenant().owner?.name ?? "the owner")
    .replaceAll("{{PROJECT_UPDATE}}", projectUpdateStep())
    .replaceAll("{{WORKER_ASK}}", join(dirname(fileURLToPath(import.meta.url)), "worker-ask.mjs"))
    .replaceAll("{{LANGUAGE}}", tenant().locale.default)
    .replaceAll("{{REQUEST}}", (record.task ?? "").trim())
    .replaceAll("{{MEMORY}}", memorySection())
    .replaceAll("{{REASON}}", (record.reason ?? "").trim() || "(none given)")
    .replaceAll("{{BODY}}", (record.description ?? "").trim() || "(the issue has no body: read the title, and if that is not enough to act on, open a gate instead of guessing)");
}

// --- which chat an issue belongs to ------------------------------------------
// A run dispatched from the chat carries its conversation in the reservation, and that is
// enough for its own lifetime. It is not enough for the issue: a later run of the same issue
// can start with no chat behind it, and a follow-up run would then report
// into whatever conversation happened to be newest. So the thread is stored on the ISSUE.
//
// As an attachment rather than a comment or a hidden file: Linear dedupes attachments by
// `url`, so writing the same one twice is an update instead of a pile; it survives this box's
// state directory being wiped; and the owner sees a link he can click rather than metadata only
// an agent reads. Linear has no custom fields on this plan, so `metadata` on an attachment is
// the nearest thing to a typed field.
//
// One network call in the common (read) case. `issueId` in the mutation needs the UUID, which
// the same query returns.
const linearGraphql = (query, variables) => linear().graphql(query, variables);

/**
 * Reads the conversation an issue is already tied to and, when this run came from a chat,
 * records that tie for the next one. Returns the conversation this run should answer in:
 * the caller's own when it has one, otherwise whatever the issue remembers, otherwise null
 * (and null means "wherever he is looking", which is the inbox route's own fallback).
 */
async function syncIssueThread(identifier, conversationId) {
  const prefix = `${chatBase()}/c/`;
  const data = await linearGraphql(
    `query($k:String!){ issue(id:$k){ id attachments(first:50){ nodes{ id url createdAt metadata } } } }`,
    { k: identifier },
  );
  const issue = data?.issue;
  if (!issue) return conversationId ?? null;

  const threads = (issue.attachments?.nodes ?? [])
    // Any host: an issue's thread may have been stored under a domain this tenant has since left.
    .filter((n) => /^https?:\/\/[^/]+\/c\//.test(String(n.url ?? "")))
    .sort((a, b) => Date.parse(b.createdAt ?? 0) - Date.parse(a.createdAt ?? 0));

  if (conversationId) {
    const url = `${prefix}${conversationId}`;
    if (!threads.some((n) => n.url === url)) {
      await linearGraphql(
        `mutation($id:String!,$url:String!,$meta:JSONObject){ attachmentCreate(input:{ issueId:$id, url:$url, title:"Assistant thread", subtitle:"The chat this issue was given to an agent from", metadata:$meta }){ success } }`,
        { id: issue.id, url, meta: { conversationId } },
      );
    }
    return conversationId;
  }

  const remembered = threads[0];
  if (!remembered) return null;
  return remembered.metadata?.conversationId ?? (String(remembered.url).replace(/^https?:\/\/[^/]+\/c\//, "") || null);
}

// Creates the worktree and starts the worker's supervisor, then records both. Not `git worktree
// remove` for cleanup (that is the caller's job, see reap.mjs reapFinished).
/**
 * The address of a run's own channel, as its agent reaches it: the loopback of the agent's own container for an agent in one (the forwarder it starts to this service's socket,
 * `packages/harness-local/agent-entry.mjs`), the host's loopback and this service's port otherwise.
 */
const workerChannel = (identifier) => `${process.env[AGENT_SOCKETS_ENV] ? agentChannelOrigin("run") : `http://127.0.0.1:${dispatchPort(settings())}`}/worker/${identifier}`;

async function internalMaterialize(identifier) {
  let record = readRun(identifier);
  if (!record) { log(`MATERIALIZE ${identifier}: no reservation found, nothing to do`); return; }

  if (record.dryRun) {
    // No real infrastructure to build: simulate arriving at "running" so listRuns()
    // and the duplicate/cap guard behave exactly as they would for a real dispatch.
    writeRunAtomic(identifier, { ...record, state: "running", updatedAt: new Date().toISOString() });
    return;
  }

  const isResearch = record.kind === "research";
  // Only an issue run has an issue: a task or a research run asked for in a sentence has none.
  const isTask = record.kind === "task" || isResearch;
  // Every Linear side effect goes through these, so the ad-hoc path cannot comment on or move
  // an issue it does not have. A task that tried would either crash or, worse, touch whatever
  // issue happened to match its synthetic identifier. Neither throws: a run that cannot reach
  // Linear still has to run.
  const setStatus = async (status) => { if (!isTask) await runner().setIssueStatus({ identifier, status }); };
  const addComment = async (body) => { if (!isTask) await runner().addIssueComment({ identifier, body }); };

  // Before the worker exists, because the first thing it may do is call `tell_owner`, which
  // reads this record. Tolerated on failure: a run that cannot reach Linear still has to run,
  // and the cost of losing this is a note landing in the newest conversation instead.
  if (!isTask) {
    try {
      const thread = await syncIssueThread(identifier, record.conversationId ?? null);
      if (thread !== (record.conversationId ?? null)) {
        record = { ...record, conversationId: thread, updatedAt: new Date().toISOString() };
        writeRunAtomic(identifier, record);
        log(`THREAD ${identifier}: answering in ${thread} (remembered on the issue)`);
      }
    } catch (e) {
      log(`THREAD LINK FAILED ${identifier}: ${String(e.message || e).slice(0, 200)}`);
    }
  }
  try {
    // LOR-813: a run on a repository the GitHub App covers is given its channel, its key and its first token (`run-github.mjs`). A token that cannot be made now (the person disconnected
    // since the reservation, the app was removed) fails the start with the Settings service's sentence, before a worktree is cut: a run that cannot push is not started to find out.
    const covered = isResearch || !record.github ? null : await githubRun().runStart(record, { channel: workerChannel(identifier) });
    // LOR-1152: every run that is not a research run is also given its channel and its own key, so that `vera-lease` can lease it a key it holds a grant on; a covered run has them already.
    const github = isResearch ? null : covered ?? runLeases().handleFor(record, { channel: workerChannel(identifier) });
    // A research run works in a directory of its own with no repository in it: nothing to branch from, no setup command.
    const created = isResearch
      ? { path: (mkdirSync(record.worktree, { recursive: true, mode: 0o700 }), record.worktree), branch: null, setup: null }
      : (await runner().createWorktree({
        repoPath: record.repoPath,
        name: record.branch,
        linearIssue: isTask ? undefined : (record.url || identifier),
      }));
    const worktree = { path: created.path };
    const branch = created.branch;
    if (created.setup && !created.setup.ok) {
      log(`SETUP FAILED ${identifier}: \`${created.setup.command}\` exited ${created.setup.exitCode}: ${String(created.setup.tail).replace(/\s+/g, " ").slice(0, 200)}`);
    }

    // The worker's own MCP surface, mounted per session rather than globally and not as a file
    // in the worktree: the URL carries the run identifier, so the worker addresses itself and
    // nothing else, and the server refuses to show it `dispatch_issue` (a worker that can
    // dispatch workers is a fork bomb with a credit card attached). It goes to the agent in
    // `session/new`'s `mcpServers`, so there is no `.mcp.json` for a worker to commit and push
    // a loopback URL into somebody's project. A worker without the channel is still a useful
    // worker (it has the CLI), so a missing token only loses the channel.
    const mcpServers = [];
    try {
      const token = readFileSync(dispatchTokenFile(tenant()), "utf8").trim();
      mcpServers.push({ name: "assistant", url: workerChannel(identifier), headers: { Authorization: `Bearer ${token}` } });
    } catch (e) {
      log(`CHANNEL SETUP FAILED ${identifier}: ${String(e.message || e).slice(0, 200)}`);
    }

    const eventsFile = record.eventsFile ?? eventsPathOf(identifier);

    // The run's way into its person's memory archive, through the gate and with a token of its own (run-memory.mjs). omp has its own memory
    // backend, which the sandbox's staged config points at the gate. A failure here
    // loses the archive and nothing else, as the channel above does.
    let memory = null;
    try {
      memory = issueRunMemory({ tenant: freshTenant(), record, identifier });
    } catch (e) {
      log(`MEMORY SETUP FAILED ${identifier}: ${String(e.message || e).slice(0, 200)}`);
    }
    const relay = await runRelayFor({ record, identifier });
    // LOR-925: the library of the person the run is for (the skills given to their coding agents, and their rules), as the skills service answers for the signed identity of that person alone.
    // A research run has no repository and is given none, as it is given no product skills. Losing it loses the library and nothing else, as the channel and the memory above do.
    let library = null;
    if (offersLibrary(record.kind ?? "issue")) {
      try {
        library = (await runLibrary()?.view(identifier, record.userId ?? null, { machine: freshTenant().skills?.machine ?? null })) ?? null;
      } catch (e) {
        log(`LIBRARY SETUP FAILED ${identifier}: ${String(e.message || e).slice(0, 200)}`);
      }
    }
    // What omp is configured with (LOR-1125): the installation's settings as the file holds them now, so a change in Settings is what the next run starts with.
    const agent = ompSettingsOf(freshTenant());
    const approval = isResearch ? null : await approvalFor({ ...record, identifier });
    const started = (await runner().startWorker({
      runId: record.runId,
      identifier,
      worktreePath: worktree.path,
      branch,
      prompt: buildSpec(identifier, record, branch),
      ...(isResearch ? { mode: "research" } : { approval }),
      mcpServers,
      ...(memory ? { memory: memoryStage(memory) } : {}),
      ...(relay ? { relay } : {}),
      ...(github ? { github } : {}),
      ...(library ? { library } : {}),
      agent,
      eventsFile,
      // What the head asks of the supervisor while the run works (a note to the agent, a sub-agent to stop), and whether the agent plans first (LOR-1116, LOR-1117).
      controlFile: controlPathOf(eventsFile),
      ...(record.plan === true && !isResearch ? { plan: true } : {}),
      observer: OBSERVER_FILE,
      ...(record.userId ? { userId: record.userId } : {}),
      gateLabels: workerGateLabels(),
      locale: tenant().locale.default,
      // Always, task or issue: `--internal-finish` both records an ad-hoc task's end (a Linear run
      // is closed by reapFinished instead, which will not free the slot until it has seen a merged
      // PR) and posts the outcome into the chat. The supervisor is the only process that knows the
      // run is over the moment it is over.
      finish: { command: process.execPath, args: [THIS_FILE, "--internal-finish", identifier] },
    }));

    writeRunAtomic(identifier, {
      ...record, worktree: worktree.path, branch, eventsFile,
      ...(approval ? { approvalMode: approval.mode } : {}),
      supervisorPid: Number(started.handle) || null, state: "running", updatedAt: new Date().toISOString(),
    });

    // Only now does the issue move, so a failure above leaves it untouched.
    await setStatus("In Progress");
    await addComment(`Dispatched from the assistant.\n\nWorktree: \`${worktree.path}\`\nBranch: \`${branch}\`\n\nI will comment again with the evidence when the PR is up.`);
    log(`MATERIALIZED ${identifier} (${record.kind ?? "issue"}) -> ${isResearch ? `scratch ${worktree.path}` : record.repoName} supervisor=${started.handle}${isResearch ? "" : ` branch=${branch}`}`);

    // The start, in the chat, for the same reason the end is there (LOR-334): without it the first thing he hears
    // about a twenty-minute run is that it finished. A run started from a conversation already shows its start there,
    // as the launch card the head draws from the start tool's `structuredContent` and keeps live (LOR-713), so a
    // text note with the identifier beside it would say the same thing twice: only a run with no conversation (one
    // started from a shell) still gets the note, which the head keeps in the agents panel (LOR-671).
    //
    // Quiet on failure and after the record is written: a chat that is down must not stop a
    // run that is otherwise working.
    if (!record.conversationId) try {
      const { sayQuietly } = await import(pathToFileURL(LIBRECHAT_SAY).href);
      const startStrings = chatStrings(tenant().locale.default);
      const what = String(subjectOf({ ...record, kind: record.kind ?? "issue" }) ?? "").trim();
      const said = await sayQuietly({
        text: isResearch ? startStrings.startedResearch(identifier, what) : startStrings.started(identifier, record.repoName, branch, what),
        from: identifier,
        run: identifier,
        conversationId: record.conversationId ?? null,
        // The run's person, as every other note of the run (`dispatch-observer.mjs`, the finish, `tell_owner`): without it
        // the start of a member's run, with its whole task text, went to the owner's chat and devices (2026-10-20).
        userId: record.userId ?? null,
      });
      if (!said.ok) log(`CHAT START FAILED ${identifier}: ${said.error}`);
    } catch (e) {
      log(`CHAT START FAILED ${identifier}: ${String(e.message || e).slice(0, 200)}`);
    }
  } catch (e) {
    const msg = String(e.message || e).slice(0, 500);
    log(`MATERIALIZE FAILED ${identifier}: ${msg}`);
    revokeRunTokens(identifier);
    // Nothing of a research run is worth keeping once it failed to start: its scratch directory is empty, or holds what the agent had begun to write.
    if (isResearch) rmSync(record.worktree, { recursive: true, force: true });
    writeRunAtomic(identifier, { ...record, state: "failed", error: msg, updatedAt: new Date().toISOString() });
    await addComment(`Dispatch could not finish starting work on this issue:\n\n\`\`\`\n${msg}\n\`\`\`\n\nIt was left in its current state. Dispatch it again once the cause is fixed.`);
  }
}

function spawnMaterializer(identifier) {
  const outLog = join(TMP, `dispatch-materialize-${slugOf(identifier)}.log`);
  const fd = openSync(outLog, "a");
  const child = spawn(process.execPath, [THIS_FILE, "--internal-materialize", identifier], {
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  child.unref();
  closeSync(fd);
}

// --- public: dispatchIssue / dispatchTask -------------------------------------

export function dispatchIssue({ identifier, reason, max, conversationId, plan, caller } = {}) {
  if (!identifier) throw new Error("dispatchIssue: identifier is required");
  const reservation = runLocked({ identifier, reason, max, kind: "issue", conversationId, plan, caller });
  spawnMaterializer(identifier);
  return { identifier: reservation.identifier, branch: reservation.branch, worktree: reservation.worktree, runId: reservation.runId };
}

// Work that has no issue behind it, which is most of what gets asked out loud: a repo this
// tenant offers, a sentence describing the job, and the same worktree plus headless worker an issue run
// gets. It shares the lock, the cap and the state directory with dispatchIssue on purpose:
// the cap exists because this box has eight cores, and a second entrance that counted its own
// runs separately would be a cap of four wearing the name of two.
//
// The identifier is synthetic and unique, so it can never collide with a Linear one and the
// duplicate check keeps meaning what it means. Consent here is the request itself: nobody
// spawns one of these without being asked, and the worker's prompt forbids it from merging.
export function dispatchTask({ repo, task, reason, max, conversationId, plan, caller } = {}) {
  if (!repo) throw new Error("dispatchTask: repo is required");
  if (!task || !String(task).trim()) throw new Error("dispatchTask: task is required");
  const identifier = `task-${randomUUID().slice(0, 8)}`;
  const reservation = runLocked({ identifier, reason, max, kind: "task", repo, task, conversationId, plan, caller });
  spawnMaterializer(identifier);
  return {
    identifier: reservation.identifier,
    repo,
    branch: reservation.branch,
    worktree: reservation.worktree,
    runId: reservation.runId,
  };
}

// A question that wants several sources read in full and a written answer with them: given to a coding agent that searches and
// fetches with its own tools, with no repository and no pull request, in a scratch directory it alone writes in. The same lock,
// the same cap of live runs, the same state directory, the same reaper and the same chat card as the other two entrances; its
// final message is the report. Consent is the request itself, as for `dispatchTask`: the agent's permission policy
// (`classifyResearchToolCall`) lets it read the web and write in its scratch directory and nothing else.
export function dispatchResearch({ question, context, reason, max, conversationId, caller } = {}) {
  if (!question || !String(question).trim()) throw new Error("dispatchResearch: question is required");
  const identifier = `research-${randomUUID().slice(0, 8)}`;
  const reservation = runLocked({ identifier, reason, max, kind: "research", question, context, conversationId, caller });
  spawnMaterializer(identifier);
  return { identifier: reservation.identifier, scratch: reservation.worktree, runId: reservation.runId };
}

/**
 * The conversation a run belongs to, for anything that wants to post into it: the worker's
 * `tell_owner`, the end-of-run announcement, a future relay. One reader rather than each
 * caller opening the record, so the fallback (null, meaning "wherever he is looking now")
 * is decided in one place.
 */
export function chatTargetOf(identifier) {
  return readRun(identifier)?.conversationId ?? null;
}

/** Puts an artifact the run published on the run's own record (LOR-731), which is where the head's card for the run reads it. Never throws past a missing run. */
export function noteRunArtifact(identifier, { slug, title }) {
  const record = readRun(identifier);
  if (!record) return false;
  const kept = (record.artifacts ?? []).filter((a) => a.slug !== slug);
  writeRunAtomic(identifier, { ...record, artifacts: [...kept, { slug, title: String(title ?? slug).slice(0, 120), at: new Date().toISOString() }].slice(-20) });
  return true;
}

/** The answers a worker's questions offer the person (a permission, and the agent configuration a push would publish), in the tenant's language. */
export function workerGateLabels() {
  const s = chatStrings(tenant().locale.default).escalation;
  return { allow: s.workerGateAllow, deny: s.workerGateDeny, pushAnyway: s.workerConfigPushAnyway, dropChanges: s.workerConfigDrop };
}

/**
 * The user a run is stamped with (LOR-637), or null for a run that has none (the owner's). What a run does on its own behalf (a push, a gate, a chat line) goes
 * to this user and nobody else.
 */
export function runUserOf(identifier) {
  return readRun(identifier)?.userId ?? null;
}

/** Whether `caller` owns the run `identifier` (false for a run that does not exist). The escalation service asks it before it touches a gate. */
export function callerOwnsRun(identifier, caller) {
  return readRun(identifier, caller) !== null;
}

// The two writes a worker makes on its own card (LOR-608), through the tracker
// and the run's own record: identity is the run, so a worker cannot touch another issue, and an
// ad-hoc task has no card to touch. Never throw past a missing issue: they answer `{ ok }`.
function issueRunOf(identifier) {
  const record = readRun(identifier);
  if (!record) throw new Error(`no assignment recorded for ${identifier}`);
  if ((record.kind ?? "issue") !== "issue") throw new Error(`${identifier} is an assignment without a Linear issue`);
  return record;
}

export async function setRunIssueStatus(identifier, status) {
  issueRunOf(identifier);
  if (!status || !String(status).trim()) throw new Error("a status needs a name, e.g. In Review");
  return (await runner().setIssueStatus({ identifier, status: String(status).trim() }));
}

export async function commentOnRunIssue(identifier, body) {
  issueRunOf(identifier);
  if (!body || !String(body).trim()) throw new Error("a comment needs a body");
  return (await runner().addIssueComment({ identifier, body: String(body) }));
}

// --- Linear label / project / milestone resolution (createIssue) ------------
// Read fresh on every call rather than hardcoded: this workspace's `type` group, `repo` group
// and `area:*` family all change as work gets added (verified 2026-09-22 against the live
// personal workspace: `type` has ten members and none of them is "bug"), exactly why the
// corpus's own `agent-linear-audit.mjs` reads the same three collections live instead of
// keeping a copy that would drift.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The team new issues are filed in is the tenant's `dispatch.linearTeamId`.

// `issueCreate`'s `priority` is a plain int, not an enum (0 none, 1 Urgent, 2 High, 3 Medium,
// 4 Low; linear.app/developers/filtering). Medium is what a caller gets by naming nothing,
// matching what filing an issue by hand in Linear's own UI defaults to.
const PRIORITY = { none: 0, urgent: 1, high: 2, medium: 3, low: 4 };

// Every issue this tool files belongs to the assistant's OWN backlog (LOR-454: it exists to
// grow the assistant's own product tracker from chat, not an arbitrary repo's), so the project/
// milestone default and the repo label below come from the tenant's `dispatch.linearInitiative`
// and `dispatch.linearRepoLabel`, regardless of which repo the resulting work actually touches.
const assistantInitiative = () => settings().linearInitiative;
const assistantRepoLabel = () => settings().linearRepoLabel;

/** Resolves `type`, each entry of `areas` and the fixed `assistant` repo label to their ids in
 * one read, throwing with the live option list on any miss rather than filing an issue with a
 * label that silently failed to attach. */
async function resolveIssueLabels(type, areas) {
  const data = await linearGraphql(`{ issueLabels(first:250){ nodes{ id name parent{ name } } } }`, {});
  const nodes = data.issueLabels.nodes;
  const byName = new Map(nodes.map((l) => [l.name, l]));
  const childOf = (name, group) => byName.get(name)?.parent?.name === group;

  if (!childOf(type, "type")) {
    const options = nodes.filter((l) => l.parent?.name === "type").map((l) => l.name).sort().join(", ");
    throw new Error(`createIssue: type "${type}" is not one of Linear's "type" label group (have: ${options})`);
  }
  const areaIds = areas.map((a) => {
    const label = byName.get(a);
    if (!label || !a.startsWith("area:")) throw new Error(`createIssue: area "${a}" is not an existing "area:*" label`);
    return label.id;
  });
  if (!childOf(assistantRepoLabel(), "repo")) {
    throw new Error(`createIssue: the "${assistantRepoLabel()}" repo label is missing from Linear's "repo" label group`);
  }
  return { typeId: byName.get(type).id, areaIds, repoId: byName.get(assistantRepoLabel()).id };
}

// An explicit `project`/`milestone` argument is trusted as given, id or exact name, the same
// as `save_issue` trusts one; only the auto-resolved default below has to prove itself.
async function resolveProjectRef(ref) {
  if (UUID_RE.test(ref)) return ref;
  const data = await linearGraphql(`query($n:String!){ projects(filter:{ name:{ eqIgnoreCase:$n } }, first:5){ nodes{ id name } } }`, { n: ref });
  const match = data.projects.nodes[0];
  if (!match) throw new Error(`createIssue: no project named "${ref}"`);
  return match.id;
}

async function resolveMilestoneRef(projectId, ref) {
  if (UUID_RE.test(ref)) return ref;
  const data = await linearGraphql(
    `query($id:String!){ project(id:$id){ projectMilestones(first:50){ nodes{ id name } } } }`,
    { id: projectId },
  );
  const match = data.project.projectMilestones.nodes.find((m) => m.name.toLowerCase() === String(ref).toLowerCase());
  if (!match) throw new Error(`createIssue: no milestone named "${ref}" on this project`);
  return match.id;
}

/** The "currently open release" for the `assistant` initiative: skill://filing-linear-issues's
 * project-is-a-release rule expects exactly one open at a time, `backlog`, `planned` or
 * `started` (never `completed`/`canceled`/`paused`). When that is not true -- none open, or
 * more than one -- this throws rather than guess: an unresolved project is exactly the defect
 * this tool exists to make impossible, not one to leave for `agent-linear-audit.mjs` to find. */
async function resolveOpenProjectId(project) {
  if (project) return resolveProjectRef(project);
  if (!assistantInitiative()) throw new Error("createIssue: pass project explicitly: this tenant names no Linear initiative to default it from (dispatch.linearInitiative)");
  const OPEN = new Set(["backlog", "planned", "started"]);
  const data = await linearGraphql(
    `query($name:String!){ initiatives(filter:{ name:{ eq:$name } }, first:5){ nodes{
      projects(first:50){ nodes{ id name state } } } } }`,
    { name: assistantInitiative() },
  );
  const initiative = data.initiatives.nodes[0];
  if (!initiative) throw new Error(`createIssue: no "${assistantInitiative()}" initiative found; pass project explicitly`);
  const open = initiative.projects.nodes.filter((p) => OPEN.has(p.state));
  if (open.length !== 1) {
    const names = open.map((p) => p.name).join(", ") || "none";
    throw new Error(
      `createIssue: cannot resolve the currently open release project under "${assistantInitiative()}" ` +
      `(${open.length} open: ${names}); pass project explicitly`,
    );
  }
  return open[0].id;
}

/** Linear computes "next" itself: the earliest unstarted-or-overdue milestone by sort order,
 * the native equivalent of "currently active" for a milestone type with no in-progress state
 * of its own (`ProjectMilestoneStatus`: unstarted, next, overdue, done; verified 2026-09-22). */
async function resolveOpenMilestoneId(projectId, milestone) {
  if (milestone) return resolveMilestoneRef(projectId, milestone);
  const data = await linearGraphql(
    `query($id:String!){ project(id:$id){ projectMilestones(first:50){ nodes{ id name status } } } }`,
    { id: projectId },
  );
  const nodes = data.project.projectMilestones.nodes;
  const active = nodes.filter((m) => m.status === "next" || m.status === "overdue");
  if (active.length !== 1) {
    const seen = nodes.map((m) => `${m.name}:${m.status}`).join(", ") || "none";
    throw new Error(
      `createIssue: cannot resolve the currently active milestone on this project (${active.length} candidates: ${seen}); pass milestone explicitly`,
    );
  }
  return active[0].id;
}

// --- public: createIssue ------------------------------------------------------
// LOR-454: the gap `dispatch_issue` left is creation, not dispatch -- it can only start a
// worker on an issue that already exists. This is the tool that lets the assistant file that
// issue itself instead of falling back to the raw Linear MCP server's `save_issue`, which
// accepts an issue missing a project, a milestone or a priority; this one refuses to.
//
// `startNow` reuses `dispatchIssue` verbatim (same flock-guarded cap, same conversationId
// capture) rather than duplicating any part of the reservation path: the new issue is just
// another identifier to it.
export async function createIssue({
  repo, title, body, type, area, project, milestone, priority, startNow = false, conversationId, reason, caller,
} = {}) {
  if (!repo) throw new Error("createIssue: repo is required");
  if (!title || !String(title).trim()) throw new Error("createIssue: title is required");
  if (!body || !String(body).trim()) throw new Error("createIssue: body is required");
  if (!type) throw new Error("createIssue: type is required");
  const areas = Array.isArray(area) ? area : area ? [area] : [];
  if (!areas.length) throw new Error("createIssue: area is required (one or more area:* labels)");
  await resolveRepo(repo, caller); // proves `repo` is one this tenant offers, same rule dispatch_repo_task enforces.
  if (!settings().linearTeamId) throw new Error("createIssue: this tenant has no Linear team configured (dispatch.linearTeamId)");
  if (!assistantRepoLabel()) throw new Error("createIssue: this tenant has no Linear repo label configured (dispatch.linearRepoLabel)");
  let priorityValue = PRIORITY.medium;
  if (priority != null) {
    const key = String(priority).toLowerCase();
    if (!(key in PRIORITY)) throw new Error(`createIssue: unknown priority "${priority}" (want one of ${Object.keys(PRIORITY).join(", ")})`);
    priorityValue = PRIORITY[key];
  }

  const labels = await resolveIssueLabels(type, areas);
  const projectId = await resolveOpenProjectId(project);
  const milestoneId = await resolveOpenMilestoneId(projectId, milestone);

  const labelIds = [labels.typeId, ...labels.areaIds, labels.repoId];

  const created = await linearGraphql(
    `mutation($input: IssueCreateInput!){ issueCreate(input:$input){ success issue{ id identifier url } } }`,
    { input: {
      teamId: settings().linearTeamId,
      title: String(title).trim(),
      description: String(body).trim(),
      priority: priorityValue,
      projectId,
      projectMilestoneId: milestoneId,
      labelIds,
    } },
  );
  if (!created.issueCreate.success) throw new Error(`createIssue: Linear refused to create "${title}"`);
  const issue = created.issueCreate.issue;

  // Same thread convention every other dispatch surface uses (LOR-336): store the calling
  // conversation on the issue so a later resume (or startNow, right below) lands in it.
  await syncIssueThread(issue.identifier, conversationId);

  const started = startAfterCreate(startNow, () => dispatchIssue({ identifier: issue.identifier, reason, conversationId, caller }));

  return { identifier: issue.identifier, url: issue.url, projectId, milestoneId, priority: priorityValue, ...started };
}

// --- CLI entrypoint: internal modes plus a small `list-runs` convenience -----

if (process.argv[1] === THIS_FILE) {
  const mode = process.argv[2];
  if (mode === "--internal-reserve") {
    try {
      const result = await internalReserve(JSON.parse(process.argv[3]));
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (e) {
      process.stderr.write(`${String(e.message || e)}\n`);
      process.exit(1);
    }
  } else if (mode === "--internal-materialize") {
    const identifier = process.argv[3];
    internalMaterialize(identifier)
      .then(() => process.exit(0))
      .catch((e) => { log(`FATAL materialize ${identifier}: ${String(e.message || e)}`); process.exit(1); });
  } else if (mode === "--internal-finish") {
    // Run by the worker's supervisor the moment the run ends. Three jobs: an ad-hoc task has no PR
    // and no issue to watch, so its end is the only honest end-of-run signal, and a Linear run
    // that did NOT end on its own (it failed, was cancelled, was not signed in) is marked failed
    // so it stops holding a slot nothing is working on; a Linear run that did is closed by
    // reapFinished after a merged PR. The third (LOR-325) is what turns "reaped by the next hourly
    // cron" into "reaped now": handed off to a short-lived, detached follow-up rather than done
    // inline here.
    const identifier = process.argv[3];
    const exitCode = Number(process.argv[4] ?? 0);
    const cur = readRun(identifier);
    // One instant for the record and for the note: the panel measures `finishedAt - startedAt`, so the note does too.
    const endedAt = new Date().toISOString();
    if (cur) {
      const usage = endedUsage(cur.eventsFile ?? eventsPathOf(identifier));
      const ending = (cur.kind ?? "issue") !== "issue" || exitCode !== 0;
      if (ending || usage) {
        writeRunAtomic(identifier, {
          ...cur,
          ...(ending ? { state: exitCode === 0 ? "finished" : "failed", exitCode, finishedAt: endedAt } : {}),
          // What the agent reported using, on the record too (LOR-710): the head's list and the ledger read it from here.
          ...(usage ? { usage } : {}),
          updatedAt: endedAt,
        });
      }
      log(`FINISHED ${identifier} exit=${exitCode}`);
      revokeRunTokens(identifier);

      // Then tell him, in the chat, where he already is. Without this the end of a run is
      // silent until he asks (measured 2026-09-12: the assistant does not exist between
      // turns, so "I will tell you when it is done" was a lie), and a note nobody reads is
      // the same as no note. Quiet on failure: the run is over either way, and a chat that
      // is down must not turn a finished run into a failed one.
      const { sayQuietly } = await import(pathToFileURL(LIBRECHAT_SAY).href);
      const strings = chatStrings(tenant().locale.default);
      const outcome = exitCode === 0 ? strings.outcomeFinished : strings.outcomeFailed(exitCode);
      /** `startedAt` and not `createdAt`: the record has never had the latter, and reading a
       * field that is always undefined silently drops the duration from every announcement. */
      const started = cur.startedAt ? Date.parse(cur.startedAt) : null;
      const elapsed = started ? formatElapsed(Date.parse(endedAt) - started) : null;
      // A research run's question goes in whole: the notice excerpts it itself (`finish-notice.mjs`), marked where it is cut.
      const subject = (cur.kind ?? "issue") === "task"
        ? `${cur.repoName ?? "repo"}: ${clipReadable(String(cur.task ?? "").trim(), 60)}`
        : cur.kind === "research"
          ? String(cur.researchQuestion ?? "").trim()
          : clipReadable(String(cur.title ?? "").trim(), 70);
      let report = "";
      let failure = "";
      try {
        const out = runOutput(identifier, { tail: 4 });
        report = String(out.report ?? "").trim();
        // A run that ended on something other than its own answer says why (not signed in, the
        // agent kept dying): that is what he needs to act on, ahead of whatever it last said.
        failure = exitCode === 0 ? "" : String(out.error ?? "").trim();
      } catch {
        report = "";
      }
      // LOR-460: `report` is the worker's own free-text final answer, never seen by a model,
      // so it defaults to English regardless of the tenant's language. Best-effort only: any
      // A thrown error keeps the original English `report`,
      // matching this handler's own quiet-on-chat-failure philosophy around `sayQuietly`
      // below, nothing here may ever throw out of a run's own finish.
      if (report) {
        try {
          const translated = await modelGatewayFor(tenant()).translate({ text: report, targetLocale: tenant().locale.default });
          if (typeof translated?.text === "string") report = translated.text;
        } catch {
          // report stays the original English text
        }
      }
      const notice = finishNotice({ strings, kind: cur.kind ?? "issue", identifier, exitCode, outcome, elapsed, subject, failure, report });
      /** Back into the thread the run was asked for in, not into whichever one is newest
       * when it ends: an hour of other conversations can pass while a worker runs, and the
       * outcome belongs next to the request (LOR-336). Null for a run started outside the chat: the
       * head then keeps the note in the tasks panel and never writes it into another thread (LOR-671). */
      const said = await sayQuietly({ text: notice.text, ...(notice.preview ? { preview: notice.preview } : {}), from: identifier, run: identifier, conversationId: cur.conversationId ?? null, userId: cur.userId ?? null });
      if (!said.ok) log(`CHAT ANNOUNCE FAILED ${identifier}: ${said.error}`);

      // Kick the same cleanup the hourly cron runs, right on this transition (LOR-325).
      // If this run is not actually eligible (unpushed commits, issue not yet Done, PR not
      // yet merged), reapNow leaves it exactly as reapFinished/reapTasks already would from
      // the cron path, for that pass to reconsider later; this never re-decides anything.
      spawn(process.execPath, [REAP_FILE, "--reap-now", identifier], { detached: true, cwd: HOME, stdio: "ignore" }).unref();
    }
  } else if (mode === "list-runs") {
    process.stdout.write(`${JSON.stringify(listRuns(), null, 2)}\n`);
  } else if (mode === "run-output") {
    process.stdout.write(`${JSON.stringify(runOutput(process.argv[3], { tail: Number(process.argv[4]) || 120 }), null, 2)}\n`);
  } else if (mode === "task") {
    // `dispatch.mjs task <repo> <description>` exists so the path can be exercised from a
    // shell without going through the MCP server, which is how it gets proved.
    try {
      const rest = process.argv.slice(3);
      process.stdout.write(`${JSON.stringify(dispatchTask({ repo: rest[0], task: rest.slice(1).join(" ") }), null, 2)}\n`);
    } catch (e) {
      process.stderr.write(`${String(e.message || e)}\n`);
      process.exit(1);
    }
  } else if (mode === "research") {
    // `dispatch.mjs research <question>`: the same proof path as `task`, for a research run.
    try {
      process.stdout.write(`${JSON.stringify(dispatchResearch({ question: process.argv.slice(3).join(" ") }), null, 2)}\n`);
    } catch (e) {
      process.stderr.write(`${String(e.message || e)}\n`);
      process.exit(1);
    }
  } else if (mode) {
    process.stderr.write(`unknown dispatch.mjs mode: ${mode}\n`);
    process.exit(2);
  } else {
    process.stderr.write("dispatch.mjs is a module (dispatchIssue, dispatchTask, listRuns, runOutput); use the dispatch MCP server.\n");
    process.exit(2);
  }
}
