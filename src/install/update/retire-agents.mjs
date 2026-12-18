// What an update does about the coding agents' services the product no longer runs (`dispatch`, its worktree reaper `reap`, the agents guard `docker-guard-agents` and the probe `agents-probe`,
// the networks `vera-agents` and `vera-agent-runs`, and the sockets left in the agents' socket directory). Compose does not remove a container its file no longer names, so the release that
// stops running them has to: this is that step (`plan.mjs`, `retire-agents`).
//
// It is made to be run by every update and to change nothing when there is nothing left of them: it asks the engine for what is there and acts on what it finds, so the second update, an
// installation that never ran them and one that is already clean each run no `rm`. Only when the dispatch container is still there does it wait for a working run (a bounded wait: a run is a
// person's work, but the service that would finish it is going), and what a run left on disk (`<svc home>/.local/state/agent-pickup`: records, transcripts, worktrees) is not touched.
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The compose services removed, in the order the engine is asked (the service first, then what it shared a namespace with, then the guard its calls went through). */
export const RETIRED_CONTAINER_SERVICES = Object.freeze(["reap", "dispatch", "agents-probe", "docker-guard-agents"]);
/** The networks removed, by their fixed names. */
export const RETIRED_NETWORKS = Object.freeze(["vera-agents", "vera-agent-runs"]);
/** What listened in the agents' socket directory: dispatch's run channel and model relay, and the memory gate's old run-token listener (the gate of this release no longer makes it). */
export const RETIRED_SOCKETS = Object.freeze(["run.sock", "relay.sock", "memory.sock"]);

const LIVE_STATES = new Set(["starting", "running"]);
const STARTING_TTL_MS = 10 * 60 * 1000;

/**
 * The coding-agent runs working right now, read from the run records the dispatch service kept in the services' home (`<svc home>/.local/state/agent-pickup/runs/<slug>.json`), by the rules
 * dispatch counted a live run by: a record that says `starting` or `running`, that is not a dry run, whose worktree still exists once it is running, and that did not sit in `starting` for
 * ten minutes (its child died).
 *
 * @returns {{ identifier: string, state: string }[]}
 */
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

/**
 * @param {Object} deps
 * @param {(args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} deps.docker - the engine's CLI; every call is judged here, none is trusted to throw.
 * @param {string} deps.project - the compose project's name (`vera`).
 * @param {string} deps.svcHome - the services' home, where the run records are.
 * @param {string} deps.socketsDir - the agents' socket directory (`<root>/run/sockets/agents`).
 * @param {number} deps.waitSeconds - the longest the wait for a working run lasts.
 * @param {(line: string) => void} deps.say
 * @param {(ms: number) => Promise<void>} deps.sleep
 * @param {() => number} deps.now
 * @param {(working: number) => void} [deps.progress] - told how many runs are working, so the status the Settings area reads says it.
 * @returns {Promise<{ found: boolean, waited: boolean, cutShort: number, containers: string[], networks: string[], sockets: string[], failed: string[] }>}
 */
export async function retireAgents({ docker, project, svcHome, socketsDir, waitSeconds, say, sleep, now, progress = () => {} }) {
  const out = { found: false, waited: false, cutShort: 0, containers: [], networks: [], sockets: [], failed: [] };
  const ask = async (args) => {
    const r = await docker(args);
    return r.code === 0 ? r.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : null;
  };
  // The containers compose made for the four services (the filter's repeated key is an "or", the other key an "and"), and whatever else sits on the two networks: a run's agent, its sidecar.
  const serviceFilters = RETIRED_CONTAINER_SERVICES.flatMap((name) => ["--filter", `label=com.docker.compose.service=${name}`]);
  const named = (await ask(["ps", "-a", "--format", "{{.ID}} {{.Names}} {{.Label \"com.docker.compose.service\"}}", "--filter", `label=com.docker.compose.project=${project}`, ...serviceFilters])) ?? [];
  // id -> { name, service }: a container found by its network alone has no service.
  const ids = new Map(named.map((line) => line.split(/\s+/)).map(([id, name, service]) => [id, { name, service }]));
  const networks = ((await ask(["network", "ls", "--format", "{{.Name}}"])) ?? []).filter((name) => RETIRED_NETWORKS.includes(name));
  if (networks.length) {
    for (const id of (await ask(["ps", "-aq", ...networks.flatMap((name) => ["--filter", `network=${name}`])])) ?? []) if (!ids.has(id)) ids.set(id, { name: id, service: "" });
  }
  const files = RETIRED_SOCKETS.filter((name) => existsSync(join(socketsDir, name)));

  out.found = ids.size > 0 || networks.length > 0 || files.length > 0;
  if (!out.found) return out;

  // A run is working only where the service that supervises it is: a stale record on an installation whose containers are gone is not waited for.
  if ([...ids.values()].some((c) => c.service === "dispatch")) {
    const deadline = now() + waitSeconds * 1000;
    for (let round = 0; ; round++) {
      const working = liveRuns(svcHome, { now: now() });
      progress(working.length);
      if (working.length === 0) break;
      out.waited = true;
      if (now() >= deadline) {
        out.cutShort = working.length;
        say(`${working.length} coding agent run(s) are still working after ${waitSeconds} s: they end with the service (their records stay under ${join(svcHome, ".local/state/agent-pickup")})`);
        break;
      }
      if (round % 12 === 0) say(`${working.length} coding agent run(s) are working: the agents' services are removed when they end (or in ${Math.round((deadline - now()) / 1000)} s)`);
      await sleep(5000);
    }
    progress(0);
  }

  // Removing a container the engine already lost is not a failure: what is not there is what was asked for.
  if (ids.size) {
    const r = await docker(["rm", "-f", ...ids.keys()]);
    if (r.code === 0) out.containers.push(...[...ids.values()].map((c) => c.name));
    else out.failed.push(`containers (${(r.stderr || r.stdout).trim().split("\n").pop()})`);
  }
  for (const name of networks) {
    const r = await docker(["network", "rm", name]);
    if (r.code === 0) out.networks.push(name);
    else out.failed.push(`network ${name} (${(r.stderr || r.stdout).trim().split("\n").pop()})`);
  }
  for (const name of files) {
    try {
      rmSync(join(socketsDir, name), { force: true });
      out.sockets.push(name);
    } catch (err) {
      out.failed.push(`${name} (${err.code ?? err.message})`);
    }
  }
  // The directory itself stays, empty: the Settings service still mounts it and `veractl up` still makes it, and a directory removed here would be made again by the engine as root's.
  say(`the coding agents' services are retired: containers ${out.containers.join(", ") || "none"}; networks ${out.networks.join(", ") || "none"}; sockets ${out.sockets.join(", ") || "none"}`);
  if (out.failed.length) say(`could not remove ${out.failed.join("; ")}: the next update tries again`);
  return out;
}
