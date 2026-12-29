// `veractl up --tenant <id> [--compose <path>] [--dry-run]`. Render everything, then
// bring the stack up, wait for health, sync, then doctor. The bring-up is `docker compose up -d`,
// recreating the containers (not restarting them: see the trap below), relying on Docker's own
// `restart: unless-stopped` for crash recovery.
//
// Trap this exists for (measured 2026-09-11 and again 2026-09-17): `docker compose restart`
// does NOT re-read `env_file`; only `docker compose up -d` recreates the container, which is
// why the initial bring-up above always recreates rather than restarts. The post-sync restart
// below is a different, routine step: `docker compose restart api` operates on the container directly.
import { holdMaintenance } from "../../shared/maintenance.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "./errors.mjs";
import { defaultOutDir, dropEarlierAccess, runRender } from "./render.mjs";
import { runSync } from "./sync.mjs";
import { avatarDigests, avatarsChanged, markAvatarsPending, uploadingPictures } from "./avatars.mjs";
import { runDoctor, composeFileFor } from "./doctor.mjs";
import { SERVICES_TIMEOUT_MS, listProjectServices, waitForServices } from "./compose-wait.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";
import { ensureSocketDirs } from "../../shared/sockets.mjs";
import { parseEnvFile } from "../../install/install.mjs";
import { realExec } from "../../install/cli.mjs";
import { completeReleaseRecord, fetchDesktopImage } from "../../install/desktop-image.mjs";
import { HEAD_CONTAINER, leftoverLocalAccounts, leftoverMessage } from "../../install/oidc-accounts.mjs";
import { bindOwner } from "../../install/owner-binding.mjs";
import { claimOutsideDatabase } from "../../install/update/database-stamp.mjs";
import { composeVolumes } from "../../install/update/volume-labels.mjs";
import { credentialRootFor, settingsKeyPath } from "../../render/render-env.mjs";
import { clientsDir as installClientsDir } from "../../tenant/install.mjs";
import { DOOR_SERVICE } from "../../install/update/plan.mjs";
import { SWITCH_CONTAINER } from "../../install/update/head-switch.mjs";
import { planRoll, RECREATE_HEAD, rollHead } from "./head-roll.mjs";

const SYNC_ROLES_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "render", "sync-roles.mjs");

/** Converges the head's roles and their members onto the tenant file (`src/render/sync-roles.mjs --write`); the head has to be up. Shared by `runUp` and `veractl apply --roles`. */
export function runSyncRoles({ tenantDir }, log = console.log, spawn = spawnSync) {
  log("running: node src/render/sync-roles.mjs --write");
  const result = spawn(process.execPath, [SYNC_ROLES_PATH, "--write"], { stdio: "inherit", env: { ...process.env, VERA_TENANT_DIR: tenantDir } });
  if (result.status !== 0) throw new CliError(`sync-roles.mjs exited ${result.status ?? "abnormally"}`, { exitCode: 1 });
}

// `/health` answers 200 on this LibreChat; `/api/health` is a 404 (measured at the first real `up`).
const HEALTH_URL = "http://127.0.0.1:3080/health";
const HEALTH_TIMEOUT_MS = 60000;

/** A new connector is inspected while the head takes a configuration: as long as the slowest one may take. */
const RELOAD_TIMEOUT_MS = 120_000;

/**
 * Asks the running head to take the configuration just rendered (`services/tenantConfigReload.js`). The head judges whether it
 * can; anything that is not its yes or its "this is invalid" (no key to ask with, a head of an earlier release, no answer) is a
 * reason to restart it, as before.
 * @returns {Promise<{ applied: boolean, invalid?: boolean, reason?: string }>}
 */
