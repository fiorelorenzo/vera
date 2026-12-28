// `veractl version`, `veractl update` and `veractl rollback` (docs/operate/running.md, "Updating, rolling back and the version"). Like `install`, `backup` and `restore` they parse their own
// arguments; `install.sh version|update|rollback` runs them in a container of the installation's own services image with its root and the engine's socket, which is also
// how the Settings service runs them (through its Docker guard, `update/helper.mjs`).
//
// `update` is two processes. The first (this one, in the image that runs now) reads which release, refuses what cannot work, pulls its images by digest with the
// installation's registry login and writes the plan. The second is the same command with `--apply`, started in a container of the RELEASE'S OWN services image
// (`update/run.mjs`): the code that does an update is the code of the release being put in place, so a fix to the way an update works ships in the release it fixes, and a
// rollback is done by the release it returns to. A rollback is the same two steps with the release it replaced as the target.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { layoutFor } from "./install.mjs";
import { realExec } from "./cli.mjs";
import { tenantsUnder } from "./backup/context.mjs";
import { containerArgs } from "./update/container.mjs";
import { releaseDesktopImage } from "./desktop-image.mjs";
import { installSettings, installationInfo, isNewer, newestOf, registryOf } from "./update/info.mjs";
import { REGISTRY_LOGIN, pullLogin, readRegistryLogin, withDockerLogin } from "./update/login.mjs";
import { writeSecretFile } from "./secrets.mjs";
import { DEFAULTS, UpdateError, runUpdate } from "./update/run.mjs";
import { installationPulls, updateRefusal, validateRelease } from "./update/release.mjs";
import { appendLog, previousRecord, readJson, updatePaths, writeJson } from "./update/state.mjs";
import { rollbackRefusal } from "./update/data.mjs";
import { LEGACY_EMBEDDING, needsReembed } from "./update/reembed.mjs";
import { STEPS, stepsFor } from "./update/plan.mjs";

export const UPDATE_USAGE = `usage: veractl version [--check] [--json] [--root <dir>] [--tenant <id>]
       veractl update [--to <version>] [--dry-run] [--drain <seconds>] [--root <dir>] [--tenant <id>]
       veractl rollback [--allow-downtime] [--dry-run] [--root <dir>] [--tenant <id>]

  version     what this installation runs; with --check, the newest release the registry offers
  update      put the newest release (or --to <version>) in place: the head keeps answering the whole time, and the installation goes back by itself when its own check fails
  rollback    go back to the release the last update replaced (the same way: nothing is lost, the head keeps answering)
  --drain <seconds>        how long the head that was running may finish what it was asked before it stops (default ${DEFAULTS.drainSeconds})`;

export class UsageError extends Error {}

const VALUE = { "--to": "to", "--root": "root", "--tenant": "tenant", "--drain": "drain" };
const SWITCH = { "--check": "check", "--json": "json", "--dry-run": "dryRun", "--allow-downtime": "allowDowntime", "--apply": "apply", "--from-settings": "fromSettings", "--help": "help", "-h": "help" };

/** @param {string} command - `version`, `update` or `rollback` @param {string[]} argv */
export function parseUpdateArgs(command, argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (VALUE[arg]) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      opts[VALUE[arg]] = value;
      i += 1;
    } else if (SWITCH[arg]) opts[SWITCH[arg]] = true;
    else throw new UsageError(`unknown option ${arg}`);
  }
  if (opts.drain !== undefined && !/^\d+$/.test(opts.drain)) throw new UsageError("--drain is a number of seconds");
  if (opts.to !== undefined && command !== "update") throw new UsageError(`${command} does not take --to`);
  if (opts.allowDowntime && command !== "rollback") throw new UsageError("--allow-downtime belongs to rollback");
  if (opts.check && command !== "version") throw new UsageError("--check belongs to version");
  return opts;
}

