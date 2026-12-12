// omp, the one coding agent a dispatch run is given (LOR-1111), and how it is started over its RPC protocol (LOR-1115): the command that speaks it on stdio inside the run's container, and
// what to tell the person when it has no account to spend. Nothing here talks to the agent: `worker-supervisor.mjs` wraps what `ompLaunch` returns in `docker run` of the worker image
// (`agent-container.mjs`) and spawns that.
//
// `omp --mode rpc-ui` is the binary of the worker image (it pins it, `deploy/install/Dockerfile`, `docs/servers/dispatch.md`, "Workers over omp's RPC protocol, in plain worktrees"). It has no login: it spends the person's accounts
// of the subscription pool through the agents' relay (`pool-env.mjs`: the relay's origin and the run's token, in the container's environment by name), or the installation's key.
//
// It calls nobody it was not asked to (LOR-1113): see `OMP_QUIET_FLAGS`.
//
// A worker's MCP servers are the run's own and no others (LOR-731): omp's RPC mode has no per-session list of them (ACP's `session/new` had one), so the run is given an `mcp.json` in the agent
// directory it reads (`omp-mcp.mjs`), whose headers name the run's token by environment variable and not by value, and its settings overlay turns the project-level discovery off
// (`mcp.enableProjectConfig: false`, `worker-runner.mjs`).

import { homedir } from "node:os";
import { join } from "node:path";
import { APPROVAL_MODES } from "../tenant/approval.mjs";
import { approvalPin } from "./approval-overlay.mjs";
import { APPROVAL_PIN_ENV } from "./omp-gate-extension.mjs";

/** What a run that was handed no approval asks by: the strictest mode that lets it work, and no list of the person's. */
const DEFAULT_APPROVAL = Object.freeze({ mode: "always-ask", ask: Object.freeze([]), allow: Object.freeze([]), restrictedFolders: Object.freeze([]) });