export async function askHeadToReload({ tenantId }, { fetchFn = fetch, keyPath, outDir = defaultOutDir(tenantId) } = {}) {
  let key;
  try {
    key = readFileSync(keyPath ?? settingsKeyPath(resolveTenant(tenantId).tenant, installClientsDir()), "utf8").trim();
  } catch {
    return { applied: false, reason: "there is no key to ask the head with" };
  }
  // What was rendered, so that a head that does not see this file says so instead of answering for another.
  const rendered = readOrNull(join(outDir, "librechat.yaml"));
  if (rendered === null) return { applied: false, reason: "there is no rendered configuration to take" };
  try {
    const res = await fetchFn(HEALTH_URL.replace(/\/health$/, "/api/tenant/config/reload"), { method: "POST", headers: { authorization: `Bearer ${key}`, "x-vera-config-sha256": createHash("sha256").update(rendered).digest("hex") }, signal: AbortSignal.timeout(RELOAD_TIMEOUT_MS) });
    const answer = res.ok ? await res.json().catch(() => null) : null;
    return typeof answer?.applied === "boolean" ? answer : { applied: false, reason: "the head cannot take a configuration while it runs" };
  } catch (error) {
    return { applied: false, reason: `the head did not answer (${error.message})` };
  }
}

/**
 * Brings the running head to the configuration as it is now: taken with no restart where the head says it can, restarted where
 * it cannot. One the head finds invalid stops here, and the head keeps the one it has.
 * @param {{ repoRoot: string, tenantId: string, compose?: string }} args
 * @param {{ ask?: Function, restart?: object, startedAt?: Function }} [deps] `restart` is `restartHead`'s own seams
 */
export async function refreshHead({ repoRoot, tenantId, compose }, log = console.log, { ask = askHeadToReload, restart, startedAt = headStartedAt } = {}) {
  const answer = await ask({ tenantId });
  if (answer.applied) {
    log("the head took the configuration with no restart");
    const outDir = defaultOutDir(tenantId);
    writeHeadConfig(outDir, { startedAt: startedAt(composeFileFor({ repoRoot, compose }), outDir), config: readOrNull(join(outDir, "librechat.yaml")) });
    return;
  }
  if (answer.invalid) throw new CliError(`the head keeps the configuration it has, the new one is invalid: ${answer.reason}`, { exitCode: 1 });
  log(`restarting the head: ${answer.reason}`);
  await restartHead({ repoRoot, tenantId, compose }, log, restart);
}

// `--env-file` here feeds compose's interpolation (VERA_STATE, LIBRECHAT_IMAGE, ...), not
// the container: the container reads librechat.env and secrets.env through the service's own
// `env_file:` entries in compose.yml. `--project-directory` keeps relative paths anchored on the
// state dir, and the `name:` in compose.yml keeps the project identity stable.
function composeProjectArgs(compose, outDir) {
  return ["compose", "-f", compose, "--project-directory", outDir, "--env-file", `${outDir}/compose.env`];
}

const CONFIG_HASH_LABEL = "com.docker.compose.config-hash";
/** The label of a head image that reads who holds which role from `live/access.json` (`deploy/overlay/Dockerfile`). */
const LIVE_ACCESS_LABEL = "com.vera.live-access";

/**
 * The `TENANT_ACCESS` the running head started with, when it reads members live: the label is its image's, the file is mounted
 * into it and the environment names it. Null otherwise, and whenever it cannot be told.
 */
export function runningHeadAccess(spawn = spawnSync) {
  const inspected = spawn("docker", ["inspect", "-f", "{{json .Config}}", HEAD_CONTAINER], { encoding: "utf8" });
  if (inspected.status !== 0) return null;
  try {
    const { Labels, Env } = JSON.parse(inspected.stdout);
    const variable = (name) => Env.find((each) => each.startsWith(`${name}=`))?.slice(name.length + 1);
    return Labels?.[LIVE_ACCESS_LABEL] === "1" && variable("VERA_ACCESS_FILE") ? JSON.parse(variable("TENANT_ACCESS")) : null;
  } catch {
    return null;
  }
}

/**
 * The `docker compose` calls (after the project's own arguments) that bring the project up. The door (`head-switch`, the head's address on 3080) is not left to compose's own
 * choice of what to recreate: compose also recreates a container when the image digest it recorded differs from the one the running Compose computes, and a Compose of another
 * version (the services image's, which the Settings service runs, against the host's that made the door) computes another one for the same multi-platform image. That recreate stops the
 * door for as long as it takes, and the Settings guard refuses it. An update leaves the door alone for the same reason (`plan.mjs`, `replaceableServices`), so the door is brought up on its
 * own: made when it is missing, started when it is stopped, and recreated only when its configuration (`config-hash`) is not the one it was made from.
 *
 * @param {{ services: string[], expected: string | null, live: string | null }} state the project's enabled services, the door's configuration hash as the compose file now says it, and the one on the running door
 * @returns {string[][]}
 */