/** The root and the tenant an installation is, from the options, else the environment, else the one tenant under the root. */
export function locate(opts, env) {
  const root = resolve(opts.root ?? env.VERA_ROOT ?? "/srv/vera");
  let id = opts.tenant;
  if (!id) {
    const ids = tenantsUnder(layoutFor(root, "x").tenantsRoot);
    if (ids.length === 0) throw new UsageError(`no installation under ${root} (no tenant in ${layoutFor(root, "x").tenantsRoot}): pass --root`);
    if (ids.length > 1) throw new UsageError(`${root} holds several tenants (${ids.join(", ")}): pass --tenant <id>`);
    [id] = ids;
  }
  const L = { ...layoutFor(root, id), tenantId: id };
  if (!existsSync(join(L.state, "compose.env"))) throw new UsageError(`${root} is not an installation made by \`veractl install\` (no ${join(L.state, "compose.env")}): there is nothing here to update`);
  return L;
}

const sentence = (record) => (record.version ? `${record.version}` : "no version (installed before releases had one)");

/** `veractl version`. */
export async function runVersion(opts, { env, log }) {
  const L = locate(opts, env);
  const installEnv = installSettings(L.installEnv, env);
  const info = installationInfo({ state: L.state, installEnv });
  let newest = null;
  if (opts.check) {
    const registry = registryOf({ installEnv, credentialDir: L.credentialDir, env });
    newest = registry ? await newestOf(registry) : { error: "this installation names no registry (VERA_REGISTRY in install.env)" };
  }
  if (opts.json) {
    log(JSON.stringify({ running: info.running, previous: info.previous ? { version: info.previous.version } : null, newest: newest?.version ?? null, newer: newest?.version ? isNewer(info.running.version, newest.version) : null, error: newest?.error ?? null, status: info.status }, null, 2));
    return 0;
  }
  log(`Running ${sentence(info.running)}${info.running.installedAt ? `, since ${info.running.installedAt}` : ""}`);
  for (const [kind, ref] of Object.entries(info.running.images ?? {})) log(`  ${kind.padEnd(9)} ${ref}`);
  if (info.previous) log(`A rollback returns to ${sentence(info.previous)}.`);
  if (info.status) log(`The last ${info.status.kind}${info.status.to ? ` to ${info.status.to}` : ""}: ${info.status.outcome}${info.status.message ? ` (${info.status.message})` : ""}.`);
  if (newest?.error) log(`Could not look for a newer release: ${newest.error}`);
  else if (newest) log(newest.version ? (isNewer(info.running.version, newest.version) ? `${newest.version} is available: \`veractl update\`.` : `${newest.version} is the newest release published: this installation is up to date.`) : "No release is published yet.");
  return 0;
}

/**
 * `fetchImpl` with a deadline for a caller that names none: the update's health probes ask a local port and want an answer in seconds. A caller that brings its own `signal` (the
 * browsers step waits minutes for a Chrome to start) keeps it: the 10 s deadline replacing it aborted a browser's start about ten seconds in, whatever deadline the step meant.
 */
export const withDefaultTimeout = (fetchImpl, ms) => (url, init) => fetchImpl(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(ms) });

