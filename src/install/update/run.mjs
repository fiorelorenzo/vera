// What `veractl update` and `veractl rollback` do, in the order `plan.mjs` gives (read its header first). This file is the only one of the update that touches
// the machine; every effect goes through `io` (`exec`, `fetch`, `sleep`, `now`, `procNet`), so the tests drive the whole sequence against a script of what Docker answers and
// check the order the head was moved in, and the proof runs the same code against a real engine.
//
// It runs in a container of the release being put in place (`veractl update --apply`), started by `veractl update` or by the Settings service, with the installation's root
// and the engine's socket mounted at the paths they have on the machine, like the installer. The steps that depend on the release (the product's files, the head's image, the render,
// the sync, `doctor`) run in a container of the target's services image, so a rollback renders with the code of the release it goes back to.
import { noteDesktopProblem } from "../desktop-image.mjs";
import { KEPT_RECORD } from "./way-back.mjs";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { browserGateKeyFile, readBrowserGateKey } from "../../secrets/browser-gate-key.mjs";
import { DEFAULT_IMAGE as DEFAULT_BROWSER_IMAGE } from "../../browsers/config.mjs";
import { OWNER_LABEL, PROFILE_LABEL, TENANT_LABEL } from "../../browsers/docker.mjs";
import { installEnvText, parseEnvFile } from "../install.mjs";
import { containerArgs } from "./container.mjs";
import { COPY_LABEL, DATA_COMPONENTS, changedComponents, composeImages, copyVolumeArgs, imageLabel, snapshotVolume } from "./data.mjs";
import { ALLOW_MOVE, LEGACY_EMBEDDING, REEMBED_CONTAINER, embeddingMove, finishArgs, needsReembed, parseSpace, probeArgs, readStamp, reembedArgs, reembedSummary, renderedEmbedding, spaceNeededKb, writeStamp } from "./reembed.mjs";
import { embeddingOf } from "../../services/memory-gate/hindsight-compose.mjs";
import { DATABASE_ENV, databaseEnv, databaseUrlOf, locationOf, parseDatabaseUrl } from "../../services/memory-gate/hindsight-database.mjs";
import { CLIENT_MAJOR, dumpToFileArgs, emptyDatabaseArgs, loadFileArgs, markDatabaseArgs, probeDatabaseArgs } from "../backup/outside-db.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { KEEP_ASKED, dropAskedCopies } from "../render-compose.mjs";
import { UPDATER_RENDER, checkRecordedDatabase, claimOf, memoryUnsettled, outsideMemory, readDatabaseMoved, readDatabaseStamp, unsettledWhy } from "./database-stamp.mjs";
import { DOOR_PORT, DOOR_RELOAD_ARGS, HEAD_CONTAINER, HEAD_PORT, NEXT_CONTAINER, NEXT_PORT, SWITCH_CONTAINER, doorForwardsTo, endStreamsArgs, writeSwitch } from "./head-switch.mjs";
import { checkOwnerAccount, runMigrations } from "./migrations.mjs";
import { retireAgents } from "./retire-agents.mjs";
import { retireTunnel } from "../retire-tunnel.mjs";
import { composeVolumes, dropBackups, finishInterrupted, labelVolumes } from "./volume-labels.mjs";
import { ACTIVATOR_SERVICES } from "../lazy-services.mjs";
import { DOOR_SERVICE, checkVerdict, drained, establishedOn, failureKeepsRelease, headImageServices, phaseOf, recoveryOps, replaceableServices, specAgents, stepsFor } from "./plan.mjs";
import { installationPulls, updateRefusal } from "./release.mjs";
import { holdMaintenance } from "../../shared/maintenance.mjs";
import { retiredProblems } from "../../tenant/retired-fields.mjs";
import { knowsTeams, markTeamsOn, teamsRefusal, teamsWereOn } from "./teams.mjs";
import { appendLog, backupRunning, memoryBusy, currentRecord, previousRecord, readJson, restoreSnapshot, snapshot, updatePaths, writeJson } from "./state.mjs";

/** The longest one request to the browser broker waits for its answer (ms), under the five minutes after which the engine's `fetch` gives up on a silent connection. */
const ASK_MS = 240_000;

/** What an update waits for, unless it is told otherwise (seconds). */
export const DEFAULTS = Object.freeze({ drainSeconds: 600, retireWaitSeconds: 1800, healthSeconds: 180, doctorAttempts: 3, doctorPauseSeconds: 20 });

export class UpdateError extends Error {
  constructor(message, { code = "failed" } = {}) {
    super(message);
    this.code = code;
  }
}

/**
 * @typedef {Object} Plan
 * @property {string} id
 * @property {"update" | "rollback"} kind
 * @property {{ version: string | null, images: Record<string, string>, from?: string }} target
 * @property {{ drainSeconds?: number, retireWaitSeconds?: number, healthSeconds?: number, doctorAttempts?: number, doctorPauseSeconds?: number, allowDowntime?: boolean }} [options]
 */

/**
 * @typedef {Object} Io
 * @property {(line: string) => void} log
 * @property {(cmd: string, args: string[], opts?: { input?: string, env?: Record<string, string>, cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>} exec
 * @property {typeof fetch} fetch
 * @property {(ms: number) => Promise<void>} sleep
 * @property {() => number} now
 * @property {() => { load1: number, cpus: number }} [load] - the box's one-minute load average and its number of cores (the browsers' deadline follows it)
 * @property {() => Promise<string[]>} procNet - the text of `/proc/net/tcp` and `/proc/net/tcp6` of the host's network namespace
 */

/** What failed in a `doctor` run: its lines that say `: fail`, else the end of its output (the last lines of a long report are the checks that were skipped). */
const doctorWhy = (r) => {
  const failing = (r.stdout || "").split("\n").concat((r.stderr || "").split("\n")).filter((l) => /: fail\b/.test(l));
  return failing.length ? failing.slice(0, 4).join(" | ") : tail(r);
};
/**
 * The end of a failed command's output, as one line. A Node process that died on an uncaught error ends with its stack and "Node.js v...", so its last
 * lines never say what went wrong: the error's own lines (from `Error:` up to the stack) are put first (the 2026-11-03 update to 0.1.0-rc.5 rolled back
 * on "the sync of the agents ... failed" with only `at sync-agents.mjs:410:3` to show for it).
 */
export const tail = (r) => {
  const lines = (r.stderr || r.stdout || "").trim().split("\n");
  const start = lines.findIndex((l) => /^(\w*Error|Uncaught \w*Error)\b.*?:/.test(l.trim()));
  if (start === -1) return lines.slice(-4).join(" | ");
  const end = lines.findIndex((l, i) => i > start && /^\s+at /.test(l));
  return lines.slice(start, end === -1 ? start + 8 : Math.min(end, start + 8)).map((l) => l.trim()).filter(Boolean).join(" | ");
};
const readLine = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim() : null);

/** Hindsight's graph reader, in Hindsight's network namespace (compose.yml). */
const MEMORY_MAP_CONTAINER = "vera-memory-map";

/**
 * @param {{ layout: ReturnType<typeof import("../install.mjs").layoutFor> & { tenantId: string }, plan: Plan, io: Io, env?: Record<string, string>, migrations?: readonly any[] }} args
 *   `env` is what a container of the release is started with besides the installation's paths (the registry, the Docker group).
 * @returns {Promise<{ outcome: "done" | "waiting" | "rolled-back" | "failed", message: string | null }>}
 */