export function upCalls({ services, expected, live }) {
  if (!services.includes(DOOR_SERVICE)) return [["up", "-d"]];
  const changed = expected != null && live != null && expected !== live;
  const door = ["up", "-d", "--no-deps", ...(changed ? [] : ["--no-recreate"]), DOOR_SERVICE];
  const others = services.filter((name) => name !== DOOR_SERVICE);
  return others.length > 0 ? [door, ["up", "-d", ...others]] : [door];
}

/** What `upCalls` needs, asked of compose and the daemon. A door that does not exist yet has no hash: `up` makes it. */
function readUpState(base, spawn) {
  const ask = (args) => spawn("docker", args, { encoding: "utf8" });
  const listed = ask([...base, "config", "--services"]);
  if (listed.status !== 0) throw new CliError(`docker compose config --services failed (exit ${listed.status}): ${String(listed.stderr ?? "").trim().slice(0, 300)}`, { exitCode: 1 });
  const services = String(listed.stdout).split("\n").map((line) => line.trim()).filter(Boolean);
  if (!services.includes(DOOR_SERVICE)) return { services, expected: null, live: null };
  const hash = ask([...base, "config", "--hash", DOOR_SERVICE]);
  const live = ask(["inspect", "-f", `{{index .Config.Labels "${CONFIG_HASH_LABEL}"}}`, SWITCH_CONTAINER]);
  return {
    services,
    expected: hash.status === 0 ? (String(hash.stdout).match(new RegExp(`^${DOOR_SERVICE}\\s+([0-9a-f]{64})$`, "m"))?.[1] ?? null) : null,
    live: live.status === 0 ? String(live.stdout).trim() || null : null,
  };
}

/** `docker compose up -d` for the project, the door by itself (`upCalls`). @returns {{ status: number | null }} the first call that failed, else the last one */
export function composeUp({ compose, outDir, log = console.log, spawn = spawnSync, except = [] }) {
  const base = composeProjectArgs(compose, outDir);
  let result = { status: 0 };
  const state = readUpState(base, spawn);
  const services = state.services.filter((name) => !except.includes(name));
  // With no door the one call names no service, which would take the excepted ones too: they are named instead.
  const calls = except.length > 0 && !services.includes(DOOR_SERVICE) ? [["up", "-d", ...services]] : upCalls({ ...state, services });
  for (const call of calls) {
    log(`running: docker ${[...base, ...call].join(" ")}`);
    result = spawn("docker", [...base, ...call], { stdio: "inherit" });
    if (result.status !== 0) break;
  }
  return result;
}

/** The services that are Hindsight or start it (`compose.yml`): left as they are while an outside memory database cannot be asked. */
const HINDSIGHT_SERVICES = ["hindsight", "memory-map"];

/** `claimOutsideDatabase` for `up`, with its `docker` run here. @returns {Promise<string | null>} why the database could not be asked, or null */
export async function claimMemoryDatabase({ tenantId, compose, outDir }, log = console.log, { spawn = spawnSync } = {}) {
  const exec = async (args, { env } = {}) => {
    const result = spawn("docker", args, { encoding: "utf8", env: { ...process.env, ...env } });
    return { code: result.status ?? 1, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? result.error?.message ?? "") };
  };
  const project = existsSync(compose) ? composeVolumes(readFileSync(compose, "utf8")).project ?? "vera" : "vera";
  try {
    return await claimOutsideDatabase({ state: outDir, tenantId, composeArgs: composeProjectArgs(compose, outDir), project, exec, log });
  } catch (err) {
    throw new CliError(`${err.message}. Nothing was started`, { exitCode: 1 });
  }
}

/** The head's compose service. No other service depends on it, so the others can be brought up without it. */
const HEAD_SERVICE = "api";

/**
 * Whether `up -d` would make the head's container again, asked of compose itself: its dry run prints the line a real `up` would. The hashes cannot be compared by hand,
 * since `config --hash` never equals the container's label for a service with an `env_file` (measured on Compose 5.1.4), and a hash says nothing about a new image.
 */
