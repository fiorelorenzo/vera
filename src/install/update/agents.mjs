// LOR-779: which coding-agent runs are working right now, read from the run records the dispatch service keeps in the services' home
// (`<svc home>/.local/state/agent-pickup/runs/<slug>.json`), with the same rules dispatch counts a live run by (`internalReserve` in src/services/dispatch/dispatch.mjs): a record
// that says `starting` or `running`, that is not a dry run, whose worktree still exists once it is running, and that did not sit in `starting` for ten minutes (its child died).
// An update replaces the services a run lives in only when this says there are none (`plan.mjs`, `AGENT_GROUP`).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const LIVE_STATES = new Set(["starting", "running"]);
const STARTING_TTL_MS = 10 * 60 * 1000;

/** @returns {{ identifier: string, state: string }[]} */
export function liveRuns(svcHome, { now = Date.now() } = {}) {
  const dir = join(svcHome, ".local", "state", "agent-pickup", "runs");
  if (!existsSync(dir)) return [];
  const live = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") || name.endsWith(".events.jsonl")) continue;
    let run;
    try {
      run = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!run || !LIVE_STATES.has(run.state) || run.dryRun) continue;
    if (run.state === "running" && run.worktree && !existsSync(run.worktree)) continue;
    if (run.state === "starting" && now - Date.parse(run.startedAt ?? 0) > STARTING_TTL_MS) continue;
    live.push({ identifier: String(run.identifier ?? name.replace(/\.json$/, "")), state: run.state });
  }
  return live;
}
