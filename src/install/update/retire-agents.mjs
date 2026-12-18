// What an update does about the coding agents' services the product no longer runs (`dispatch`, its worktree reaper `reap`, the agents guard `docker-guard-agents` and the probe `agents-probe`,
// the networks `vera-agents` and `vera-agent-runs`, and the sockets left in the agents' socket directory). Compose does not remove a container its file no longer names, so the release that
// stops running them has to: this is that step (`plan.mjs`, `retire-agents`).
//
// It is made to be run by every update and to change nothing when there is nothing left of them: it asks the engine for what is there and acts on what it finds, so the second update, an
// installation that never ran them and one that is already clean each run no `rm`. Only when the dispatch container is still there does it wait for a working run (a bounded wait: a run is a
// person's work, but the service that would finish it is going), and what a run left on disk (`<svc home>/.local/state/agent-pickup`: records, transcripts, worktrees) is not touched.
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { codingDataNotice } from "../coding-data.mjs";

/** The compose services removed, in the order the engine is asked (the service first, then what it shared a namespace with, then the guard its calls went through). */
export const RETIRED_CONTAINER_SERVICES = Object.freeze(["reap", "dispatch", "agents-probe", "docker-guard-agents"]);
/** The networks removed, by their fixed names. */
export const RETIRED_NETWORKS = Object.freeze(["vera-agents", "vera-agent-runs"]);
/** The engine volume the agents guard's socket directory was (compose names it `<project>_docker-guard-agents-socket`). */
export const RETIRED_VOLUME = "docker-guard-agents-socket";
/** The services whose credential copies (`<state>/svc/<service>`) are removed here, after the wait: a running `dispatch` has its copy mounted. */
export const RETIRED_COPIES = Object.freeze(["dispatch", "reap"]);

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
 * @param {string} deps.stateDir - the installation's state directory (`<state>/svc/<service>` holds a service's credential copy).
 * @param {string} deps.socketsDir - the agents' socket directory (`<root>/run/sockets/agents`).
 * @param {number} deps.waitSeconds - the longest the wait for a working run lasts.
 * @param {(line: string) => void} deps.say
 * @param {(ms: number) => Promise<void>} deps.sleep
 * @param {() => number} deps.now
 * @param {(working: number) => void} [deps.progress] - told how many runs are working, so the status the Settings area reads says it.
 * @returns {Promise<{ found: boolean, waited: boolean, cutShort: number, containers: string[], networks: string[], volumes: string[], sockets: string[], copies: string[], failed: string[], by_hand: string[] }>}
 */
export async function retireAgents({ docker, project, svcHome, stateDir, socketsDir, waitSeconds, say, sleep, now, progress = () => {} }) {
  const out = { found: false, waited: false, cutShort: 0, containers: [], networks: [], volumes: [], sockets: [], copies: [], failed: [], by_hand: [] };
  /** The lines the engine answered, or null (said, and noted as a failure: a listing that failed is not "nothing to retire"). */
  const ask = async (what, args) => {
    const r = await docker(args);
    if (r.code === 0) return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    out.failed.push(`${what} (${(r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}`})`);
    say(`could not list ${what}: ${(r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}`}; what is left of the agents' services may not be seen`);
    return null;
  };
  // Every container of the project, filtered by service here: the engine ANDs repeated label filters, so one filter per service would find nothing.
  const all = (await ask("the project's containers", ["ps", "-a", "--format", "{{.ID}} {{.Names}} {{.Label \"com.docker.compose.service\"}}", "--filter", `label=com.docker.compose.project=${project}`])) ?? [];
  // id -> { name, service }: a container found by its network alone has no service.
  const ids = new Map(all.map((line) => line.split(/\s+/)).filter(([, , service]) => RETIRED_CONTAINER_SERVICES.includes(service)).map(([id, name, service]) => [id, { name, service }]));
  const listed = await ask("the engine's networks", ["network", "ls", "--format", "{{.Name}}"]);
  const networks = (listed ?? []).filter((name) => RETIRED_NETWORKS.includes(name));
  // A run's agent and its sidecar sit on the networks (the services themselves are on the host's: they are found above by their labels).
  for (const name of networks) {
    for (const id of (await ask(`the containers on ${name}`, ["ps", "-aq", "--filter", `network=${name}`])) ?? []) if (!ids.has(id)) ids.set(id, { name: id, service: "" });
  }
  const volumeNames = (await ask("the project's volumes", ["volume", "ls", "--format", "{{.Name}}", "--filter", `label=com.docker.compose.project=${project}`])) ?? [];
  const volumes = volumeNames.filter((name) => name === `${project}_${RETIRED_VOLUME}`);
  const files = RETIRED_SOCKETS.filter((name) => existsSync(join(socketsDir, name)));
  const copies = RETIRED_COPIES.filter((name) => existsSync(join(stateDir, "svc", name)));

  out.found = ids.size > 0 || networks.length > 0 || volumes.length > 0 || files.length > 0;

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

  const fail = (what, r, byHand) => {
    out.failed.push(`${what} (${(r.stderr || r.stdout).trim().split("\n").pop()})`);
    out.by_hand.push(byHand);
  };
  if (ids.size) {
    const r = await docker(["rm", "-f", ...ids.keys()]);
    if (r.code === 0) out.containers.push(...[...ids.values()].map((c) => c.name));
    else fail("containers", r, `docker rm -f ${[...ids.values()].map((c) => c.name).join(" ")}`);
  }
  for (const name of networks) {
    const r = await docker(["network", "rm", name]);
    if (r.code === 0) out.networks.push(name);
    else fail(`network ${name}`, r, `docker network rm ${name}`);
  }
  for (const name of volumes) {
    const r = await docker(["volume", "rm", name]);
    if (r.code === 0) out.volumes.push(name);
    else fail(`volume ${name}`, r, `docker volume rm ${name}`);
  }
  for (const name of files) {
    try {
      rmSync(join(socketsDir, name), { force: true });
      out.sockets.push(name);
    } catch (err) {
      out.failed.push(`${name} (${err.code ?? err.message})`);
      out.by_hand.push(`rm -f ${join(socketsDir, name)}`);
    }
  }
  // After the wait and the removal: the copy of the credentials a running `dispatch` has mounted.
  for (const name of copies) {
    try {
      rmSync(join(stateDir, "svc", name), { recursive: true, force: true });
      out.copies.push(name);
    } catch (err) {
      out.failed.push(`svc/${name} (${err.code ?? err.message})`);
      out.by_hand.push(`rm -rf ${join(stateDir, "svc", name)}`);
    }
  }
  // The directory itself stays, empty: the Settings service still mounts it and `veractl up` still makes it, and a directory removed here would be made again by the engine as root's.
  if (out.found || out.copies.length) {
    say(`the coding agents' services are retired: containers ${out.containers.join(", ") || "none"}; networks ${out.networks.join(", ") || "none"}; volumes ${out.volumes.join(", ") || "none"}; sockets ${out.sockets.join(", ") || "none"}${out.copies.length ? `; credential copies ${out.copies.join(", ")}` : ""}`);
  }
  if (out.failed.length) {
    say(`could not finish retiring the agents' services: ${out.failed.join("; ")}. The next update tries again; to finish now, run by hand: ${out.by_hand.length ? out.by_hand.join(" ; ") : "(a listing failed: `docker ps -a --filter label=com.docker.compose.project=" + project + "` shows what is left)"}`);
  }
  // What the coding work left in files is never removed by an update (the run records are the only account of past assignments): the owner is told the command that exports and removes it.
  const notice = codingDataNotice({ svcHome, stateDir });
  if (notice) say(notice);
  return out;
}