/** `~` and `$HOME` expanded; everything else untouched. */
export function expandHome(p, home = homedir()) {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

/**
 * @typedef {Object} Launch
 * @property {string} command
 * @property {string[]} args
 * @property {Record<string,string>} env - merged over the supervisor's environment.
 * @property {boolean} [execTmp] - the agent's `/tmp` must be mountable for execution (omp unpacks a native addon there).
 */

/**
 * The flags every worker's omp starts with (LOR-1113): no call home beside the run's own. `--offline` keeps the auxiliary features (the version check, the model catalog refresh,
 * titles, memories, web search) on the active model's provider; `--no-spotlight` and `--no-judge` are the two it covers, named so that the guarantee does not depend on how
 * `--offline` is worded in a later release. Telemetry is off by the environment (nothing in a worker's environment names an `OTEL_` variable, `worker-runner.mjs`), and
 * `update.auto` is never set.
 */
export const OMP_QUIET_FLAGS = Object.freeze(["--offline", "--no-spotlight", "--no-judge"]);

/** `<provider>/<model id>` of the model omp started a session on (its `get_state`), or null when it started none (no account to spend). */
export function sessionModelRef(state) {
  const { provider, id } = state?.model ?? {};
  return typeof provider === "string" && provider && typeof id === "string" && id ? `${provider}/${id}` : null;
}

function planModelOf(ref) {
  if (typeof ref !== "string" || !/^[^\s/-][^\s/]*\/\S+$/.test(ref)) throw new Error("omp is not started in plan mode without the model that plans and implements (settings.planModel, <provider>/<model id>)");
  return ref;
}

/**
 * The command, arguments and environment that start omp over its RPC protocol (`omp --mode rpc-ui`).
 *
 * `--approval-mode` is the person's own (LOR-1120, `src/tenant/approval.mjs`, handed over as `settings.approval`): omp asks by it, and its prompts reach the person through the
 * supervisor. A run with none named is started in `always-ask`, the strictest of the three that let a run work: nothing writes or runs without a yes. Beside it, the guard is the extension
 * `--trusted-extension` loads (`omp-gate-extension.mjs`, staged per run as `settings.ompGate`), which puts every tool call to the supervisor's guards, whatever the mode. `--trusted-extension` loads that file and nothing else (no extension of the worktree's, the box's or a plugin's), and a load failure
 * ends the start, so omp never runs without its gate. A launch with no gate is refused here, not started ungated.
 *
 * `plan` also needs `planModel`, the model omp planned with (`sessionModelRef`).
 *
 * @param {{ ompGate?: string, plan?: boolean, planModel?: string, approval?: { mode: string, ask: readonly string[], allow: readonly string[], restrictedFolders: readonly string[] }, ompModelsFile?: string, ompMcpFile?: string, ompAgentConfig?: string, skills?: { ompConfig?: string } }} [settings]
 * @returns {Launch}
 */
export function ompLaunch(settings = {}) {
  if (!settings.ompGate) throw new Error("omp is not started without its permission gate (settings.ompGate)");
  const approval = settings.approval ?? DEFAULT_APPROVAL;
  if (!APPROVAL_MODES.includes(approval.mode)) throw new Error(`omp is not started in an approval mode it does not know (${String(approval.mode).slice(0, 40)})`);
  // In a container of the compose install the agent directory is the container's own (writable, empty). What the run staged for it (a `models.yml` for a run on the ChatGPT plan of the pool,
  // the `mcp.json` of the run's MCP servers) sits read-only beside its configuration, so it is linked into the agent directory before omp starts (the shell runs nothing else and replaces itself with omp).
  const linked = [settings.ompModelsFile, settings.ompMcpFile].filter(Boolean);
  return {
    ...(linked.length ? { execTmp: true } : {}),
    command: linked.length ? "sh" : "omp",
    // LOR-630: the settings overlay that adds the product's skill trees and the run's MCP and handler settings (worker-skills.mjs, worker-runner.mjs).
    // LOR-795, LOR-1125: a run is also given its own `config.yml`, built from the installation's settings (models by role, thinking, memory, skills) and from what only the run knows, such as the memory gate and the run's token (`omp-config.mjs`, `agent-stage.mjs`, `stageOmpContainerDir`).
    args: [
      ...(linked.length ? ["-c", 'mkdir -p "$HOME/.omp/agent" && while [ "$1" != -- ]; do ln -sf "$1" "$HOME/.omp/agent/$(basename "$1")"; shift; done && shift && exec omp "$@"', "omp-link", ...linked, "--"] : []),
      // `rpc-ui`: omp's tool UI is on, so its `ask` tool is offered and puts its form to the host (`form`), which the task panel answers (LOR-1117). Under `--mode rpc` it has no tool UI and the tool is not offered.
      "--mode", "rpc-ui",
      ...OMP_QUIET_FLAGS,
      "--approval-mode", approval.mode,
      // Plan mode (LOR-1117): omp starts in its read-only plan mode and the plan is held at its `propose` call until the person approves it (`worker-supervisor.mjs`, `reviewPlan`). `--plan-yolo` is omp's one plan
      // mode a host without a terminal has, and it resolves the model that implements the plan before it starts a session (`--plan-yolo-into`, default the `smol` role): `@default` is the `default` role of
      // the configuration and, when the installation names none (the usual case, `omp-config.mjs`), omp fuzzy-matches the literal text against model ids and can land on one the run has no key for, which
      // ended a run at start (omp 19.4.3: "No API key for google-vertex/claude-fable-5-1@default"). What the run plans with is whatever omp picks for it from the accounts it was given, which only omp
      // knows and only once it runs, so the supervisor asks it first (`planModel`, `worker-supervisor.mjs`) and the run is pinned to that model for both the session and the plan's hand-off: it implements with the model that planned.
      ...(settings.plan ? ["--model", planModelOf(settings.planModel), "--plan-yolo", "--plan-yolo-into", settings.planModel] : []),
      "--trusted-extension", settings.ompGate,
      ...(settings.skills?.ompConfig ? ["--config", settings.skills.ompConfig] : []),
      ...(settings.ompAgentConfig ? ["--config", settings.ompAgentConfig] : []),
    ],
    // LOR-1163: the whole of the run's approval, which the gate extension sets as runtime overrides above any file of the repository (`pinApproval`). A value of the container's environment, by name.
    env: { [APPROVAL_PIN_ENV]: JSON.stringify(approvalPin(approval)) },
  };
}

/** A login that is missing, worded for whoever reads the run. */
export const NOT_SIGNED_IN_MESSAGE = "omp has no account to spend for this person. Ask an administrator to give you a Claude or a ChatGPT account under Settings, Models and accounts, then dispatch the run again.";
