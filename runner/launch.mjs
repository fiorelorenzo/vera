// What a run's omp is started with: a home of its own, a generated `--config` overlay, the quiet flags and an environment that holds only what is listed here. Nothing of the
// machine's `~/.omp` is read, and no variable of the runner's own process reaches omp.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Providers whose model catalogs omp fetches with no account at all, and omp's own commercial service: a run uses none of them. */
const UNUSED_PROVIDERS = ["alibaba-coding-plan", "charm-hyper", "commandcode", "kilo", "venice", "zenmux", "stencil"];

/**
 * The settings every run gets whatever it does: no self-update, no update or usage polling, no telemetry, no request of omp's own beside the turns. JSON is YAML, so the
 * overlay is written as JSON. A value that omp does not accept is replaced by its default without a word, which is why a run reads its settings back before the first prompt.
 */
export const QUIET_SETTINGS = Object.freeze({
  disabledProviders: UNUSED_PROVIDERS,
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
  // Where `omp update` would look: nowhere.
  PI_BUILD_URL: "http://127.0.0.1:9",
  // Set, omp does not ask the npm registry for the newest Codex client version at start.
  PI_AI_CODEX_CLIENT_VERSION: "0.179.0",
});

/**
 * Writes the run's files under `runDir` and returns how to start omp: `{ command, args, env, cwd, home, sessionDir }`.
 *
 *   binary      the pinned omp, by absolute path (never a name on PATH)
 *   runDir      the run's own directory: home, overlay and sessions live in it, and a relaunch with the same directory finds them
 *   cwd         the worktree
 *   model       `provider/model`, with `modelsYml` defining the provider
 *   maxCostUsd  the spend ceiling of the run
 *   nativesDir  where omp unpacks its native addon (166 MB), shared by the runs of a machine
 *   env         what the run is given beyond the quiet set: the model credential's variable, a proxy
 *   settings    more settings for the overlay, over the quiet ones
 */
export function launchSpec({ binary, runDir, cwd, model, modelsYml, maxCostUsd, nativesDir, env = {}, settings = {}, args = [] }) {
  const home = join(runDir, "home");
  const agentDir = join(home, ".omp", "agent");
  const sessionDir = join(runDir, "sessions");
  for (const dir of [agentDir, sessionDir]) mkdirSync(dir, { recursive: true });
  if (modelsYml) writeFileSync(join(agentDir, "models.yml"), modelsYml);
  const overlay = join(runDir, "overlay.yml");
  writeFileSync(overlay, `${JSON.stringify({ ...QUIET_SETTINGS, ...settings }, null, 2)}\n`);
  return {
    command: binary,
    args: [
      "--mode", "rpc", "--no-ui", ...QUIET_FLAGS,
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
    home,
    sessionDir,
  };
}
