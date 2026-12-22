// What a run's omp is started with: a home of its own, a generated `--config` overlay, the quiet flags and an environment that holds only what is listed here. Nothing of the
// machine's `~/.omp` is read, and no variable of the runner's own process reaches omp. The process starts in an empty directory of the run and is told the worktree with
// `--cwd`: omp loads the `.env` of the directory it starts in into its own environment, and a repository's must not set what omp runs with.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UNUSED_MODEL_PROVIDERS } from "./policy.mjs";

/**
 * The settings every run gets whatever it does: no self-update, no update or usage polling, no telemetry, no request of omp's own beside the turns. JSON is YAML, so the
 * overlay is written as JSON. omp replaces a value it does not accept with its default without a word, which is why `run.mjs` reads every setting of the overlay back and
 * refuses to start the run when one differs.
 */
export const QUIET_SETTINGS = Object.freeze({
  disabledProviders: UNUSED_MODEL_PROVIDERS,
  update: { auto: false },
  startup: { checkUpdate: false },
  marketplace: { autoUpdate: "off" },
  telemetry: { otlpExportEnabled: false },
  dev: { autoqa: false },
  usage: { refreshInterval: "off" },
  providers: { cacheWarming: "off" },
  power: { sleepPrevention: "off" },
  advisor: { enabled: false },
});

export const QUIET_FLAGS = Object.freeze(["--no-title", "--offline", "--no-spotlight", "--no-judge"]);

const QUIET_ENV = Object.freeze({
  OMP_SKIP_SETUP: "1",
  PI_NO_TITLE: "1",
  PI_AUTO_QA: "0",
  OTEL_SDK_DISABLED: "true",
  // Looking for AWS credentials, omp otherwise asks the machine's metadata address for a role: a run has the accounts it is given and no other.
  AWS_EC2_METADATA_DISABLED: "true",
  // Where `omp update` would look: nowhere.
  PI_BUILD_URL: "http://127.0.0.1:9",
  // Set, omp does not ask the npm registry for the newest Codex client version at start.
  PI_AI_CODEX_CLIENT_VERSION: "0.179.0",
});

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
/** `over` on top of `under`: records merge, everything else is replaced. */
export const mergeSettings = (under, over) => Object.fromEntries([...Object.entries(under), ...Object.entries(over).map(([key, value]) => [key, isRecord(value) && isRecord(under[key]) ? mergeSettings(under[key], value) : value])]);

/**
 * Writes the run's files under `runDir` and returns how to start omp: `{ command, args, env, cwd, worktree, home, sessionDir, overlay, settings }`.
 *
 *   binary      the pinned omp, by absolute path (never a name on PATH)
 *   runDir      the run's own directory: home, overlay and sessions live in it, and a relaunch with the same directory finds them
 *   worktree    the checkout the agent works in
 *   model       `provider/model`, with `modelsYml` defining the provider
 *   maxCostUsd  the spend ceiling of the run
 *   nativesDir  where omp unpacks its native addon (166 MB), shared by the runs of a machine
 *   env         what the run is given beyond the quiet set: the model credential's variable, a proxy
 *   settings    more settings for the overlay, over the quiet ones
 *   appendSystemPrompt   text for the end of omp's system prompt, of two lines or more
 */
export function launchSpec({ binary, runDir, worktree, model, modelsYml, maxCostUsd, nativesDir, env = {}, settings = {}, appendSystemPrompt = "", args = [] }) {
  // omp reads a value without a line break as the path of a file, and expands the imports of that file.
  if (appendSystemPrompt && !appendSystemPrompt.includes("\n")) throw new Error("the appended system prompt is one line, which omp would read as a path");
  const home = join(runDir, "home");
  const agentDir = join(home, ".omp", "agent");
  const sessionDir = join(runDir, "sessions");
  const cwd = join(runDir, "launch");
  for (const dir of [agentDir, sessionDir, cwd]) mkdirSync(dir, { recursive: true });
  if (modelsYml) writeFileSync(join(agentDir, "models.yml"), modelsYml, { mode: 0o600 });
  const overlay = join(runDir, "overlay.yml");
  const effective = mergeSettings(QUIET_SETTINGS, settings);
  writeFileSync(overlay, `${JSON.stringify(effective, null, 2)}\n`);
  return {
    command: binary,
    args: [
      "--mode", "rpc", "--no-ui", ...QUIET_FLAGS,
      // omp reads no `AGENTS.md` or `CLAUDE.md` itself: it would expand their `@path` imports, wherever they lead. A run is handed their text (`run.mjs`).
      "--no-context-files",
      ...(appendSystemPrompt ? ["--append-system-prompt", appendSystemPrompt] : []),
      "--cwd", worktree,
      "--model", model,
      ...(maxCostUsd === undefined ? [] : ["--max-cost", String(maxCostUsd)]),
      "--session-dir", sessionDir,
      "--config", overlay,
      ...args,
    ],
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      ...QUIET_ENV,
      ...(nativesDir ? { PI_NATIVES_DIR: nativesDir } : {}),
      ...env,
    },
    cwd,
    worktree,
    home,
    sessionDir,
    overlay,
    settings: effective,
  };
}
