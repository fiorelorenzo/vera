// The Settings area's Updates: what this installation runs, whether the registry has a newer release, and an administrator's "Update" and "Go back".
//
// What it cannot do itself, it asks the Docker guard for. An update replaces the very services this one runs in, so it does not run here: it is the install's own
// `veractl update` (`src/install/update-cli.mjs`) in one throwaway container of the install's services image that this service starts through its guard
// (`src/install/update/helper.mjs` is the one definition of that container, and the guard imports it). That container pulls the release, runs the rest in the release's
// own image and outlives everything it restarts. What this service shows of it is the file the updater keeps (`<state>/update/status.json`), read, never a socket held open.
//
// Who: whoever may write settings (administrators). Looking at the registry is a read of a public or private HTTP API with the pull token the installer kept; it needs no Docker.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { installSettings, installationInfo, isNewer, newestFile, newestOf, registryOf } from "../../install/update/info.mjs";
import { updaterArgs, updaterName } from "../../install/update/helper.mjs";
import { isVersion, updateRefusal, validateRelease } from "../../install/update/release.mjs";
import { previousRecord, readJson, updatePaths, writeJson } from "../../install/update/state.mjs";
import { needsReembed } from "../../install/update/reembed.mjs";
import { parseEnvFile } from "../../install/install.mjs";
import { ChangeError } from "./changes.mjs";
import { CAPABILITY } from "./fields.mjs";

const fail = (message, code, status) => new ChangeError(message, { code, status, problems: [] });

/** How often the registry is looked at when nobody asks, and how old a look may be before a page that loads asks again. */
const LOOK_EVERY_MS = 6 * 3600_000;
/** An updater that has not written its heartbeat for this long is not running. */
const DEAD_AFTER_MS = 3 * 60_000;

/**
 * @param {{ stateDir: string, audit: { record: Function }, can: Function, tenantNow: () => Promise<object|null>, env?: NodeJS.ProcessEnv,
 *   run?: (args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>, fetch?: typeof fetch, now?: () => Date, log?: (line: object) => void }} options
 *   `stateDir` is the installation's rendered state directory; the updater's files are under `<stateDir>/update`. `run` is `docker` through the guard's socket.
 */
