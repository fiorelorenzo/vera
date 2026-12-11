// What a run's agent container is given to read beside its worktree: the omp configuration the run stages for it (`stageOmpContainerDir`, built by `omp-config.mjs` from the tenant's settings) and the
// remotes of its repository (`remoteUrlsOf`). The container itself, its mounts and its confinement are `agent-container.mjs`.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { removeStaged } from "./worker-skills.mjs";
import { runSlug } from "./agent-container.mjs";

/**
 * The omp configuration of a run in a container of its own (LOR-795, LOR-1125): a directory `dispatch-<run slug>.omp-agent` in the stage directory
 * holding the run's `mcp.json` (its MCP servers, `omp-mcp.mjs`), its `models.yml` (the ChatGPT plan's provider) and one `config.yml`, which is `config` (`ompConfigOf`, built from the tenant's
 * `dispatch.agent` settings and what the run alone knows) and nothing of the box's. The container mounts that directory read-only, at the same path, and omp is started with `--config <dir>/config.yml`, an overlay over its own
 * agent directory (which is the container's, writable, empty: omp keeps its sessions and caches there), after the files it holds that omp reads from its agent directory itself
 * (`mcp.json`, `models.yml`) are linked into it (`harnesses.mjs`). The directory is this run's alone: the agents' docker guard lets a container mount only the one whose slug is its own name's (`checkAgentCreate`).
 * @param {{ stageDir: string, identifier: string, config?: Record<string, unknown> | null, models?: string | null, mcp?: string }} run - `config` is written when it holds anything; `models` and `mcp` are the files' text.
 * @returns {{ dir: string, config: string | null, models: string | null, mcp: string | null }} the caller removes `dir` when the run ends.
 */
export function stageOmpContainerDir({ stageDir, identifier, config = null, models = null, mcp = "" }) {
  const hasConfig = config !== null && Object.keys(config).length > 0;
  if (!hasConfig && !models && !mcp) throw new Error("stageOmpContainerDir: a run with no configuration, no models file and no MCP servers has no use for an omp directory of its own");
  const dir = join(stageDir, `dispatch-${runSlug(identifier)}.omp-agent`);
  removeStaged(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The container's agent user is not the owner of the file (a bind of the daemon's), so it is readable by everyone and writable by nobody: the token is the run's own and ends with it.
  let configFile = null;
  if (hasConfig) {
    configFile = join(dir, "config.yml");
    writeFileSync(configFile, stringifyYaml(config), { mode: 0o444 });
  }
  let modelsFile = null;
  if (models) {
    modelsFile = join(dir, "models.yml");
    writeFileSync(modelsFile, models, { mode: 0o444 });
  }
  let mcpFile = null;
  if (mcp) {
    mcpFile = join(dir, "mcp.json");
    writeFileSync(mcpFile, mcp, { mode: 0o444 });
  }
  chmodSync(dir, 0o555);
  return { dir, config: configFile, models: modelsFile, mcp: mcpFile };
}

/** The URLs of the remotes a repository's own configuration names (`remote.<name>.url` and `pushurl`), read from its `config` file without running anything the file names. */
export function remoteUrlsOf(commonDir, run = execFileSync) {
  try {
    const out = run("git", ["config", "--file", join(commonDir, "config"), "--get-regexp", "^remote\\..*\\.(push)?url$"], { encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "pipe", "ignore"] });
    return String(out).split("\n").map((line) => line.replace(/^\S+\s+/, "").trim()).filter(Boolean);
  } catch {
    return [];
  }
}