function headWouldBeRecreated(base, spawn, log) {
  const dry = spawn("docker", [...base, "up", "--dry-run", "-d", "--no-deps", HEAD_SERVICE], { encoding: "utf8" });
  if (dry.status !== 0) {
    log(`warning: docker compose up --dry-run failed (exit ${dry.status}): ${String(dry.stderr ?? "").trim().slice(0, 300)}; bringing the project up without asking whether the head would be recreated`);
    return false;
  }
  return new RegExp(`Container ${HEAD_CONTAINER}\\s+Recreate(\\s|$)`, "m").test(`${dry.stdout ?? ""}\n${dry.stderr ?? ""}`);
}

/**
 * The project brought up on its environment as rendered now, the only way it is: a head `up -d` would make again in place is replaced by `restartHead`, behind the
 * next head where the installation has one. Every other service first, never `api`, then the head, then `up -d` once more, which finds nothing to do for it.
 *
 * @param {{ repoRoot: string, tenantId: string, compose: string, outDir: string }} args
 * @returns {Promise<{ status: number | null, recreated: boolean }>} `recreated`: the head is a new container, which has read the files as they are now and answers
 */
export async function upServices({ repoRoot, tenantId, compose, outDir, except = [] }, log = console.log, deps = {}) {
  const { spawn = spawnSync, up = composeUp, restart = restartHead, waitServices = waitForServices } = deps;
  const base = composeProjectArgs(compose, outDir);
  if (!headWouldBeRecreated(base, spawn, log)) return { status: up({ compose, outDir, log, except }).status, recreated: false };
  log("the head's environment changed: the other services first, then the head is replaced");
  const first = up({ compose, outDir, log, except: [HEAD_SERVICE, ...except] });
  if (first.status !== 0) return { status: first.status, recreated: false };
  await waitServices({ list: () => listProjectServices(base), log });
  await restart({ repoRoot, tenantId, compose, recreate: true }, log);
  return { status: up({ compose, outDir, log, except }).status, recreated: true };
}

/** The text of the host's `/proc/net/tcp` and `/proc/net/tcp6` (the Settings service and the updater share the host's network namespace). */
const readProcNet = () => ["/proc/net/tcp", "/proc/net/tcp6"].map((f) => (existsSync(f) ? readFileSync(f, "utf8") : ""));