export function createUpdates({ stateDir, audit, can, tenantNow, env = process.env, run = dockerRun, fetch: fetchImpl = fetch, now = () => new Date(), log = () => {} }) {
  const p = updatePaths(stateDir);
  let timer = null;
  let looking = null;

  const composeEnv = () => (existsSync(join(stateDir, "compose.env")) ? parseEnvFile(readFileSync(join(stateDir, "compose.env"), "utf8")) : null);

  /** What an installation made by the installer is, from the file it runs from, or why it is not one. */
  function where() {
    const compose = composeEnv();
    if (!compose) return { why: "This installation is not one made by the installer (it has no compose.env), so there is nothing here to update from Settings. `install.sh update` on the machine does the same job." };
    for (const name of ["VERA_HOME", "VERA_CONFIG_HOME", "VERA_TENANT_ID", "VERA_CLIENTS_DIR", "VERA_SERVICES_IMAGE"]) {
      if (!compose[name]) return { why: `This installation's compose.env does not name ${name}: it was made by an older version. Update it once with \`install.sh\` on the machine; after that this area does it.` };
    }
    const root = compose.VERA_ROOT || compose.VERA_HOME.replace(/\/admin$/, "");
    return { compose, root, installEnvFile: join(compose.VERA_CONFIG_HOME, "install.env"), credentialDir: join(compose.VERA_CLIENTS_DIR, compose.VERA_TENANT_ID), tenantId: compose.VERA_TENANT_ID };
  }

  async function allowed(caller, action) {
    const tenant = await tenantNow();
    if (tenant === null) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "the configuration does not load" } });
      throw fail("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`", "broken", 409);
    }
    if (!caller?.email || !can(tenant, caller.email, CAPABILITY.write)) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { capability: CAPABILITY.write } });
      throw fail(`this account does not hold ${CAPABILITY.write}`, "forbidden", 403);
    }
    return tenant;
  }

  /** The last update or rollback as the page wants it; an updater whose heartbeat stopped is reported as the failure it is. */
  function lastUpdate() {
    const s = readJson(p.status);
    if (!s || typeof s.outcome !== "string") return null;
    let { outcome, message } = s;
    if (outcome === "running" && now().getTime() - Date.parse(s.heartbeat ?? 0) > DEAD_AFTER_MS) {
      outcome = "failed";
      message = "The update stopped answering before it finished. Its log is `update/update.log` in the installation's state directory; `veractl version` says what runs.";
    }
    return { id: s.id ?? null, kind: s.kind === "rollback" ? "rollback" : "update", to: s.to ?? null, startedAt: s.startedAt ?? null, finishedAt: s.finishedAt ?? null, phase: s.phase ?? "starting", outcome, message: message ?? null, agentsRunning: Number(s.agentsRunning) || 0 };
  }

  const cached = () => readJson(newestFile(stateDir));

  /** Looks at the registry now and keeps what it said. */
  async function look(w) {
    if (looking) return looking;
    looking = (async () => {
      const installEnv = installSettings(w.installEnvFile, env);
      const registry = registryOf({ installEnv, credentialDir: w.credentialDir, env, fetch: fetchImpl });
      const result = registry ? await newestOf(registry) : { error: "This installation names no registry to read releases from (VERA_REGISTRY in install.env)." };
      const kept = { checkedAt: now().toISOString(), version: result.version ?? null, error: result.error ?? null };
      mkdirSync(p.dir, { recursive: true });
      writeJson(newestFile(stateDir), kept);
      return kept;
    })().finally(() => { looking = null; });
    return looking;
  }

  function describe(w) {
    const installEnv = installSettings(w.installEnvFile, env);
    const info = installationInfo({ state: stateDir, installEnv });
    const seen = cached();
    const newest = seen?.version ? { version: seen.version } : null;
    return {
      ok: true,
      supported: true,
      reason: null,
      running: { version: info.running.version, installedAt: info.running.installedAt || null },
      newest,
      newer: Boolean(newest) && isNewer(info.running.version, newest.version),
      checkedAt: seen?.checkedAt ?? null,
      checkError: seen?.error ?? null,
      previous: info.previous ? { version: info.previous.version } : null,
      update: lastUpdate(),
    };
  }

  const unsupported = (why) => ({ ok: true, supported: false, reason: why, running: null, newest: null, newer: false, checkedAt: null, checkError: null, previous: null, update: null });

  async function state(caller) {
    await allowed(caller, "updates.read");
    const w = where();
    if (w.why) return unsupported(w.why);
    const seen = cached();
    // A page that loads after a long while asks the registry itself, but never waits for it: the answer is there on the next look.
    if (!seen || now().getTime() - Date.parse(seen.checkedAt ?? 0) > LOOK_EVERY_MS) void look(w).catch(() => {});
    return describe(w);
  }

  async function check(caller) {
    await allowed(caller, "updates.check");
    const w = where();
    if (w.why) return unsupported(w.why);
    await look(w);
    return describe(w);
  }

  const busy = () => {
    const s = readJson(p.status);
    return s?.outcome === "running" && now().getTime() - Date.parse(s.heartbeat ?? 0) <= DEAD_AFTER_MS;
  };

  /** Starts the updater container through the guard and writes the status it is found in until it writes its own. */
  async function start(caller, { kind, to }) {
    const w = where();
    if (w.why) throw fail(w.why, "unsupported", 409);
    if (busy()) throw fail("an update is already running", "busy", 409);
    const gid = w.compose.DOCKER_GID;
    if (!gid || !/^\d+$/.test(gid)) throw fail("This installation's compose.env does not name DOCKER_GID, so the updater cannot be given the engine's socket: run `install.sh` once on the machine.", "unsupported", 409);
    const id = randomBytes(8).toString("hex");
    const args = updaterArgs({ name: updaterName(), image: w.compose.VERA_SERVICES_IMAGE, root: w.root, tenant: w.tenantId, gid, kind, to });
    mkdirSync(p.dir, { recursive: true });
    const startedAt = now().toISOString();
    writeJson(p.status, { id, kind, to: to ?? null, from: null, startedAt, finishedAt: null, phase: "starting", step: "resolve", outcome: "running", message: null, agentsRunning: 0, heartbeat: startedAt, launching: true });
    audit.record({ actor: caller, action: `updates.${kind}`, target: to ?? null, outcome: "ok", detail: { phase: "started" } });
    const r = await run(args);
    if (r.code !== 0) {
      const reason = (r.stderr || r.stdout).trim().split("\n").pop() || `docker exited ${r.code}`;
      writeJson(p.status, { id, kind, to: to ?? null, startedAt, finishedAt: now().toISOString(), phase: "starting", step: "resolve", outcome: "failed", message: `The updater could not be started: ${reason}`, agentsRunning: 0, heartbeat: startedAt });
      audit.record({ actor: caller, action: `updates.${kind}`, target: to ?? null, outcome: "failed", detail: { reason } });
      log({ level: "error", msg: "updater", reason });
      throw fail(`the updater could not be started: ${reason}`, "failed", 502);
    }
    return { ok: true, id };
  }

  async function startUpdate(caller, body) {
    await allowed(caller, "updates.run");
    const w = where();
    if (w.why) throw fail(w.why, "unsupported", 409);
    const asked = body && typeof body === "object" ? body.to : undefined;
    if (asked !== undefined && !isVersion(asked)) throw fail(`"${asked}" is not a release version (1.4.0)`, "invalid", 400);
    const installEnv = installSettings(w.installEnvFile, env);
    const info = installationInfo({ state: stateDir, installEnv });
    // Resume: an update that stopped at the agent service is finished by asking again, whichever release is newest.
    if (info.running.pending?.includes("agents") && (asked === undefined || asked === info.running.version)) return start(caller, { kind: "update", to: info.running.version });
    let to = asked;
    if (to === undefined) {
      const seen = cached() ?? (await look(w));
      if (!seen?.version) throw fail(seen?.error ?? "No release is published yet.", "invalid", 400);
      to = seen.version;
    }
    // The release is read here too (a small HTTP read), so a refusal comes back as a sentence to this request and not as a failed status a moment later.
    const registry = registryOf({ installEnv, credentialDir: w.credentialDir, env, fetch: fetchImpl });
    if (!registry) throw fail("This installation names no registry to read releases from (VERA_REGISTRY in install.env).", "invalid", 400);
    let found;
    try {
      found = await registry.release(to);
    } catch (err) {
      throw fail(String(err.message ?? err).slice(0, 300), "invalid", 400);
    }
    const why = updateRefusal(info.running.version, validateRelease(found.release), { allowSame: needsReembed(stateDir) });
    if (why) throw fail(why, "invalid", 400);
    return start(caller, { kind: "update", to });
  }

  async function startRollback(caller) {
    await allowed(caller, "updates.rollback");
    if (!previousRecord(stateDir)) throw fail("There is no earlier release to go back to: no update has replaced one.", "invalid", 409);
    return start(caller, { kind: "rollback" });
  }

  return {
    state,
    check,
    run: startUpdate,
    rollback: startRollback,
    /** Looks at the registry every few hours, so the area already says "a newer release exists" when an administrator opens it. */
    start() {
      const w = where();
      if (w.why || timer) return;
      const tick = () => void look(w).catch(() => {});
      setTimeout(tick, 30_000).unref?.();
      timer = setInterval(tick, LOOK_EVERY_MS);
      timer.unref?.();
    },
    close() {
      clearInterval(timer);
      timer = null;
    },
  };
}

/** `docker` with the arguments given, in this process's environment (its `DOCKER_HOST` is the guard's socket). */
function dockerRun(args) {
  return new Promise((resolve) => {
    execFile("docker", args, { timeout: 60_000, maxBuffer: 1 << 20 }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr || error?.message || "") }));
  });
}