export async function runUpdate({ layout: L, plan, io, env = {}, migrations }) {
  const p = updatePaths(L.state);
  const opts = { ...DEFAULTS, ...(plan.options ?? {}) };
  const compose = join(L.product, "deploy/compose/compose.yml");
  const baseCompose = (profiles = []) => ["compose", "-f", compose, ...profiles.flatMap((n) => ["--profile", n]), "--project-directory", L.state, "--env-file", join(L.state, "compose.env")];
  const target = plan.target;
  const startedAt = new Date(io.now()).toISOString();

  mkdirSync(p.dir, { recursive: true });
  const existingEnv = existsSync(L.installEnv) ? parseEnvFile(readFileSync(L.installEnv, "utf8")) : {};
  const before = currentRecord({ state: L.state, installEnv: existingEnv });
  const state = { layout: "switch", direct: false, candidate: false, files: false, twoBack: null, built: null, replaced: [], copies: [], dataStarted: false, move: null, reembedded: false };

  // ---- status, log, lock ------------------------------------------------------------------------------------------------------
  const status = { id: plan.id, kind: plan.kind, to: target.version, from: before.version, startedAt, finishedAt: null, phase: "starting", step: "resolve", outcome: "running", message: null, agentsRunning: 0, heartbeat: startedAt };
  const say = (line) => {
    io.log(line);
    try { appendLog(L.state, `${new Date(io.now()).toISOString()} ${line}`); } catch { /* the log is a courtesy */ }
  };
  const write = (patch = {}) => {
    Object.assign(status, patch, { heartbeat: new Date(io.now()).toISOString() });
    writeJson(p.status, status);
  };
  const running = () => {
    const lock = readJson(p.lock);
    if (!lock || lock.id === plan.id) return false;
    const last = readJson(p.status);
    // An updater that died leaves a lock and a status that says it still runs: its heartbeat stops, and two minutes without one is a dead updater.
    return last?.outcome === "running" && io.now() - Date.parse(last.heartbeat ?? 0) < 120_000;
  };
  if (running()) throw new UpdateError("an update is already running", { code: "busy" });
  writeJson(p.lock, { id: plan.id, startedAt });
  const quiet = holdMaintenance(L.state, "update", { now: io.now });
  write();
  // A long step (a build, a pull) writes nothing of its own: the heartbeat says the updater is alive.
  const beat = setInterval(() => { try { write(); } catch { /* the next one */ } }, 20_000);
  beat.unref?.();

  // The updater of a release from before desktops read the new manifest and dropped the image it does not know: the release's own code reads it again.
  if (plan.kind === "update" && io.releaseImage && target.version && !target.images.desktop) {
    try {
      const desktop = await io.releaseImage({ version: target.version, services: target.images.services, installEnv: { ...existingEnv, ...env }, credentialDir: L.credentialDir });
      if (desktop) target.images.desktop = desktop;
    } catch (error) {
      say(`the desktop image of release ${target.version} could not be read from the registry: ${error.message}`);
    }
  }

  // ---- helpers ----------------------------------------------------------------------------------------------------------------
  const docker = (args, o) => io.exec("docker", args, o);
  const must = async (args, what, o) => {
    const r = await docker(args, o);
    if (r.code !== 0) throw new UpdateError(`${what} failed (exit ${r.code}): ${tail(r)}`);
    return r;
  };
  const composeMust = (profiles, args, what) => must([...baseCompose(profiles), ...args], what);

  const dockerGid = env.DOCKER_GID ?? "0";
  /** A command in a container of `image`, with the installation's root and the engine's socket mounted at their own paths, as `install.sh` starts the installer. */
  const runIn = (image, argv, extraEnv = {}, o) => docker(containerArgs({ root: L.root, image, gid: dockerGid, env: { ...(env.VERA_REGISTRY ? { VERA_REGISTRY: env.VERA_REGISTRY } : {}), ...extraEnv }, argv }), o);

  /** A part of a long step, said in the log when it starts and when it ends (with how long it took), and named in the status while it runs. */
  async function phase(name, work) {
    const began = io.now();
    say(`${name}...`);
    write({ detail: name });
    const result = await work();
    say(`${name}: done in ${Math.round((io.now() - began) / 1000)} s`);
    return result;
  }

  /** The sync's own lines as they come: one for each server and each voice. The lists of tools a voice gained or lost, which are indented, are left out. */
  const syncLine = (line) => {
    if (!line.trim() || /^\s/.test(line)) return;
    say(`sync: ${line}`);
    const voice = /^([\w-]+): \d+ eager tools/.exec(line)?.[1];
    if (voice) write({ detail: `syncing the agents (${voice})` });
  };
  const cli = (argv) => ["node", "src/cli/bin/veractl.mjs", ...argv];
  const imageEnv = (images) => ({ ...(images.services ? { VERA_SERVICES_IMAGE: images.services } : {}), ...(images.worker ? { VERA_WORKER_IMAGE: images.worker } : {}), ...(images.head ? { VERA_HEAD_IMAGE: images.head } : {}), ...(images.sandbox ? { VERA_SANDBOX_IMAGE_REF: images.sandbox } : {}), ...(images["sandbox-chrome"] ? { VERA_SANDBOX_CHROME_IMAGE_REF: images["sandbox-chrome"] } : {}), ...(images.desktop ? { VERA_DESKTOP_IMAGE_REF: images.desktop } : {}), ...(images.runner ? { VERA_RUNNER_IMAGE_REF: images.runner } : {}), ...(images["runner-chrome"] ? { VERA_RUNNER_CHROME_IMAGE_REF: images["runner-chrome"] } : {}) });

  const renderWith = async (images, extraEnv = {}) => {
    const r = await runIn(images.services, cli(["render", "all", "--tenant", L.tenantId]), { ...imageEnv(images), ...extraEnv, [UPDATER_RENDER]: "1" });
    if (r.code !== 0) throw new UpdateError(`render failed (exit ${r.code}): ${tail(r)}`);
  };

  /** The render of the release being put in place. An update's may change the model Hindsight is configured with while the stamp still names the one its vectors belong to (it is the update that moves them); no other render may. */
  const renderOwn = () => renderWith(target.images, plan.kind === "update" ? { [ALLOW_MOVE]: "1", [KEEP_ASKED]: "1" } : {});

  async function waitHealthy(port, what) {
    const deadline = io.now() + opts.healthSeconds * 1000;
    let last = "no answer";
    for (;;) {
      try {
        const res = await io.fetch(`http://127.0.0.1:${port}/health`);
        if (res.status === 200) return;
        last = `answered ${res.status}`;
      } catch (err) {
        last = err.cause?.code ?? err.message;
      }
      if (io.now() >= deadline) throw new UpdateError(`${what} did not answer on 127.0.0.1:${port} within ${opts.healthSeconds} s (${last})`);
      write();
      await io.sleep(2000);
    }
  }

  /**
   * The replaced services that have a healthcheck are healthy before the next head is asked for their tools. Hindsight takes about
   * 25 s after it is recreated, and the sync through the next head gives a server about 10 s: the update to 0.1.0-rc.5 (2026-11-04)
   * rolled back three times on a Hindsight server that "exposes no tools" while it was still starting. A service with no healthcheck
   * is not waited for; one still starting, or unhealthy, after `healthSeconds` fails the update by name.
   */
  async function waitServicesHealthy(list) {
    if (!list.length) return;
    const deadline = io.now() + opts.healthSeconds * 1000;
    for (;;) {
      const r = await docker([...baseCompose(), "ps", "--format", "{{.Service}} {{.Health}}", ...list]);
      const pending = r.code !== 0 ? [] : r.stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter(([name, health]) => name && (health === "starting" || health === "unhealthy"));
      if (!pending.length) return;
      if (io.now() >= deadline) throw new UpdateError(`not healthy within ${opts.healthSeconds} s: ${pending.map(([name, health]) => `${name} (${health})`).join(", ")}`);
      write();
      await io.sleep(2000);
    }
  }

  /** A head answers its page and its configuration, not only `/health`: what a person's browser loads first. */
  /**
   * The page and its configuration, asked until they answer: the first request of a head that has just started builds the configuration from its catalogs, and on a busy machine that took longer than
   * the ten seconds one request has, which undid a whole update (1.0.0-rc.60, 2026-12-22). A head that still does not give them after `healthSeconds` fails with what it said last.
   */
  async function probeHead(port) {
    const deadline = io.now() + opts.healthSeconds * 1000;
    for (const path of ["/", "/api/config"]) {
      for (;;) {
        let said;
        try {
          const res = await io.fetch(`http://127.0.0.1:${port}${path}`);
          if (res.status === 200) break;
          said = `answered ${res.status}`;
        } catch (err) {
          said = `did not answer (${err.cause?.code ?? err.message})`;
        }
        if (io.now() >= deadline) throw new UpdateError(`the head on ${port} ${said} to ${path}, asked for ${opts.healthSeconds} s`);
        write();
        await io.sleep(2000);
      }
    }
  }

  /** The door answers, when a request asks, with the port of the head it forwards to (`head-switch.mjs`). */
  async function confirmDoor(port) {
    const { ok, seen } = await doorForwardsTo(port, io);
    if (!ok) throw new UpdateError(`the door does not forward to the head on ${port} (${seen})`);
  }

  async function moveDoor(port) {
    say(`the door moves to the head on ${port}`);
    writeSwitch(L.state, port);
    const r = await docker([...DOOR_RELOAD_ARGS]);
    if (r.code !== 0) throw new UpdateError(`the door did not reload (exit ${r.code}): ${tail(r)}`);
    await confirmDoor(port);
  }

  /**
   * The door has moved away from the head in `container`: its subscription streams (every open tab's inbox, browser panel, run log, subagent activity) are ended by signalling the
   * head's own process, and each tab opens them again, on the head the door sends it to now. They never end by themselves, so a drain that waited for them waited its whole cap
   * (measured 2026-11-23: 600 s with 15 open, then 600 s with 1). A chat answer being written is not one of them and goes on. A head that cannot be signalled (a release that writes
   * no pid file, one that has no handler: a rollback goes to one) is said once and drained as before; this never fails the update. The pid is checked to be a number before `kill`:
   * the shell's builtin answers 0 to `kill -USR2 ""` and signals nothing, so a head with no pid file would have been reported as asked.
   */
  async function endStreams(container, what) {
    try {
      const r = await docker(endStreamsArgs(container));
      if (r.code === 0) say(`${what}: its subscription streams were asked to end (the tabs open them again)`);
      else say(`${what}: its subscription streams could not be ended (exit ${r.code}: ${tail(r)}); waiting for them as before`);
    } catch (err) {
      say(`${what}: its subscription streams could not be ended (${err.message}); waiting for them as before`);
    }
  }

  async function drain(port, what) {
    const samples = [];
    const deadline = io.now() + opts.drainSeconds * 1000;
    for (;;) {
      const open = establishedOn(port, await io.procNet());
      samples.push(open);
      write();
      if (drained(samples)) return;
      if (io.now() >= deadline) {
        say(`${what}: ${open} connection(s) are still open after ${opts.drainSeconds} s; they close with it`);
        return;
      }
      if (samples.length === 1 || samples.length % 15 === 0) say(`${what}: waiting for ${open} open connection(s) to finish`);
      await io.sleep(2000);
    }
  }

  const listServices = async () => (await composeMust([], ["config", "--services"], "listing the project's services")).stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  /** Removes the containers compose made for a service the release in place does not name, by the labels compose put on them (`compose rm` refuses a service its file does not name). */
  const removeServiceContainers = async (name) => {
    const ids = (await docker(["ps", "-aq", "--filter", "label=com.docker.compose.project=vera", "--filter", `label=com.docker.compose.service=${name}`])).stdout.split("\n").filter(Boolean);
    if (ids.length) await docker(["rm", "-f", ...ids]);
  };
  const tenantFile = () => {
    try {
      return parseYaml(readFileSync(join(L.tenantDir, "tenant.yaml"), "utf8"));
    } catch {
      return null;
    }
  };
  /** The browser's tag, the name the broker starts containers from, is moved to the release's image: a tag is only a name, the content is the digest it points at. */
  async function pointBrowserAt(ref) {
    const tenant = tenantFile();
    if (!ref || !tenant?.containerBrowser) return;
    await must(["tag", ref, tenant.containerBrowser.image ?? DEFAULT_BROWSER_IMAGE], `tagging the browser image ${ref}`);
  }

  /** The copies of services' data this run has made, kept on disk too: a run that finishes an update another one started removes them as well. */
  const saveCopies = () => writeJson(p.data, { copies: state.copies });
  /** What an update has done to the volumes it makes again to give them the project's labels, kept on disk: a run that finishes it, or undoes it, reads it back (`volume-labels.mjs`). */
  const journal = {
    read: () => ({ volumes: readJson(p.volumeLabels)?.volumes ?? {} }),
    write: (value) => (Object.keys(value.volumes).length ? writeJson(p.volumeLabels, value) : rmSync(p.volumeLabels, { force: true })),
  };
  /** Removes the copies this run or an earlier one made, except `keep`: the finished copy of Hindsight's data that an update killed in the middle of a re-embed left, the one good copy of what it was. A copy is a volume, or (an outside database) a dump file. */
  async function dropCopies({ keep = null } = {}) {
    const named = new Map([...state.copies, ...(readJson(p.data)?.copies ?? [])].map((c) => [c.copy, c]));
    for (const [copy, entry] of named) {
      if (copy === keep?.copy) continue;
      if (entry.dump) rmSync(copy, { force: true });
      else await docker(["volume", "rm", "-f", copy]);
    }
    state.copies = keep ? [keep] : [];
    if (keep) saveCopies();
    else rmSync(p.data, { force: true });
  }
  /** Hindsight's data volume by the project's name for it (`vera_hindsight-data`), for an installation whose container is gone. */
  const hindsightVolume = () => {
    const { project, volumes } = composeVolumes(readFileSync(compose, "utf8"));
    return volumes.find((v) => v.key === "hindsight-data")?.name ?? (project ? `${project}_hindsight-data` : null);
  };
  const hindsightEnvText = () => (existsSync(join(L.state, "hindsight.env")) ? readFileSync(join(L.state, "hindsight.env"), "utf8") : null);

  // Hindsight on an outside database (`memory.database.url`): the memory is there, and its volume holds only the model's cache.
  const outsideUrl = () => databaseUrlOf(hindsightEnvText());
  const dumpFile = join(p.dir, "hindsight-dump", "hindsight.pre-update.dump");
  const clientUser = `${process.getuid()}:${process.getgid()}`;
  const onDatabase = (url, args, what) => must(args, what, { env: databaseEnv(url) });
  const mountedVolume = async (c) => {
    const mounted = await docker(["inspect", "--format", `{{range .Mounts}}{{if eq .Destination "${c.mount}"}}{{.Name}}{{end}}{{end}}`, c.container]);
    return mounted.code === 0 ? mounted.stdout.trim() : "";
  };

  /** The database is this installation's alone and nothing foreign is in it (`databaseCheckSql`); `alone`, with Hindsight and the map stopped, that nobody else is on it either. */
  const ownDatabase = (url, { alone = false, states } = {}) => checkRecordedDatabase({ state: L.state, url, tenant: L.tenantId, project: composeVolumes(readFileSync(compose, "utf8")).project ?? "vera", alone, states, exec: docker });

  /** Stops what of the installation is on the database: the map, which shares Hindsight's network and would leave its connections open behind it, then Hindsight. */
  async function leaveDatabase(c) {
    await docker(["stop", "-t", "30", MEMORY_MAP_CONTAINER]);
    await must(["stop", "-t", "60", c.container], `stopping ${c.container} to leave its database`);
  }

  /** Why an outside database could not be dumped, or null: it does not answer, its server is newer than the client tools, or the disk cannot hold the dump. Asked before every dump, and before anything is stopped where the dump is already known. */
  async function dumpProblem(url) {
    const probe = await docker(probeDatabaseArgs(clientUser), { env: databaseEnv(url) });
    const [bytes, version] = probe.code === 0 ? probe.stdout.trim().split("|").map(Number) : [];
    if (!(bytes >= 0 && version > 0)) return `Hindsight's database did not answer (exit ${probe.code}): ${tail(probe)}`;
    const major = Math.floor(version / 10_000);
    if (major > CLIENT_MAJOR) return `Hindsight's database is PostgreSQL ${major} and this release's tools dump up to ${CLIENT_MAJOR}, so nothing could put it back`;
    const disk = statfsSync(p.dir);
    const free = disk.bavail * disk.bsize;
    const need = bytes + 1024 ** 3;
    if (free < need) return `the disk has ${(free / 1024 ** 3).toFixed(1)} GB free and the dump of Hindsight's database may take ${(need / 1024 ** 3).toFixed(1)} GB (the database's size, and one more): free room first`;
    return null;
  }

  /**
   * Puts an outside database back as the dump of `entry` has it. Marked before the database is emptied: a run that fails or dies in between is finished by the next update before
   * anything else reads the database.
   */
  async function loadDump(entry) {
    const url = outsideUrl();
    if (!url) throw new UpdateError(`${entry.copy} is a dump of an outside database and hindsight.env names none to load it into`);
    const began = io.now();
    say(`${entry.service}: its database is put back from ${entry.copy}`);
    await docker(["rm", "-f", REEMBED_CONTAINER]);
    // Marked before anything can refuse: from here the database is not the dump's until it is loaded.
    entry.phase = "restoring";
    saveCopies();
    await leaveDatabase(entry);
    // Marked `loading` by the emptying of an earlier run that did not finish: that is what is being finished.
    await ownDatabase(url, { alone: true, states: ["serving", "loading"] });
    const mark = { claim: claimOf(L.state), tenant: L.tenantId };
    await onDatabase(url, emptyDatabaseArgs({ ...mark, user: clientUser }), "emptying Hindsight's database");
    await onDatabase(url, loadFileArgs(entry.copy, databaseEnv(url).PGDATABASE, clientUser), `loading ${entry.copy} (kept there) into Hindsight's database`);
    await onDatabase(url, markDatabaseArgs({ ...mark, state: "serving" }), "marking Hindsight's database");
    entry.phase = "copied";
    saveCopies();
    say(`${entry.service}: its database is as it was before the update (${Math.round((io.now() - began) / 1000)} s)`);
  }

  /** A dump an earlier update did not finish loading back: loaded before anything else, over the database it left half emptied. */
  async function finishDatabaseRestore() {
    const saved = readJson(p.data)?.copies ?? [];
    const half = saved.find((c) => c.dump && c.phase === "restoring");
    if (!half) return;
    state.copies = saved;
    await loadDump(half);
  }

  /** Re-embeds Hindsight's vectors, in a container of the image that made them: `volume` holds them (the bundled database) or the model's cache alone (an outside one). `what` names what is rewritten. */
  async function reembedData(c, entry, volume, what) {
    // The vectors are rewritten in place from here: a failure from now on puts the copy back (`restore-data`) even though no service has started on it.
    state.dataStarted = true;
    if (entry.phase === "reembedded" || entry.phase === "finished") {
      state.reembedded = true;
      say(`${c.service}: the vectors of ${what} are already re-embedded`);
      return;
    }
    const began = io.now();
    say(`${c.service}: re-embedding the vectors of ${what} with ${state.move.to} (minutes: every memory is embedded again, and the model is downloaded once, into the volume)`);
    const url = outsideUrl();
    const done = await must(reembedArgs({ image: c.from, volume, nextEnv: hindsightEnvText() ?? "" }), `re-embedding ${what}`, url ? { env: { [DATABASE_ENV]: url } } : undefined);
    entry.phase = "reembedded";
    saveCopies();
    state.reembedded = true;
    say(`${c.service}: ${reembedSummary(done.stdout)} (${Math.round((io.now() - began) / 1000)} s)`);
  }

  /**
   * Hindsight's data on an outside database, for an update that moves its image or its embedding model: dumped with Hindsight stopped, which is what undoing the update loads back.
   * The volume holds only the model's cache, so nothing of it is copied.
   */
  async function moveOutside(c, url, { reembed, kept }) {
    const what = `the database ${locationOf(parseDatabaseUrl(url, DATABASE_ENV))}`;
    if (reembed) await docker(["rm", "-f", REEMBED_CONTAINER]);
    // The dump an update killed in the middle of the re-embed left is the database as it was: never dumped again from one that is half rewritten.
    let entry = reembed && kept?.dump && existsSync(kept.copy) ? kept : null;
    if (entry) {
      say(`${c.service}: the dump ${entry.copy} an earlier run finished is kept (${entry.phase}); ${what} is not dumped again`);
      await leaveDatabase(c);
      await ownDatabase(url, { alone: true });
    } else {
      const problem = await dumpProblem(url);
      if (problem) throw new UpdateError(problem);
      say(`${c.service}: ${c.from === c.to ? `${imageLabel(c.to)} stays, its embedding model moves` : `${imageLabel(c.from)} to ${imageLabel(c.to)}; the new image migrates the schema when it starts`}, so ${c.container} stops and ${what} is dumped first`);
      entry = { service: c.service, container: c.container, copy: dumpFile, dump: true, done: false };
      state.copies.push(entry);
      saveCopies();
      await leaveDatabase(c);
      await ownDatabase(url, { alone: true });
      rmSync(dirname(dumpFile), { recursive: true, force: true });
      mkdirSync(dirname(dumpFile), { recursive: true, mode: 0o700 });
      await onDatabase(url, dumpToFileArgs(dumpFile, clientUser), `dumping ${what}`);
      if (!existsSync(dumpFile) || statSync(dumpFile).size === 0) throw new UpdateError(`dumping ${what} left nothing at ${dumpFile}`);
      chmodSync(dumpFile, 0o600);
      Object.assign(entry, { done: true, phase: "copied" });
      saveCopies();
    }
    if (!reembed) return;
    const volume = (await mountedVolume(c)) || hindsightVolume();
    await reembedData(c, entry, volume, what);
  }

  /**
   * How many times longer than `healthSeconds` a browser is given on a box this loaded: its Chrome starts slower the more the machine has to do (the three updates of 2026-12-01 ran at a
   * load of 12 to 16 and a browser that took under a minute on a quiet box did not answer in 180 s). One more `healthSeconds` for each full core's worth of work waiting, up to four.
   */
  const browserPatience = () => {
    const { load1 = 0, cpus = 1 } = io.load?.() ?? {};
    return { load1, cpus, factor: Math.min(4, Math.max(1, Math.ceil(load1 / Math.max(1, cpus)))) };
  };

  /**
   * Every browser profile of the tenant that is not whole on the image the browser's tag names now is brought up on it, one after another, and waited for until Chrome answers.
   * It is not whole when one of its containers is on another image, or when its browser container is missing and only the egress sidecar is left: a start that did not finish (the one
   * of an update that rolled back) leaves that, and the sidecar is on the release's image, so looking at the images of the containers that exist called it up to date.
   * The broker starts a browser that is down from the tag, and a container made for another image is made again then; asked in the sync of the agents that costs the browser's start,
   * which the sync's ten seconds do not cover (the update to 0.1.0-rc.40 rolled back on it). So it is done here, by the broker's own `/ensure`, where the wait is the health deadline
   * times `browserPatience`. A browser that is up is not recreated by `/ensure`, so it is stopped first (its profile and workspace volumes stay); one a person holds the screen
   * of is left as it is and said so, and a profile that is whole is not touched, which is what makes the step safe to repeat. The log says how long each browser took and where: stopping
   * it, the broker waiting for memory, the broker's start of its containers, the rest (Chrome's own start-up and the answer). The broker's idle sweep stops what this started, like any other start.
   */
  async function browsersOnto(what) {
    const tenant = tenantFile();
    if (!tenant?.containerBrowser) return;
    const tag = tenant.containerBrowser.image ?? DEFAULT_BROWSER_IMAGE;
    const wanted = (await docker(["image", "inspect", "--format", "{{.Id}}", tag])).stdout.trim();
    const listed = (await docker(["ps", "-aq", "--filter", `label=${OWNER_LABEL}=true`, "--filter", `label=${TENANT_LABEL}=${L.tenantId}`])).stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!wanted || !listed.length) return;
    const inspected = await docker(["inspect", "--format", `{{.Name}}\t{{index .Config.Labels "${PROFILE_LABEL}"}}\t{{.Image}}\t{{.State.Running}}`, ...listed]);
    if (inspected.code !== 0) throw new UpdateError(`reading the browser containers failed (exit ${inspected.code}): ${tail(inspected)}`);
    /** @type {Map<string, { stale: boolean, hasBrowser: boolean, browserUp: boolean, running: string[] }>} browsers first: the egress sidecar is stopped after the browser it fronts */
    const profiles = new Map();
    for (const line of inspected.stdout.split("\n")) {
      const [rawName, profile, image, running] = line.trim().split("\t");
      if (!rawName || !profile) continue;
      const entry = profiles.get(profile) ?? { stale: false, hasBrowser: false, browserUp: false, running: [] };
      const sidecar = rawName.endsWith("--egress");
      if (image !== wanted) entry.stale = true;
      if (!sidecar) {
        entry.hasBrowser = true;
        entry.browserUp = running === "true";
      }
      if (running === "true") entry.running[sidecar ? "push" : "unshift"](rawName.replace(/^\//, ""));
      profiles.set(profile, entry);
    }
    const key = readBrowserGateKey(browserGateKeyFile(L.state));
    const patience = browserPatience();
    const seconds = opts.healthSeconds * patience.factor;
    const secs = (ms) => `${Math.round(ms / 100) / 10} s`;
    for (const [profile, entry] of profiles) {
      if (!entry.stale && entry.hasBrowser) continue;
      if (entry.browserUp) {
        const [front] = entry.running;
        const screen = await docker(["exec", front, "node", "-e", "fetch('http://127.0.0.1:8931/screen',{method:'POST',headers:{authorization:'Bearer '+process.env.BROWSER_TOKEN},body:JSON.stringify({action:'status'})}).then((r)=>r.json()).then((b)=>process.exit(b.open||b.clients>0?3:0),()=>process.exit(0))"]);
        if (screen.code === 3) {
          say(`${what}: the ${profile} browser has a screen open and stays on its image until it is asked for again`);
          continue;
        }
      }
      const began = io.now();
      if (entry.stale && entry.running.length) await must(["stop", ...entry.running], `stopping the ${profile} browser to start it on the new image`);
      const stopped = io.now();
      say(`${what}: the ${profile} browser is started on ${tag}${entry.hasBrowser ? "" : " (only its egress sidecar was left)"}; it has ${seconds} s (load ${patience.load1.toFixed(1)} on ${patience.cpus} cores)`);
      // One ask is at most `ASK_MS`: the engine's own fetch gives up on a silent connection at five minutes, whatever deadline it was given. The broker shares one start between callers, so
      // asking again joins the start that is going on rather than making another.
      const until = began + seconds * 1000;
      let answer;
      for (let ask = 1; ; ask++) {
        const left = until - io.now();
        try {
          answer = await io.fetch("http://127.0.0.1:8322/ensure", { method: "POST", headers: { "content-type": "application/json", ...(key ? { "x-browser-gate-key": key } : {}) }, body: JSON.stringify({ profile }), signal: AbortSignal.timeout(Math.max(1000, Math.min(left, ASK_MS))) });
          break;
        } catch (err) {
          if (err.name === "TimeoutError" && left > ASK_MS && ask < Math.ceil((seconds * 1000) / ASK_MS) + 1) {
            say(`${what}: the ${profile} browser has not answered after ${secs(io.now() - began)}; asking again`);
            continue;
          }
          throw new UpdateError(`the ${profile} browser did not come up within ${seconds} s (${err.cause?.code ?? err.message}); stopping it took ${secs(stopped - began)}, the broker's start ${secs(io.now() - stopped)} before it gave up`);
        }
      }
      const body = await answer.json().catch(() => ({}));
      if (!answer.ok) throw new UpdateError(`the ${profile} browser did not come up on the new image (the broker answered ${answer.status}${body.reason ? `: ${body.reason}` : ""}) after ${secs(io.now() - began)}`);
      const startedMs = Number(body.startedMs) || 0;
      const waitedMs = Number(body.waitedMs) || 0;
      say(`${what}: the ${profile} browser answers after ${secs(io.now() - began)} (stopping ${secs(stopped - began)}, waiting for memory ${secs(waitedMs)}, the broker starting its containers and Chrome ${secs(startedMs)}, the rest ${secs(Math.max(0, io.now() - stopped - waitedMs - startedMs))})`);
    }
  }

  /** Builds the head image, the tenant's brand stamped on `base`, named for the release. @returns {Promise<string>} its tag */
  async function buildHead(base, what) {
    say(what);
    const listed = await docker(["images", "--format", "{{.Repository}}:{{.Tag}}"]);
    const prefix = `vera-librechat:${target.version ?? "dev"}-${L.tenantId}.`;
    let n = 0;
    for (const line of listed.stdout.split("\n")) if (line.startsWith(prefix) && Number.isInteger(Number(line.slice(prefix.length)))) n = Math.max(n, Number(line.slice(prefix.length)));
    const tag = `${prefix}${n + 1}`;
    rmSync(p.build, { recursive: true, force: true });
    mkdirSync(p.build, { recursive: true });
    const built = await runIn(target.images.services, ["node", "deploy/overlay/build.mjs", "--tenant", L.tenantId, "--base", base, "--tag", tag, "--state-dir", p.build], { VERA_OVERLAY_WORKDIR: join(L.state, "overlay"), ...imageEnv(target.images) });
    if (built.code !== 0) throw new UpdateError(`stamping the brand on the head image failed (exit ${built.code}): ${tail(built)}`);
    state.built = tag;
    return tag;
  }

  /** Refuses, before anything is stopped, when the disk the volume is on has not got the room for the copy and the re-embed (`spaceNeededKb`). */
  async function roomFor(image, volume, { refuse = true } = {}) {
    const code = refuse ? "refused" : undefined;
    const probe = await docker(probeArgs(image, volume));
    const space = probe.code === 0 ? parseSpace(probe.stdout) : null;
    if (!space) throw new UpdateError(`could not read how much room ${volume} and its disk have (exit ${probe.code}): ${tail(probe)}. Nothing was changed`, { code });
    const need = spaceNeededKb(space.usedKb);
    if (space.availKb < need) {
      const gb = (kb) => (kb / 1048576).toFixed(1);
      throw new UpdateError(`the disk ${volume} is on has ${gb(space.availKb)} GB free and the copy and the re-embed need ${gb(need)} GB (twice the ${gb(space.usedKb)} GB the volume holds, and one more): free room first; a full disk stops the head's database too. Nothing was changed`, { code });
    }
  }

  /**
   * Before any file is changed: when this release will move Hindsight's embedding model (what the vectors belong to against what this release renders), the disk has the room for the
   * copy and the re-embed. Read from the files and the volume as they are, with the image that runs now; nothing is stopped or written.
   */
  async function preflightRoom() {
    // The copy an earlier run finished is already on the disk, and the `data` step uses it instead of making another.
    if ((readJson(p.data)?.copies ?? []).some((c) => c.service === "hindsight" && c.done)) return;
    const url = outsideUrl();
    if (url) {
      const known = readStamp(L.state) ?? embeddingOf(hindsightEnvText());
      if (known !== null && known !== renderedEmbedding()) {
        const problem = (await dumpProblem(url)) ?? (await ownDatabase(url).then(() => null, (err) => err.message));
        if (problem) throw new UpdateError(`${problem}. Nothing was changed`, { code: "refused" });
      }
      return;
    }
    const image = composeImages(existsSync(compose) ? readFileSync(compose, "utf8") : null).hindsight;
    if (!image) return;
    const mounted = await docker(["inspect", "--format", '{{range .Mounts}}{{if eq .Destination "/home/hindsight/.pg0"}}{{.Name}}{{end}}{{end}}', "vera-hindsight"]);
    let volume = mounted.code === 0 ? mounted.stdout.trim() : "";
    if (!volume && hindsightVolume() && (await docker(["volume", "inspect", hindsightVolume()])).code === 0) volume = hindsightVolume();
    if (!volume) return;
    // No stamp and no file: a volume left by memory switched off. Whether this release renders Hindsight at all is not known before the render, and the `data` step checks again.
    const known = readStamp(L.state) ?? embeddingOf(hindsightEnvText());
    if (known !== null && known !== renderedEmbedding()) await roomFor(image, volume);
  }

  /** The vectors match what is rendered by the time a release is the one that runs: the stamp says so, and it is written where the release is committed, not only at the very end. */
  const commitStamp = () => {
    if (plan.kind !== "update") return;
    const model = embeddingOf(hindsightEnvText());
    if (model) writeStamp(L.state, model);
  };

  // ---- the steps --------------------------------------------------------------------------------------------------------------
  const steps = {
    async resolve() {
      // A backup stops Hindsight and the head while it reads their volumes, and an update changes them: not at the same time (the backup refuses the other way round).
      if (backupRunning(L.state, io.now())) throw new UpdateError("a backup is running: it reads the volumes this would change. Try again when it has finished. Nothing was changed", { code: "refused" });
      if (memoryBusy(L.state, io.now())) throw new UpdateError("a move or a restore of the memory is running: try again when it has finished. Nothing was changed", { code: "refused" });
      const unsettled = memoryUnsettled(L.state);
      if (unsettled) throw new UpdateError(`${unsettledWhy(unsettled)}. Nothing was changed`, { code: "refused" });
      // What this run leaves to go back to: the release that runs now for an update, the recorded one for a rollback.
      const goesBackTo = plan.kind === "update" ? L.product : join(p.previousDir, "product");
      const teamsOn = tenantFile()?.features?.teams === true;
      // Only where they can be on: a `true` the tenant file is refused for wrote nothing.
      if (teamsOn && teamsRefusal(L.state) === null) markTeamsOn(L.state);
      if ((teamsOn || teamsWereOn(L.state)) && !knowsTeams(goesBackTo)) {
        throw new UpdateError(`features.teams ${teamsOn ? "is true in tenant.yaml" : "was on here, and what teams own is still here,"} and the release ${plan.kind === "update" ? "that runs now, which a rollback would go back to," : "this goes back to"} does not know person accounts, artifacts shared with a team and projects a team owns${teamsOn ? ": set it to false first" : ""}. Nothing was changed`, { code: "refused" });
      }
      if (plan.kind === "update") {
        // The release that runs now may be updated to itself when its Hindsight vectors belong to another model than it renders: that update is what re-embeds them.
        const why = updateRefusal(before.version, target, { allowSame: needsReembed(L.state) });
        if (why) throw new UpdateError(why, { code: "refused" });
        // Asked here, before anything is touched: a tenant file the new release cannot load would fail its render, halfway through the update.
        const gone = retiredProblems(tenantFile());
        if (gone.length) throw new UpdateError(`tenant.yaml names what the new release no longer has: ${gone.join("; ")}. Change it on the release that runs now (edit the file and run that release's installer again), then update. Nothing was changed`, { code: "refused" });
        await preflightRoom();
        // The new services give what names nobody to `access.ownerUserId` as they start: an id that is not the owner's account would hide it for good.
        const tenant = tenantFile();
        const owner = await checkOwnerAccount({ exec: io.exec, tenant: tenant ?? {} });
        if (owner.problem) throw new UpdateError(`${owner.problem}. Nothing was changed`, { code: "refused" });
        if (!owner.asked && tenant?.access?.ownerUserId) say("the head could not be asked whether access.ownerUserId is the owner's account: `doctor` asks again after the update");
      }
      const door = await docker(["ps", "--filter", `name=^${SWITCH_CONTAINER}$`, "--filter", "status=running", "--format", "{{.Names}}"]);
      state.layout = door.stdout.trim() === SWITCH_CONTAINER ? "switch" : "direct";
      if (plan.kind === "rollback") {
        if (!existsSync(join(p.previousDir, "release.json"))) throw new UpdateError("there is no earlier release to go back to", { code: "refused" });
        const half = (readJson(p.data)?.copies ?? []).find((c) => c.dump && c.phase === "restoring");
        if (half) throw new UpdateError(`Hindsight's database is half put back from ${half.copy}: \`veractl update\` finishes that, and a rollback would start Hindsight on what is left. Nothing was changed`, { code: "refused" });
        // A volume an update was putting back from its copy is not whole (or is not there): a rollback makes no volume again, and the services it starts would run on what is left of it.
        const unfinished = Object.entries(journal.read().volumes).filter(([, entry]) => entry.phase === "restoring").map(([name]) => name);
        if (unfinished.length) throw new UpdateError(`the update that made ${unfinished.join(", ")} again with the project's labels stopped while its data was put back: run \`veractl update\` again to finish it before going back (the copy is kept). Nothing was changed`, { code: "refused" });
        // A release from before the setting cannot say where an outside memory is: it would refuse the tenant file, or, with the setting taken out, serve the old bundled copy.
        const outside = outsideMemory(L.state);
        const earlier = join(p.previousDir, "product/deploy/compose/compose.yml");
        if (outside && !(existsSync(earlier) && /DOCKER_GUARD_IMAGES:.*\bpostgres:/.test(readFileSync(earlier, "utf8")))) {
          throw new UpdateError(`the release this goes back to cannot keep the memory in the database ${outside}: move it back first (take memory.database out of tenant.yaml and run \`veractl memory move\`), then roll back. Nothing was changed`, { code: "refused" });
        }
        rmSync(p.rollbackSource, { recursive: true, force: true });
        cpSync(p.previousDir, p.rollbackSource, { recursive: true });
        // The compose file of the release being gone back to says whether it knows the next head and the door: one that does not is from before this existed.
        const composeFile = join(p.rollbackSource, "product/deploy/compose/compose.yml");
        state.direct = existsSync(composeFile) && !/^ {2}api-next:/m.test(readFileSync(composeFile, "utf8"));
        if (state.direct && !opts.allowDowntime) throw new UpdateError("the release this goes back to has no door in front of its head: the head stops for a few seconds while it is put back (pass --allow-downtime)", { code: "refused" });
      }
      say(`${plan.kind} ${before.version ?? "(unversioned)"} -> ${target.version ?? "(unversioned)"}: the head is ${state.layout === "switch" ? "behind its door" : "answering directly (the door is put up in this update)"}`);
    },

    async pull() {
      const desktops = tenantFile()?.features?.desktop === true;
      // What the closing doctor and Settings say of desktops with no image, until an apply fetches one.
      noteDesktopProblem(L.state, desktops && !target.images.desktop ? { reason: "none", why: "there is no desktop image: the release's could not be read" } : null);
      for (const [kind, ref] of Object.entries(target.images)) {
        if (!installationPulls(kind, { sandboxChrome: tenantFile()?.sandbox?.chrome === true, desktop: tenantFile()?.features?.desktop === true })) continue;
        if ((await docker(["image", "inspect", ref])).code === 0) continue;
        say(`pulling ${kind}: ${ref}`);
        // An experimental image keeps no update back.
        if (kind !== "desktop") await must(["pull", ref], `pulling ${ref}`);
        else if ((await docker(["pull", ref])).code !== 0) {
          say(`warning: pulling ${ref} failed: desktops do not open until an apply fetches it`);
          noteDesktopProblem(L.state, { reason: "download", why: `the desktop image ${ref} could not be downloaded` });
        }
      }
    },

    async snapshot() {
      if (plan.kind === "update") {
        state.twoBack = previousRecord(L.state);
        rmSync(p.earlier, { recursive: true, force: true });
        if (existsSync(p.previousDir)) cpSync(p.previousDir, p.earlier, { recursive: true });
      }
      snapshot({ state: L.state, installEnvFile: L.installEnv, product: L.product, record: before });
    },

    async files() {
      state.files = true;
      if (plan.kind === "rollback") {
        restoreSnapshot({ state: L.state, installEnvFile: L.installEnv, product: L.product, from: p.rollbackSource });
        let overlay = readLine(join(L.state, "image"));
        if (!overlay || (await docker(["image", "inspect", overlay])).code !== 0) overlay = await buildHead(target.images.head, `building the head image again from ${target.images.head}`);
        if (state.direct) writeFileSync(join(L.state, "image"), `${overlay}\n`);
        else {
          // The head that runs now keeps its image in `image` until it is replaced; the release being gone back to is the next head.
          writeFileSync(join(L.state, "image"), `${before.overlay ?? ""}\n`);
          writeFileSync(join(L.state, "image.next"), `${overlay}\n`);
        }
        await pointBrowserAt(target.images.browser);
        return;
      }
      const copied = await runIn(target.images.services, ["node", "-e", `import('/opt/vera/src/install/install.mjs').then((m) => m.copyProductParts('/opt/vera', ${JSON.stringify(L.product)}))`]);
      if (copied.code !== 0) throw new UpdateError(`copying the release's product files failed (exit ${copied.code}): ${tail(copied)}`);
      writeFileSync(L.installEnv, installEnvText(existingEnv, imageEnv(target.images)));
      writeFileSync(join(L.state, "image.next"), `${await buildHead(target.images.head, `building the head image from ${target.images.head}`)}\n`);
      await pointBrowserAt(target.images.browser);
    },

    async migrate() {
      const done = await runMigrations({ list: migrations, state: L.state, version: target.version, context: { log: say, exec: io.exec, state: L.state, root: L.root, tenantId: L.tenantId }, log: say });
      if (done.length) say(`migrations run: ${done.join(", ")}`);
    },

    async render() {
      const update = plan.kind === "update";
      // The model the vectors in the volume belong to is written down before the render can change what Hindsight is configured with (`settleStamp`, in the render itself, does it when
      // an earlier `hindsight.env` names it). An installation with neither a stamp nor that file may still own a volume: memory switched off, and on again.
      if (update && readStamp(L.state) === null && hindsightEnvText() === null && readDatabaseStamp(L.state) === null) {
        const volume = hindsightVolume();
        if (volume && (await docker(["volume", "inspect", volume])).code === 0) {
          writeStamp(L.state, LEGACY_EMBEDDING);
          say(`${volume} holds vectors and nothing says which model made them: taken to be ${LEGACY_EMBEDDING}, as every installation's were before the model was written down`);
        }
      }
      await renderOwn();
      if (!update) return;
      // A database whose address changed is Hindsight's again once the mark is found there: before this release's services start on it.
      if (readDatabaseMoved(L.state)) await ownDatabase(outsideUrl());
      // The move is the stamp against what was rendered: a render that failed halfway, or an updater that was killed, leaves the stamp as it was.
      state.move = embeddingMove(readStamp(L.state), hindsightEnvText());
      if (state.move) say(`Hindsight's embedding model moves from ${state.move.from} to ${state.move.to}: its vectors are re-embedded with it stopped, before the new settings reach it`);
    },

    async data() {
      await finishDatabaseRestore();
      const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
      const changed = changedComponents(read(join(p.previousDir, "product/deploy/compose/compose.yml")), read(compose));
      // Hindsight's data is also moved when only its embedding model is: the image is the same and the vectors in the volume are not the ones the new settings read.
      const image = composeImages(read(compose)).hindsight;
      const moved = state.move && !changed.some((c) => c.service === "hindsight") ? DATA_COMPONENTS.filter((c) => c.service === "hindsight").map((c) => ({ ...c, from: image, to: image })) : [];
      const components = [...changed, ...moved].filter((c) => c.from && c.to);
      if (!components.length) {
        if (state.move) throw new UpdateError(`Hindsight's embedding model moves from ${state.move.from} to ${state.move.to}, and this release's compose file has no Hindsight whose vectors could be re-embedded; it would start on vectors of the other model`);
        return;
      }
      // A finished copy that an update killed in the middle of the re-embed left is the one good copy of the data as it was: it is kept, never copied over again from data that is half rewritten.
      const kept = state.move ? (readJson(p.data)?.copies ?? []).find((e) => e.service === "hindsight" && e.done) ?? null : null;
      await dropCopies({ keep: kept });
      const all = await listServices();
      for (const c of components) {
        if (!all.includes(c.service)) {
          if (c.service === "hindsight" && state.move) throw new UpdateError(`Hindsight's embedding model moves from ${state.move.from} to ${state.move.to}, and Hindsight is not a service of this project: nothing could re-embed its vectors`);
          continue;
        }
        const reembed = c.service === "hindsight" && state.move !== null;
        const url = c.service === "hindsight" ? outsideUrl() : null;
        if (url) {
          await moveOutside(c, url, { reembed, kept });
          continue;
        }
        let volume = await mountedVolume(c);
        // A container that is gone leaves its volume: the project's own name for it.
        if (!volume && reembed && hindsightVolume() && (await docker(["volume", "inspect", hindsightVolume()])).code === 0) volume = hindsightVolume();
        if (!volume) {
          if (reembed) throw new UpdateError(`Hindsight's embedding model moves from ${state.move.from} to ${state.move.to}, and its data volume cannot be found (no ${c.container} mounts one, and ${hindsightVolume() ?? "the project's volume"} does not exist): it would start on vectors of the other model`);
          say(`${c.service}: ${imageLabel(c.from)} to ${imageLabel(c.to)}, but there is no ${c.container} with its data in a volume here: nothing to copy`);
          continue;
        }
        // A re-embed container left by an updater that was killed writes into the volume: gone before anything copies it or puts a copy over it.
        if (reembed) await docker(["rm", "-f", REEMBED_CONTAINER]);
        let entry = reembed && kept?.volume === volume ? kept : null;
        if (entry) {
          say(`${c.service}: the copy ${entry.copy} an earlier run finished is kept (${entry.phase ?? "copied"}); ${volume} is not copied again`);
          await docker(["stop", "-t", "60", c.container]);
        } else {
          const startedAt = io.now();
          say(`${c.service}: ${c.from === c.to ? `${imageLabel(c.to)} stays, its embedding model moves` : `${imageLabel(c.from)} to ${imageLabel(c.to)}; the new image migrates ${c.what} when it starts`}, so ${c.container} stops and the volume ${volume} is copied aside first`);
          // Again, for the volume the preflight could not tell was Hindsight's to move; here the files are in place, so a failure is recovered from like any other.
          if (reembed) await roomFor(c.from, volume, { refuse: false });
          entry = { service: c.service, container: c.container, volume, copy: snapshotVolume(volume), done: false };
          state.copies.push(entry);
          saveCopies();
          await must(["stop", "-t", "60", c.container], `stopping ${c.container} to copy its data`);
          await must(["volume", "create", "--label", `${COPY_LABEL}=${volume}`, entry.copy], `creating the volume ${entry.copy}`);
          await must(copyVolumeArgs(volume, entry.copy, target.images.services), `copying ${volume} to ${entry.copy}`);
          entry.done = true;
          entry.phase = "copied";
          saveCopies();
          say(`${c.service}: ${volume} copied to ${entry.copy} in ${Math.round((io.now() - startedAt) / 1000)} s`);
        }
        // The image that made the data is the one that rewrites it: the new one has not migrated it yet.
        if (reembed) await reembedData(c, entry, volume, volume);
      }
    },

    async volumes() {
      const { project, volumes } = composeVolumes(readFileSync(compose, "utf8"));
      if (!project || !volumes.length) return;
      const done = await labelVolumes({ docker, project, volumes, image: target.images.services, restartable: replaceableServices(await listServices()), journal, say });
      if (done.repaired.length) say(`volumes made again with the project's labels: ${done.repaired.join(", ")}; ${done.removed.length ? `${done.removed.join(", ")} start again with the services` : "no container had to be removed"}`);
    },

    async services() {
      const all = await listServices();
      const list = replaceableServices(all);
      say(`replacing the services the release changed (${list.length} looked at)`);
      state.replaced = list;
      state.dataStarted = state.copies.length > 0;
      // A release from before the activator (a rollback goes to one) has no such service, and the activator that is still running holds the addresses the request-only services listen on there.
      for (const name of ACTIVATOR_SERVICES) if (!all.includes(name)) await removeServiceContainers(name);
      await composeMust([], ["up", "-d", "--no-deps", ...list], "replacing the services");
      await waitServicesHealthy(state.replaced);
      // Upstream's re-embed leaves a guard that refuses a vector from a server on another model. It comes off now that the one that runs is on the new one, not before: with it, nothing could write
      // in between.
      const copy = state.copies.find((c) => c.service === "hindsight");
      if (state.reembedded && copy?.phase !== "finished") {
        say("Hindsight answers on the new embedding model: the re-embed's write guard is removed");
        await must(finishArgs(), "removing the re-embed's write guard from Hindsight");
        if (copy) {
          copy.phase = "finished";
          saveCopies();
        }
      }
    },

    async browsers() {
      await browsersOnto("the release's browser image");
    },

    async "direct-swap"() {
      await docker(["rm", "-f", SWITCH_CONTAINER, NEXT_CONTAINER]);
      await composeMust([], ["up", "-d", "--no-deps", "--remove-orphans", "api"], "making the head again");
      await waitHealthy(DOOR_PORT, "the head");
    },

    async candidate() {
      state.candidate = true;
      await phase("starting the next head", () => composeMust(["head-next"], ["up", "-d", "--no-deps", "api-next"], "starting the next head"));
      await phase("waiting for the next head to answer", () => waitHealthy(NEXT_PORT, "the next head"));
      await phase("reading the next head's page and configuration", () => probeHead(NEXT_PORT));
      // The agents (the voices, with the tools of the release) are synced through the next head; when that changes which agent a voice opens, it starts again (`specAgents`).
      const yaml = join(L.state, "librechat.yaml");
      const read = () => (existsSync(yaml) ? readFileSync(yaml, "utf8") : "");
      const was = read();
      // The tool schemas of a stdio server are read by running it inside a head (`tool-cost.mjs`): the next head, whose image carries the release's
      // servers. Read in the running head, a tool the release adds to a stdio server (a new shim flag) is missing and its voice cannot be priced.
      const synced = await phase("syncing the agents", () => runIn(target.images.services, cli(["sync", "--tenant", L.tenantId, "--write"]), { ...imageEnv(target.images), LIBRECHAT_URL: `http://127.0.0.1:${NEXT_PORT}`, LIBRECHAT_CONTAINER: NEXT_CONTAINER }, { onLine: syncLine }));
      if (synced.code !== 0) throw new UpdateError(`the sync of the agents through the next head failed (exit ${synced.code}): ${tail(synced)}`);
      // The head's roles follow the tenant file on every update, through the next head: a release that adds or changes a permission bit (a capability
      // such as `sharing`) reaches the role documents here, not only when someone next changes a role in Settings (1.0.0-rc.53 shipped sharing off).
      const roles = await phase("syncing the roles", () => runIn(target.images.services, ["node", "src/render/sync-roles.mjs", "--write"], { ...imageEnv(target.images), VERA_TENANT_DIR: L.tenantDir, LIBRECHAT_URL: `http://127.0.0.1:${NEXT_PORT}` }));
      if (roles.code !== 0) throw new UpdateError(`the sync of the roles through the next head failed (exit ${roles.code}): ${tail(roles)}`);
      say(`the head's roles: ${(roles.stdout || "").trim().split("\n").at(-1) || "synced"}`);
      if (specAgents(read()) !== specAgents(was)) {
        say("the sync changed which head agent one of the agents opens: the next head starts again");
        await phase("restarting the next head", async () => {
          await must(["restart", NEXT_CONTAINER], "restarting the next head");
          await waitHealthy(NEXT_PORT, "the next head");
        });
      }
    },

    async switch() {
      if (state.layout === "direct") {
        // No door yet: the head that answered on 3080 stops to free it, the door takes the port, and the next head, already proven, is what it forwards to. The one gap of an update.
        say(`the door is put up in front of the head on ${NEXT_PORT}`);
        writeSwitch(L.state, NEXT_PORT);
        await composeMust([], ["stop", "api"], "stopping the head to put the door in its place");
        await composeMust([], ["up", "-d", "--no-deps", DOOR_SERVICE], "starting the door");
        await confirmDoor(NEXT_PORT);
        return;
      }
      await moveDoor(NEXT_PORT);
    },

    async check() {
      const codes = [];
      for (let attempt = 1; attempt <= opts.doctorAttempts; attempt++) {
        const r = await phase(`doctor, attempt ${attempt} of ${opts.doctorAttempts}`, () => runIn(target.images.services, cli(["doctor", "--tenant", L.tenantId, "--compose", compose]), imageEnv(target.images)));
        codes.push(r.code);
        if (r.code === 0) break;
        say(`doctor failed (attempt ${attempt} of ${opts.doctorAttempts}): ${doctorWhy(r)}`);
        if (checkVerdict(codes, { attempts: opts.doctorAttempts }).retry) {
          write();
          await io.sleep(opts.doctorPauseSeconds * 1000);
        }
      }
      const verdict = checkVerdict(codes, { attempts: opts.doctorAttempts });
      if (!verdict.pass) throw new UpdateError(`the installation did not pass \`doctor\` with the new release (${verdict.attempts} attempt(s))`, { code: "check" });
      say("doctor passes with the new release answering");
    },

    async "drain-old"() {
      if (state.layout === "direct") return;
      await endStreams(HEAD_CONTAINER, "the head that was running");
      await drain(HEAD_PORT, "the head that was running");
    },

    async "replace-head"() {
      const next = readLine(join(L.state, "image.next"));
      if (!next) throw new UpdateError("there is no next head image on record");
      writeFileSync(join(L.state, "image"), `${next}\n`);
      rmSync(join(L.state, "image.next"), { force: true });
      writeFileSync(join(L.state, "image.base"), `${target.images.head ?? ""}\n`);
      await renderOwn();
      await composeMust([], ["up", "-d", "--no-deps", "api"], "replacing the head");
      await waitHealthy(HEAD_PORT, "the replaced head");
      await probeHead(HEAD_PORT);
      const follow = headImageServices(await listServices());
      if (follow.length) await composeMust([], ["up", "-d", "--no-deps", ...follow], "replacing the services that name the head's image");
    },

    async "switch-back"() {
      await moveDoor(HEAD_PORT);
    },

    async "drain-next"() {
      await endStreams(NEXT_CONTAINER, "the next head");
      await drain(NEXT_PORT, "the next head");
      await composeMust(["head-next"], ["rm", "-sf", "api-next"], "removing the next head");
      state.candidate = false;
    },

    // The coding agents' services the previous release ran and this one does not (`retire-agents.mjs`): removed once, after the working runs end (a bounded wait), and nothing to do on an installation
    // that has none. A removal the engine refuses is said and left for the next update: the release is in place either way.
    async "retire-agents"() {
      // The Cloudflare tunnel's container too, which no compose file names any more and no `up` stops.
      await retireTunnel({ docker, stateDir: L.state, say });
      await retireAgents({
        docker,
        project: "vera",
        svcHome: L.svcHome,
        stateDir: L.state,
        socketsDir: join(L.root, "run", "sockets", "agents"),
        waitSeconds: opts.retireWaitSeconds,
        say,
        sleep: io.sleep,
        now: io.now,
        progress: (working) => write({ agentsRunning: working }),
      });
    },

    async finish() {
      dropKeptCopies();
      // The stamp says the vectors are the new model's only now, and before the copy that could put the old ones back is removed and before the record that says the release stays.
      commitStamp();
      await dropCopies();
      writeJson(p.release, recordOf());
      // The release two back is no longer one a rollback goes to: its images are removed (an image still in use stays: the engine refuses).
      const keep = new Set([...Object.values(target.images), ...Object.values(before.images ?? {}), recordOf().overlay, before.overlay].filter(Boolean));
      const gone = state.twoBack;
      for (const ref of [...Object.values(gone?.images ?? {}), gone?.overlay].filter((r) => r && !keep.has(r))) await docker(["image", "rm", ref]);
      rmSync(p.rollbackSource, { recursive: true, force: true });
      rmSync(p.earlier, { recursive: true, force: true });
      await dropBackups({ docker, journal, say });
    },
  };

  const recordOf = () => ({ version: target.version, images: target.images, overlay: readLine(join(L.state, "image")), installedAt: new Date(io.now()).toISOString(), ...(state.reembedded ? { reembedded: true } : {}), ...(embeddingOf(hindsightEnvText()) ? { embedding: embeddingOf(hindsightEnvText()) } : {}) });

  // ---- recovery ---------------------------------------------------------------------------------------------------------------
  const ops = {
    async "restore-files"() {
      restoreSnapshot({ state: L.state, installEnvFile: L.installEnv, product: L.product });
      await pointBrowserAt(before.images.browser).catch(() => {});
    },
    async "render-previous"() {
      // `previous/` still names the release being put back: what it returns to is set aside, and the render is told, so that nothing it decides by that record flips at the next one.
      await renderWith(before.images, { [KEPT_RECORD]: join(plan.kind === "rollback" ? p.rollbackSource : p.earlier, "release.json") });
    },
    async "restore-data"() {
      // A volume the update was putting back in its labelled copy when it failed is finished first: the services of the release put back start on it afterwards, and none may start on half of it.
      await finishInterrupted({ docker, image: target.images.services, journal, say });
      // Only a copy that was finished, and only when the new image may have started on the volume: the service is stopped, so nothing writes while the copy goes back.
      // A database an earlier run left half put back is finished whatever failed now: services start on it next.
      if (!state.dataStarted) {
        await finishDatabaseRestore();
        return;
      }
      for (const c of state.copies.filter((entry) => entry.done)) {
        if (c.dump) {
          await loadDump(c);
          continue;
        }
        const startedAt = io.now();
        say(`${c.service}: ${c.volume} is put back from ${c.copy}`);
        // A re-embed container still at work on the volume would write into it while the copy goes back.
        if (c.service === "hindsight") await docker(["rm", "-f", REEMBED_CONTAINER]);
        await docker(["stop", "-t", "60", c.container]);
        await must(copyVolumeArgs(c.copy, c.volume, target.images.services), `putting ${c.volume} back from ${c.copy}`);
        say(`${c.service}: its data is as it was before the update (${Math.round((io.now() - startedAt) / 1000)} s)`);
      }
    },
    async "services-previous"() {
      // Never Hindsight on half a database, whichever step failed: a load that fails here ends the recovery with it stopped.
      await finishDatabaseRestore();
      const all = await listServices();
      // A service the release added has no place in the release put back: its container would be left running, unhealthy and unknown to that release's `doctor`. It goes first: the activator the
      // release added holds the addresses the request-only services listen on in the release put back.
      const added = (state.replaced ?? []).filter((name) => !all.includes(name));
      for (const name of added) await removeServiceContainers(name);
      await composeMust([], ["up", "-d", "--no-deps", ...replaceableServices(all)], "putting the services back");
    },
    async "browsers-previous"() {
      // Best effort: the previous release is back and answering, and a browser that stays on the newer image is started again from the tag when it is asked for.
      await browsersOnto("the previous release's browser image").catch((err) => say(`a browser could not be put back on the previous image: ${err.message}`));
    },
    async "discard-candidate"() {
      await docker([...baseCompose(["head-next"]), "rm", "-sf", "api-next"]);
      state.candidate = false;
    },
    async "door-to-head"() {
      await moveDoor(HEAD_PORT);
    },
    async "remove-door"() {
      await docker([...baseCompose([]), "rm", "-sf", DOOR_SERVICE]);
    },
    async "recreate-head"() {
      await composeMust([], ["up", "-d", "--no-deps", "api"], "starting the head that was running");
      await waitHealthy(state.layout === "direct" ? DOOR_PORT : HEAD_PORT, "the head that was running");
    },
  };

  /** Once the release's services are the ones running, they ask the broker for their keys: the copies the render kept for the ones before them go. */
  function dropKeptCopies() {
    if (plan.kind !== "update") return;
    try {
      dropAskedCopies(loadTenant(L.tenantDir), { outDir: L.state });
    } catch (error) {
      say(`the copies of what services now ask for were not removed (the next render does it): ${error.message}`);
    }
  }

  // ---- the run ----------------------------------------------------------------------------------------------------------------
  let at = "resolve";
  const finished = () => new Date(io.now()).toISOString();
  try {
    write({ step: "resolve", phase: phaseOf("resolve") });
    await steps.resolve();
    for (const step of stepsFor({ kind: plan.kind, direct: state.direct })) {
      if (step === "resolve") continue;
      at = step;
      write({ step, phase: phaseOf(step), detail: null });
      await steps[step]();
    }
    write({ step: "finish", phase: "done", detail: null, outcome: "done", message: null, agentsRunning: 0, finishedAt: finished() });
    say(`${plan.kind === "rollback" ? "rolled back" : "updated"} to ${target.version ?? "the earlier release"}`);
    return { outcome: "done", message: null };
  } catch (err) {
    const message = err.message ?? String(err);
    say(`${at} failed: ${message}`);
    if (failureKeepsRelease(at)) {
      // The head and the services run the release already; what is left is the retirement of the coding agents' services, which the next update tries again.
      let stampFailure = "";
      try {
        commitStamp();
      } catch (stampErr) {
        // The status still says how this ended. Until the stamp is written (`update/hindsight-embedding.json`, the model of the rendered `hindsight.env`) a render refuses.
        stampFailure = `; the stamp of Hindsight's embedding model could not be written (${stampErr.message}): until it is, a render by hand is refused`;
        say(`the stamp could not be written: ${stampErr.message}`);
      }
      dropKeptCopies();
      writeJson(p.release, recordOf());
      await dropCopies().catch(() => {});
      write({ outcome: "failed", message: `${message}${stampFailure}`, finishedAt: finished() });
      return { outcome: "failed", message: `${message}${stampFailure}` };
    }
    const wanted = recoveryOps(at, { layout: state.layout });
    if (err.code === "refused" || err.code === "busy" || !state.files) {
      write({ outcome: "failed", message, finishedAt: finished() });
      return { outcome: "failed", message };
    }
    write({ phase: "starting", step: "recovery", detail: null, message: `going back: ${message}` });
    say(`going back to ${before.version ?? "the release this came from"}: ${wanted.join(", ") || "nothing to undo"}`);
    try {
      for (const op of wanted) {
        say(`recovery: ${op}`);
        await ops[op]();
      }
      await dropCopies();
      // An update that did not stay is not one a rollback goes back before: `previous/` is what it was (or nothing, when no earlier update had stayed).
      const earlier = plan.kind === "rollback" ? p.rollbackSource : p.earlier;
      rmSync(p.previousDir, { recursive: true, force: true });
      if (existsSync(earlier)) cpSync(earlier, p.previousDir, { recursive: true });
      rmSync(p.earlier, { recursive: true, force: true });
      rmSync(p.rollbackSource, { recursive: true, force: true });
      // What this run pulled and built for a release that did not stay is of no use to the installation: removed, unless it is also what runs or what a rollback goes to.
      const keep = new Set([...Object.values(before.images ?? {}), before.overlay, ...Object.values(previousRecord(L.state)?.images ?? {}), previousRecord(L.state)?.overlay].filter(Boolean));
      for (const ref of [...Object.values(target.images), state.built].filter((r) => r && !keep.has(r))) await docker(["image", "rm", ref]);
      const outcome = wanted.length ? "rolled-back" : "failed";
      write({ outcome, message, finishedAt: finished() });
      return { outcome, message };
    } catch (undo) {
      const final = `${message}; putting the installation back failed at ${undo.message}. The head that was running was not stopped before the new one passed its check; \`veractl rollback\`, or the previous release's install.sh, restores the rest`;
      say(final);
      write({ outcome: "failed", message: final, finishedAt: finished() });
      return { outcome: "failed", message: final };
    }
  } finally {
    clearInterval(beat);
    quiet();
    rmSync(p.lock, { force: true });
  }
}