const realIo = (log) => ({
  log,
  exec: realExec,
  fetch: withDefaultTimeout(fetch, 10_000),
  load: () => ({ load1: loadavg()[0], cpus: cpus().length }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  releaseImage: releaseDesktopImage,
  procNet: async () => ["/proc/net/tcp", "/proc/net/tcp6"].map((f) => (existsSync(f) ? readFileSync(f, "utf8") : "")),
});

const dockerGidOf = (env) => env.DOCKER_GID || (existsSync("/var/run/docker.sock") ? String(statSync("/var/run/docker.sock").gid) : "0");
const EXIT = { done: 0, failed: 1, "rolled-back": 1, waiting: 3 };

/**
 * `veractl update` and `veractl rollback`, the first process: which release, the pull, the plan, and then the second process in the release's own image.
 * @param {"update" | "rollback"} kind
 * @param {{ env: NodeJS.ProcessEnv, log: (line: string) => void, io?: ReturnType<typeof realIo> }} deps
 */
/** `sandbox.chrome` of the tenant file as it is written: a file that does not read is one that asks for nothing. */
/** Which of the large images the installation turned on (`installationPulls`). */
function largeImagesOn(tenantDir) {
  try {
    const tenant = parseYaml(readFileSync(join(tenantDir, "tenant.yaml"), "utf8"));
    return { sandboxChrome: tenant?.sandbox?.chrome === true, desktop: tenant?.features?.desktop === true };
  } catch {
    return {};
  }
}

/** Whether the release that runs now moved Hindsight's embedding model: it says so, or the model its record names is not the one the release before it ran (a record from before the model was written down ran the image's own). */
const movedEmbedding = (running, previous) => running.reembedded === true || (typeof running.embedding === "string" && running.embedding !== (previous?.embedding ?? LEGACY_EMBEDDING));

export async function runStart(kind, opts, { env, log, io = realIo(log) }) {
  const L = locate(opts, env);
  const p = updatePaths(L.state);
  const installEnv = installSettings(L.installEnv, env);
  const info = installationInfo({ state: L.state, installEnv });
  const say = (line) => {
    log(line);
    try { appendLog(L.state, `${new Date().toISOString()} ${line}`); } catch { /* the log is a courtesy */ }
  };
  const id = randomBytes(8).toString("hex");
  const startedAt = new Date().toISOString();
  const status = (patch) => writeJson(p.status, { id, kind, to: null, from: info.running.version, startedAt, finishedAt: null, phase: "starting", step: "resolve", outcome: "running", message: null, agentsRunning: 0, heartbeat: new Date().toISOString(), ...patch });
  const refuse = (message) => {
    // A refusal before anything started is not an update that ran: it leaves the last one's status where it was, unless it was asked for from Settings, which has no terminal to say it in.
    if (opts.fromSettings) status({ outcome: "failed", message, finishedAt: new Date().toISOString() });
    throw new UpdateError(message, { code: "refused" });
  };

  const last = readJson(p.status);
  // A status the Settings service wrote while it starts this process (`launching`) is this very run, not another.
  if (last?.outcome === "running" && last.launching !== true && Date.now() - Date.parse(last.heartbeat ?? 0) < 120_000) throw new UpdateError("an update is already running (its progress is in the Settings area, or in `veractl version`)", { code: "busy" });

  let target;
  const registry = registryOf({ installEnv, credentialDir: L.credentialDir, env });
  if (kind === "rollback") {
    const previous = previousRecord(L.state);
    if (!previous) refuse("there is no earlier release to go back to (no update has replaced one)");
    // A service whose image migrates its data when it starts (OpenWA, Hindsight) is not put back on an older image over data the newer one migrated, and a rollback keeps no copy of it.
    // Said here, by the image that runs now: the rollback itself runs in the older release's image, which does not know to ask.
    const text = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
    const why = rollbackRefusal(text(join(L.product, "deploy/compose/compose.yml")), text(join(p.previousDir, "product/deploy/compose/compose.yml")), { leaving: info.running.version, reembedded: movedEmbedding(info.running, previous) });
    if (why) refuse(why);
    target = { version: previous.version, images: previous.images };
  } else {
    if (!registry) refuse("this installation names no registry to read releases from (VERA_REGISTRY in install.env): `install.sh update` takes --registry");
    let found;
    try {
      found = opts.to ? await registry.release(opts.to) : await registry.newest();
    } catch (err) {
      refuse(`could not read the release: ${err.message}`);
    }
    if (!found) refuse("no release is published in the registry yet");
    const release = validateRelease(found.release);
    const why = updateRefusal(info.running.version, release, { allowSame: needsReembed(L.state) });
    if (why) refuse(why);
    target = { version: release.version, images: release.images, from: release.from };
  }

  const options = { ...(opts.drain ? { drainSeconds: Number(opts.drain) } : {}), ...(opts.allowDowntime ? { allowDowntime: true } : {}) };
  const order = stepsFor({ kind });
  if (opts.dryRun) {
    say(`[dry-run] ${kind} ${sentence(info.running)} -> ${target.version ?? "the earlier release"}`);
    for (const [name, ref] of Object.entries(target.images)) say(`[dry-run] ${name}: ${ref}`);
    say(`[dry-run] steps: ${order.join(", ")}`);
    say(`[dry-run] phases: ${[...new Set(order.map((s) => STEPS.find((x) => x.id === s).phase))].join(", ")}`);
    return 0;
  }

  mkdirSync(p.dir, { recursive: true });
  status({ to: target.version, phase: "pulling", step: "pull" });
  const large = largeImagesOn(L.tenantDir);
  // The login the person gave this run, else the one the installer kept. A login given here is kept for the next release and for the Settings area.
  const given = env.VERA_REGISTRY_USER && env.VERA_REGISTRY_TOKEN ? { user: env.VERA_REGISTRY_USER, token: env.VERA_REGISTRY_TOKEN } : null;
  const kept = readRegistryLogin(L.credentialDir);
  if (given && (kept?.user !== given.user || kept?.token !== given.token)) writeSecretFile(join(L.credentialDir, REGISTRY_LOGIN), `user: ${given.user}\ntoken: ${given.token}`);
  try {
    const login = await pullLogin({ registry: installEnv.VERA_REGISTRY, credentialDir: L.credentialDir, env });
    await withDockerLogin({ registry: installEnv.VERA_REGISTRY, login, exec: io.exec }, async (dockerEnv) => {
      for (const [name, ref] of Object.entries(target.images)) {
        if (!installationPulls(name, large)) continue;
        if ((await io.exec("docker", ["image", "inspect", ref])).code === 0) continue;
        say(`pulling ${name}: ${ref}`);
        const r = await io.exec("docker", ["pull", ref], { env: dockerEnv });
        if (r.code === 0) continue;
        // An experimental image keeps no update back: the `up` of the new release tries it again, and says why desktops do not open.
        if (name === "desktop") say(`warning: pulling ${ref} failed: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
        else throw new UpdateError(`pulling ${ref} failed: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
      }
    });
  } catch (err) {
    status({ to: target.version, outcome: "failed", message: err.message, finishedAt: new Date().toISOString() });
    throw err;
  }

  writeJson(p.plan, { id, kind, target, options });
  say(`${kind === "rollback" ? "going back to" : "updating to"} ${target.version ?? "the earlier release"}: the release's own image runs the rest`);
  const args = containerArgs({ root: L.root, image: target.images.services, gid: dockerGidOf(env), env: installEnv.VERA_REGISTRY ? { VERA_REGISTRY: installEnv.VERA_REGISTRY } : {}, argv: ["node", "src/cli/bin/veractl.mjs", "update", "--apply", "--root", L.root, "--tenant", L.tenantId] });
  const result = await io.exec("docker", args, { inherit: true });
  if (result.code === 0) return 0;
  // 3 is "the release is in place, the agent service waits"; any other code is the second process failing to run at all or an outcome that is not done.
  return result.code;
}

/** The second process: runs the plan the first one wrote, with the code of the image it runs in. */
export async function runApply(opts, { env, log, io = realIo(log), migrations }) {
  const L = locate(opts, env);
  const p = updatePaths(L.state);
  const plan = readJson(p.plan);
  if (!plan) throw new UsageError(`there is no plan to apply (${p.plan})`);
  const result = await runUpdate({ layout: L, plan, io, env: { VERA_REGISTRY: installSettings(L.installEnv, env).VERA_REGISTRY ?? "", DOCKER_GID: dockerGidOf(env) }, migrations });
  log(`${plan.kind}: ${result.outcome}${result.message ? ` (${result.message})` : ""}`);
  return EXIT[result.outcome] ?? 1;
}

/**
 * @param {"version" | "update" | "rollback"} command
 * @param {string[]} argv - the arguments after the command
 */
export async function runUpdateCommand(command, argv, { env = process.env, log = console.log } = {}) {
  try {
    const opts = parseUpdateArgs(command, argv);
    if (opts.help) { log(UPDATE_USAGE); return 0; }
    if (command === "version") return await runVersion(opts, { env, log });
    if (opts.apply) return await runApply(opts, { env, log });
    return await runStart(command, opts, { env, log });
  } catch (err) {
    if (err instanceof UsageError) { console.error(`${err.message}\n\n${UPDATE_USAGE}`); return 2; }
    if (err instanceof UpdateError) { console.error(`${command}: ${err.message}`); return 1; }
    throw err;
  }
}