async function waitForHealth(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status === 200) return true;
    } catch {
      // not answering yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

/**
 * @param {{ repoRoot: string, tenant: string, compose?: string, dryRun?: boolean, doctor?: boolean, sync?: boolean, live?: boolean }} args - `live`: the head is asked to take a
 *   new configuration as it runs before it is restarted (`refreshHead`), which a change made in Settings asks for. `sync: false` stops once the head runs the rendered config: the
 *   caller syncs later, after it restarted the services a sync reads tools from (the Settings service's render plan restarts them between the two)
 * @param {(line: string) => void} [log]
 */
export async function runUp({ repoRoot, tenant: tenantId, compose: composeArg, dryRun = false, doctor = true, sync = true, live = false }, log = console.log, deps = {}) {
  const { tenant, tenantDir } = resolveTenant(tenantId);
  const compose = composeFileFor({ repoRoot, compose: composeArg });
  const outDir = defaultOutDir(tenantId);
  const composeArgs = [...composeProjectArgs(compose, outDir), "up", "-d"];

  if (dryRun) {
    log(`[dry-run] render all --tenant ${tenantId} --out ${outDir}`);
    log("[dry-run] make <root>/run/sockets/memory and sandbox (the directories the services listen in and the containers are given)");
    log(`[dry-run] docker ${composeArgs.join(" ")} (the door, head-switch, by itself: recreated only when its configuration changed)`);
    log(`[dry-run] wait for every container up -d started to be ready (up to ${SERVICES_TIMEOUT_MS / 1000}s)`);
    log(`[dry-run] wait for ${HEALTH_URL} to answer 200 (poll up to ${HEALTH_TIMEOUT_MS / 1000}s)`);
    if (sync) {
      log(`[dry-run] sync --write --tenant ${tenantId}`);
      log(`[dry-run] docker compose ... restart api, then wait for ${HEALTH_URL} again`);
      log(`[dry-run] node src/render/sync-roles.mjs --write (VERA_TENANT_DIR=${tenantDir})`);
    }
    if (sync && doctor) log(`[dry-run] doctor --tenant ${tenantId} --compose ${compose}`);
    return { exitCode: 0 };
  }

  const done = holdMaintenance(outDir, "up");
  try {
    return await converge({ repoRoot, tenantId, tenant, tenantDir, compose, outDir, doctor, sync, live }, log, deps);
  } finally {
    done();
  }
}

/**
 * What `runUp` does once it is known to change the installation, which the installation's own check is told for as long as it takes.
 * `deps` are test seams for the steps that need a running install.
 */
async function converge({ repoRoot, tenantId, tenant, tenantDir, compose, outDir, doctor, sync, live }, log, deps) {
  /* A change made in Settings (`live`) is offered to the running head first; an operator's `up`, which may follow a new release
     or a pull of the code the head mounts, restarts it as ever. */
  const reread = () => (live ? refreshHead({ repoRoot, tenantId, compose }, log, deps.head) : restartHead({ repoRoot, tenantId, compose }, log));
  const startedBefore = (deps.startedAt ?? headStartedAt)(compose, outDir);
  const drawn = avatarDigests(tenantDir);
  await (deps.releaseRecord ?? completeReleaseRecord)({ tenantId, outDir }, log);
  await (deps.render ?? runRender)({ repoRoot, tenant: tenantId, target: "all", out: outDir }, log);

  const unasked = await (deps.database ?? claimMemoryDatabase)({ tenantId, compose, outDir }, log);
  const except = unasked ? HINDSIGHT_SERVICES : [];
  if (unasked) log(`warning: ${unasked}. Hindsight and the memory map are left as they are, on what they were configured with; run \`veractl up\` again once the database answers`);

  // The directories of Unix sockets exist, owned by the administrator's uid (the services', 1000), before compose bind-mounts them: a source the daemon finds missing is made as root.
  const { VERA_ROOT: root, VERA_DESKTOP_IMAGE: desktopImage } = parseEnvFile(readFileSync(join(outDir, "compose.env"), "utf8"));
  if (root) ensureSocketDirs(root);
  await (deps.desktopImage ?? fetchDesktopImage)({ tenantId, outDir, on: tenant.features?.desktop === true, ref: desktopImage }, log);
  const composeResult = await (deps.up ?? upServices)({ repoRoot, tenantId, compose, outDir, except }, log);
  if (composeResult.status !== 0) throw new CliError(`docker compose up failed (exit ${composeResult.status})`, { exitCode: 1 });

  // What `up -d` started has to be ready before the head connects to it and the sync asks for its tools, and the head has to run the config just rendered (the head,
  // not the file as it was before this run: the installer renders before it calls this, and an earlier run that stopped after its render left the file ahead of the head).
  await (deps.settle ?? settleAfterUp)({ compose, outDir, startedBefore, restart: reread, log });
  dropEarlierAccess(outDir);

  const changed = avatarsChanged(drawn, avatarDigests(tenantDir));
  if (!sync) {
    if (changed) markAvatarsPending(outDir);
    log("the sync is left to the step that follows");
    return { exitCode: 0 };
  }

  const agentsBefore = readOrNull(join(outDir, AGENTS_FILE));
  const syncResult = uploadingPictures(outDir, changed, (avatars) => {
    if (avatars) log("an agent's picture changed: the sync uploads the pictures again");
    return (deps.sync ?? runSync)({ repoRoot, tenant: tenantId, write: true, record: false, avatars }, log);
  });
  refuseFailedSync(syncResult, outDir, agentsBefore);

  // A head made again for the new agents has read what the sync wrote: it is not restarted a second time.
  const recreated = await (deps.recreate ?? recreateForNewAgents)({ repoRoot, tenantId, compose, outDir, before: agentsBefore }, log, { up: (args, say) => upServices({ ...args, except }, say) });
  if (!recreated) await reread();

  // The head's roles follow the tenant file on every update, not only when a role is changed in Settings: a release that adds a permission bit reaches the roles here.
  (deps.syncRoles ?? runSyncRoles)({ tenantDir }, log);

  await (deps.bind ?? bindOwnerIfNeeded)({ tenant, tenantDir }, log);
  await (deps.leftovers ?? refuseLeftoverAccounts)({ tenant });

  // The Settings service runs the doctor itself, as a step of its own, after it has installed the units a feature switch added:
  // a doctor run before that reports the new unit as inactive and fails a change that is fine.
  if (!doctor) return { exitCode: 0 };
  return (deps.doctor ?? runDoctor)({ repoRoot, tenant: tenantId, compose }, log);
}

/** The voice id -> agent id map the sync keeps beside the rendered config. */
export const AGENTS_FILE = "agents.json";

/** Left in the state directory while the head's environment still has to catch up with the agent map: a render that failed is made again by the next apply. */
const AGENTS_PENDING = "agents-env.pending";

/**
 * Throws for a sync that failed. One that had already written the agent map leaves the marker, so the next apply brings the
 * head's environment up to it, though its own sync then changes nothing. `before` is the map as it was before the sync.
 */
export function refuseFailedSync({ exitCode }, outDir, before) {
  if (exitCode === 0) return;
  if (readOrNull(join(outDir, AGENTS_FILE)) !== before) writeFileSync(join(outDir, AGENTS_PENDING), "");
  throw new CliError(`sync-agents.mjs exited ${exitCode}`, { exitCode: 1 });
}

/**
 * The head's environment names every agent the sync knows (`TENANT_VOICE_AGENTS`, `TENANT_HELPER_JOBS`), so after a sync that made or removed one
 * the environment is rendered again and the head brought up on it (`upServices`). `before` is the agent map as it was before the sync.
 *
 * @returns {Promise<boolean>} whether the head is a new container now, which has read what the sync wrote and answers
 */
export async function recreateForNewAgents({ repoRoot, tenantId, compose, outDir, before }, log = console.log, { render = runRender, up = upServices } = {}) {
  const pending = join(outDir, AGENTS_PENDING);
  if (readOrNull(join(outDir, AGENTS_FILE)) === before && !existsSync(pending)) return false;
  writeFileSync(pending, "");
  log("the sync changed which agents there are: the head's environment is rendered again");
  await render({ repoRoot, tenant: tenantId, target: "all", out: outDir }, log);
  const result = await up({ repoRoot, tenantId, compose: composeFileFor({ repoRoot, compose }), outDir }, log);
  if (result.status !== 0) throw new CliError(`docker compose up failed (exit ${result.status})`, { exitCode: 1 });
  rmSync(pending, { force: true });
  return result.recreated;
}

/**
 * Company sign-in: the owner's account exists only once they have signed in through the provider, and is bound (made an administrator of the head, recorded in the tenant
 * file) then. Before that there is nothing to bind and nothing wrong: the sign-in is what is waited for. A failure is a warning, never a failed `up`: the installation works
 * without the binding, and `veractl auth bind-owner` tries again.
 *
 * @param {{ tenant: import("../../tenant/tenant.mjs").Tenant, tenantDir: string }} args
 */
export async function bindOwnerIfNeeded({ tenant, tenantDir }, log = console.log, { bind = bindOwner, clients = installClientsDir(), exec = realExec } = {}) {
  if (tenant.auth.kind !== "oidc" || tenant.access.ownerUserId) return;
  try {
    const bound = await bind({ tenant, tenantFile: join(tenantDir, "tenant.yaml"), credentialDir: credentialRootFor(tenant, clients), base: HEALTH_URL.replace(/\/health$/, ""), container: HEAD_CONTAINER, docker: (args, input) => exec("docker", args, { input }), log });
    if (!bound.bound) log(`the owner is not bound yet: ${bound.reason}`);
    else if (bound.changedFile) log(`${join(tenantDir, "tenant.yaml")} changed (access.ownerUserId): commit it in your tenants repository`);
  } catch (err) {
    log(`warning: the owner could not be bound (${err.message}); \`veractl auth bind-owner --tenant ${tenant.id}\` tries again`);
  }
}

/**
 * Company sign-in leaves the head's password route open to every account that has a password (`ALLOW_EMAIL_LOGIN_OVERRIDE`, for the sync account). An installation that changed
 * kind and did not run `veractl auth link-accounts` still has its people's: the same people who sign in through the provider, with a password the provider knows nothing about.
 * `up` stops, naming them, so the change cannot be left half done.
 *
 * @param {{ tenant: import("../../tenant/tenant.mjs").Tenant }} args
 */
export async function refuseLeftoverAccounts({ tenant }, { leftover = leftoverLocalAccounts, clients = installClientsDir() } = {}) {
  if (tenant.auth.kind !== "oidc") return;
  let emails;
  try {
    emails = await leftover({ tenant, credentialDir: credentialRootFor(tenant, clients), base: HEALTH_URL.replace(/\/health$/, "") });
  } catch (err) {
    throw new CliError(`could not check the head for password accounts left behind: ${err.message}`, { exitCode: 1 });
  }
  if (emails.length > 0) throw new CliError(leftoverMessage(emails, tenant.id), { exitCode: 1 });
}

function readOrNull(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** When the head's api container last started, or null when there is none (or docker cannot say). */
function headStartedAt(compose, outDir) {
  const base = composeProjectArgs(compose, outDir);
  const id = spawnSync("docker", [...base, "ps", "-q", "api"], { encoding: "utf8" }).stdout?.trim();
  if (!id) return null;
  return spawnSync("docker", ["inspect", "-f", "{{.State.StartedAt}}", id], { encoding: "utf8" }).stdout?.trim() || null;
}

// Where the block `sync-agents.mjs` rewrites begins: the render and the sync spell that block differently, and the sync
// rewrites it anyway, so only what comes before it says whether the head's servers or settings changed.
const SYNCED_BLOCK = "# >>> generated by sync-agents.mjs";
const beforeSyncedBlock = (text) => (text == null ? null : text.split(SYNCED_BLOCK)[0]);
const configDigest = (text) => createHash("sha256").update(beforeSyncedBlock(text)).digest("hex");

// What the running head read: the start it was recorded at and the digest of the config it started on, written when this tool (re)starts it. The head reads `librechat.yaml`
// once, when it starts, and a bind mount shows it the file as it is now, so neither the file nor a snapshot taken at the start of a run says what the head holds.
const HEAD_CONFIG_FILE = "head-config.json";

/** @returns {{ startedAt: string | null, digest: string } | null} */
export function readHeadConfig(outDir) {
  try {
    const { startedAt, digest } = JSON.parse(readFileSync(join(outDir, HEAD_CONFIG_FILE), "utf8"));
    return { startedAt: startedAt ?? null, digest };
  } catch {
    return null;
  }
}

/** Records that the head started at `startedAt` on `config`. Best effort: a state directory that cannot be written only means the next run restarts the head once more than it had to. */
export function writeHeadConfig(outDir, { startedAt, config }) {
  if (config == null) return;
  try {
    writeFileSync(join(outDir, HEAD_CONFIG_FILE), `${JSON.stringify({ startedAt, digest: configDigest(config) })}\n`);
  } catch {
    // see above
  }
}

/**
 * Whether the head has to be restarted before the sync: it was not made by this `up -d` (a recreated one read the file as rendered), and what it read when it last started
 * is not the config now outside the block the sync writes. What it read is what this tool recorded for that very start (`writeHeadConfig`); a head this tool did not start,
 * or none recorded, is not known to hold the file, so it is restarted. A missing start time on either side counts as recreated, since a container that was not there read
 * the file when it started.
 */
export function needsConfigReload({ configAfter, startedBefore, startedAfter, loaded }) {
  if (configAfter == null || startedBefore == null || startedAfter == null || startedBefore !== startedAfter) return false;
  return !(loaded != null && loaded.startedAt === startedAfter && loaded.digest === configDigest(configAfter));
}

/**
 * What happens between `docker compose up -d` and the sync. Every container `up -d` started is waited for until it is ready (bounded), because a hosted server is not ready when
 * `up -d` returns and the sync asks the head for its tools. Then the head: restarted when its config is not the one it started on (it reads `librechat.yaml` once, when it
 * starts), and only after the containers are ready, so that it connects to servers that answer. It is not restarted for a container that had to be waited for: a server the head
 * could not reach when it started is connected by the sync's reinitialize (`src/tenant/head-tools.mjs`).
 *
 * @param {{ compose: string, outDir: string, startedBefore: string | null, restart: () => Promise<void>, log: (line: string) => void }} args
 */
export async function settleAfterUp({ compose, outDir, startedBefore, restart, log }, deps = {}) {
  const {
    list = () => listProjectServices(composeProjectArgs(compose, outDir)),
    waitServices = waitForServices,
    wait = waitForHealth,
    startedAt = () => headStartedAt(compose, outDir),
    config = () => readOrNull(join(outDir, "librechat.yaml")),
    loaded = () => readHeadConfig(outDir),
  } = deps;
  const settled = await waitServices({ list, log });
  if (settled.timedOut.length > 0) log(`warning: ${settled.timedOut.join(", ")} not ready yet; going on without it (doctor reports what is wrong)`);

  log(`waiting for ${HEALTH_URL} ...`);
  if (!(await wait(HEALTH_URL, HEALTH_TIMEOUT_MS))) throw new CliError(`${HEALTH_URL} never answered 200 within ${HEALTH_TIMEOUT_MS / 1000}s`, { exitCode: 1 });

  // The sync below lists every server's tools through the head. `up -d` recreates the container only when its environment or image changed; a change to `librechat.yaml`
  // alone (a connector added in Settings with no key) left the head on the old file, the sync found no tools for the new server and stopped (measured 2026-10-20).
  const reload = needsConfigReload({ configAfter: config(), startedBefore, startedAfter: startedAt(), loaded: loaded() });
  if (!reload) return { restarted: false };
  log("librechat.yaml changed and the head was not recreated: restarting it before the sync");
  await restart();
  return { restarted: true };
}

/**
 * Restarts the head's api container so it reads what the sync wrote (the modelSpecs block of the rendered config) and
 * waits for it to answer. A restart is right here, unlike after an env change: `docker compose restart` operates on the
 * containers directly. Behind the door (`head-switch`) the head is rolled the way an update replaces it, so the door answers the whole time (`head-roll.mjs`); an installation
 * with no door, or with an update in the middle of its own switch, restarts it in place. Shared by
 * `runUp` and `veractl apply` (the Settings service's way of applying a change to agents or roles).
 *
 * @param {{ repoRoot: string, tenantId: string, compose?: string, recreate?: boolean }} args `recreate` makes the head's container again, for a change of its environment
 * @param {(line: string) => void} [log]
 * @param {{ run?: Function, wait?: Function, startedAt?: Function, io?: object }} [deps] `io` replaces what the roll asks of the machine (`fetch`, `sleep`, `now`, `procNet`)
 */
export async function restartHead({ repoRoot, tenantId, compose: composeArg, recreate = false }, log = console.log, { run = spawnSync, wait = waitForHealth, startedAt = headStartedAt, io: overrides = {} } = {}) {
  const compose = composeFileFor({ repoRoot, compose: composeArg });
  const outDir = defaultOutDir(tenantId);
  const base = composeProjectArgs(compose, outDir);
  const io = { run, fetch, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now: Date.now, procNet: readProcNet, ...overrides };
  const plan = await planRoll({ composeFile: compose, outDir }, io);
  if ("plain" in plan) {
    log(`${recreate ? "making the head again" : "restarting the head"} in place (${plan.plain})`);
    const restartArgs = [...base, ...(recreate ? RECREATE_HEAD : ["restart", "api"])];
    log(`running: docker ${restartArgs.join(" ")}`);
    const restart = run("docker", restartArgs, { stdio: "inherit" });
    if (restart.status !== 0) throw new CliError(`docker compose ${restartArgs.slice(base.length).join(" ")} failed (exit ${restart.status})`, { exitCode: 1 });
    log(`waiting for ${HEALTH_URL} ...`);
    if (!(await wait(HEALTH_URL, HEALTH_TIMEOUT_MS))) throw new CliError(`${HEALTH_URL} never answered 200 after the restart`, { exitCode: 1 });
  } else {
    await rollHead({ base, outDir, image: plan.image, mode: plan.mode, recreate, wait, log }, io);
  }
  // The head read the file when it started: that start and that file are what the next `up` compares with.
  writeHeadConfig(outDir, { startedAt: startedAt(compose, outDir), config: readOrNull(join(outDir, "librechat.yaml")) });
}
