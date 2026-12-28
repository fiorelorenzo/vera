// `veractl self-monitor --tenant <id> [--compose <path>] [--json]`: one pass of the installation's own check. The compose service runs it every minute.
//
// What it checks is what `veractl doctor` checks on the compose profile, as the same functions: every container the tenant's features enable is running and not
// unhealthy (`judgeComposeServices`), the way in answers (`checkIngress`), and the connectors that declare a healthcheck answer a real call (`checkServer`, which
// is the check that sees a key that expired), and, with Vera Code, whether each of its trackers answers its token and each runner its
// heartbeat (`checkCode`). The containers come from the daemon through a read-only guard's socket (`VERA_DOCKER_SOCKET`,
// `docker-guard.mjs` `monitor` mode) in a container, and from `docker compose ps` on a host.
//
// What it does with it. A check that FAILS TWICE IN A ROW is broken, and Settings says so. The owner is pushed once a break has lasted five
// minutes: one notification that names every part that is down and, for one alone, what does not work without it; the command and the technical
// reason stay in Settings. Nothing is told while something is changing the installation (`shared/maintenance.mjs`), and a failure counts from
// when that ended. A broken check that PASSES TWICE IN A ROW is back: nothing is pushed, and the notification is taken down once every part it
// named is back. A check that flaps never gets past the debounce. A push that did not reach anyone's devices is not remembered as sent and is
// tried again on the next pass.
//
// And the rules of the connectors (`shared/tool-watch.mjs`): a connector whose maker renamed or added tools is marked for Settings, with no push. It lists the
// ones it can reach by itself as often as it calls them; the others are compared at a sync, and both write the same file.
//
// The push is the one the budget guard uses (`pushToEveryDevice`, `src/services/notify/librechat-say.mjs`): to every device of the owner, a path of the head that opens the
// Features area of Settings, where the last result is shown. It never goes through the chat: the head is one of the things that may be down.
//
// What it leaves: `<state>/self-monitor/state.json` (`VERA_SELF_MONITOR_DIR`), the debounce counters and the last result of every check, which the Settings service reads
// (`src/services/settings/health.mjs`).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { notificationsIn } from "../notify/notifications.mjs";
import { clientsDir as installClientsDir, installEnvFile } from "../../tenant/install.mjs";
import { healthPath } from "../../shared/push-path.mjs";
import { healthTag } from "../../shared/push-tags.mjs";
import { maintenanceDir, quietUntil } from "../../shared/maintenance.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";
import { defaultPs, guardedPs, judgeComposeServices, checkIngress } from "../../install/doctor-compose.mjs";
import { checkCode } from "../../install/doctor-code.mjs";
import { readActivatorStatus } from "../../install/lazy-services.mjs";
import { probedServers } from "../../install/service-spec.mjs";
import { CliError } from "../../cli/lib/errors.mjs";
import { composeFileFor, checkServer, checkDoor } from "../../cli/lib/doctor.mjs";
import { defaultOutDir } from "../../cli/lib/render.mjs";
import { resolveTenant } from "../../cli/lib/tenant-resolve.mjs";
import { listTools } from "../../cli/lib/mcp-probe.mjs";
import { serverProbeHeaders } from "../../cli/lib/probe-headers.mjs";
import { liveServers } from "../../tenant/assignment-tools.mjs";
import { readOutages } from "../../cli/lib/outside-servers.mjs";
import { isListable, needsLooking, readWatch, summaryOf, updateWatch } from "../../shared/tool-watch.mjs";

/** A fault is told once it has lasted this long, counted from the end of the last change to the installation. */
export const TELL_AFTER_MS = 5 * 60_000;
/** A check is broken after this many failed passes in a row. */
export const FAIL_AFTER = 2;
/** A broken check is back after this many passing passes in a row. */
export const RECOVER_AFTER = 2;
/** The connectors are called for real, so they are asked this often, not every pass. */
export const SERVERS_EVERY_MS = 5 * 60_000;
/** A container that started again by itself this many times within this long keeps restarting. */
export const RESTARTS = 3;
export const RESTARTS_WITHIN_MS = 10 * 60_000;
const STATE_FILE = "state.json";

/**
 * @typedef {{ group: string, status: "ok" | "broken", last: "pass" | "fail", reason: string | null, fails: number, passes: number, since: string, told: boolean, owes: "down" | "up" | null, tag?: string }} Entry
 * @typedef {Record<string, { id: string, state: string, upFor: number | null, starts: string[], looping: boolean }>} Containers what the last pass saw of each container, and when it started again by itself
 * @typedef {{ version: 1, at: string | null, serversAt: string | null, checks: Record<string, Entry>, containers?: Containers }} State
 */

/** @returns {State} */
export const emptyState = () => ({ version: 1, at: null, serversAt: null, checks: {} });

/**
 * Folds one pass's results into the state. `results` are `{ name, group, status: "pass" | "fail" | "skipped", reason? }`; `ran` are the groups this pass asked about in full: a
 * check of such a group that is no longer in `results` (a service the tenant switched off, a connector that lost its healthcheck) is forgotten, and a check of any other group is
 * left as it was.
 *
 * @param {State} state
 * @param {{ name: string, group: string, status: string, reason?: string }[]} results
 * @param {{ now: string, ran: string[], failAfter?: number, recoverAfter?: number }} options
 * @returns {State}
 */
export function step(state, results, { now, ran, failAfter = FAIL_AFTER, recoverAfter = RECOVER_AFTER }) {
  const checks = structuredClone(state.checks);
  const seen = new Set();
  for (const result of results) {
    if (result.status === "skipped") continue;
    seen.add(result.name);
    const entry = checks[result.name] ?? { group: result.group, status: "ok", last: "pass", reason: null, fails: 0, passes: 0, since: now, told: false, owes: null };
    entry.group = result.group;
    if (result.detail !== undefined) entry.detail = result.detail;
    if (result.status === "fail") {
      entry.last = "fail";
      if (entry.fails === 0 && entry.status === "ok") entry.failedAt = now;
      entry.lastFailedAt = now;
      entry.reason = result.reason ?? "failed";
      entry.fails += 1;
      entry.passes = 0;
      if (entry.status === "ok" && entry.fails >= (result.failAfter ?? failAfter)) {
        entry.status = "broken";
        entry.since = result.since ?? now;
        entry.told = false;
        entry.owes = "down";
      }
    } else {
      entry.last = "pass";
      entry.fails = 0;
      entry.passes += 1;
      if (entry.status === "broken" && entry.passes >= recoverAfter) {
        entry.status = "ok";
        entry.since = now;
        delete entry.failedAt;
        // Told it broke: tell it is back. Never told: it healed before anyone heard, so there is nothing to take back.
        // A connector somebody has looked at is no news to them.
        entry.owes = entry.told && result.group !== "tools" ? "up" : null;
      }
      // A part that is still broken keeps the sentence it broke with until it has passed twice: the panel says why while it is not trusted yet.
      if (entry.status === "ok") entry.reason = null;
    }
    checks[result.name] = entry;
  }
  for (const [name, entry] of Object.entries(checks)) if (ran.includes(entry.group) && !seen.has(name)) delete checks[name];
  return { ...state, at: now, checks };
}

/**
 * A service that dies seconds after each start is `running` most times one looks, so each pass compares what it sees with the pass before: the same container, that nobody had stopped, started since. A
 * container made anew, one that was stopped (an idle request-only service, a person) and one that started while the installation was being changed are not counted. A container that started `RESTARTS`
 * times within `RESTARTS_WITHIN_MS` keeps restarting until it has stayed up for `TELL_AFTER_MS`, so a burst that settles is never told; its row gets `restarts`, which `judgeComposeServices` fails.
 *
 * @param {Containers} before
 * @param {Map<string, { id?: string, state: string, upFor?: number | null, restarts?: number }>} seen - its rows are changed in place.
 * @param {{ now: number, last: number, quietUntil: number }} at - this pass, the pass `before` is from, and the end of the last change to the installation.
 * @returns {Containers}
 */
export function countRestarts(before, seen, { now, last, quietUntil }) {
  const after = {};
  for (const [name, row] of seen) {
    if (!row.id) continue;
    const was = before[name]?.id === row.id ? before[name] : null;
    const upFor = row.state === "restarting" ? 0 : (row.upFor ?? null);
    const starts = (was?.starts ?? []).filter((at) => now - Date.parse(at) < RESTARTS_WITHIN_MS);
    if (was && upFor !== null && was.state !== "exited" && was.state !== "created") {
      const startedAt = now - upFor * 1000;
      // Up for less than the last time, or started after it: the words for a time over a minute are too coarse for the second alone.
      if ((upFor < (was.upFor ?? Infinity) || startedAt > last) && startedAt > quietUntil) starts.push(new Date(startedAt).toISOString());
    }
    const looping = starts.length > 0 && now - Date.parse(starts.at(-1)) < TELL_AFTER_MS && (starts.length >= RESTARTS || was?.looping === true);
    if (looping) row.restarts = starts.length;
    after[name] = { id: row.id, state: row.state, upFor, starts, looping };
  }
  return after;
}

/**
 * What the owner is owed: one `{ name, group, kind: "down" | "up", reason, since }` for each check whose change has not been told yet. A break
 * is owed once it has lasted `TELL_AFTER_MS`, counted from `quietUntil` at the earliest (`shared/maintenance.mjs`).
 */
export function owed(state, { now, quietUntil = 0 }) {
  /** Seen failing that long, and still: a part that has just passed once, or one not asked again since, is not a break yet. */
  const lasted = (entry) => entry.passes === 0 && now > quietUntil && Date.parse(entry.lastFailedAt ?? entry.since) - Math.max(Date.parse(entry.failedAt ?? entry.since), quietUntil) >= TELL_AFTER_MS;
  return Object.entries(state.checks)
    .filter(([, entry]) => entry.owes && (entry.owes === "up" || entry.detail !== undefined || lasted(entry)))
    .map(([name, entry]) => ({ name, group: entry.group, kind: entry.owes, reason: entry.reason, since: entry.since, ...(entry.detail === undefined ? {} : { detail: entry.detail }) }));
}

/**
 * Marks what was told: a break is remembered as told, with the tag of the notification that told it (so its recovery takes that one down),
 * a recovery clears the check's record of having told.
 */
export function settle(state, covers, tag) {
  const checks = structuredClone(state.checks);
  for (const { name, kind } of covers) {
    const entry = checks[name];
    if (!entry || entry.owes !== kind) continue;
    entry.owes = null;
    entry.told = kind === "down";
    if (entry.told && tag) entry.tag = tag;
    else delete entry.tag;
  }
  return { ...state, checks };
}

/** The one notification of the installation's faults: it names every part that is down, and goes when all of them are back. */
const FAULTS_TAG = healthTag("installation");

/** A check as the person knows it: its name, what does not work without it, and whether it is something connected that no longer answers. */
export function partOf({ name, group }, { tenant, words }) {
  const locale = String(tenant.locale?.default ?? "en").split("-")[0];
  const product = tenant.persona?.name ?? "Vera";
  if (group === "ingress") return words.part.address(product);
  if (group === "docker") return words.part.docker(product);
  if (group === "servers" || group === "outage") {
    const server = group === "outage" ? name.slice(0, -UNANSWERED.length) : name;
    const title = tenant.servers?.find((each) => each.name === server)?.title;
    return words.part.connector((typeof title === "string" ? title : (title?.[locale] ?? title?.en)) ?? server);
  }
  if (group === "code") {
    const [, what, id] = /^code (tracker|runner) (.+)$/.exec(name) ?? [];
    if (what === "runner") return words.part.runner(id);
    if (what === "tracker") {
      const kind = tenant.code?.installations?.find((each) => each.id === id)?.tracker;
      return words.part.tracker({ jira: "Jira", github: "GitHub", linear: "Linear" }[kind] ?? id);
    }
    return words.part.service("code");
  }
  return words.part.service(name.replace(/^vera-/, ""));
}

/**
 * What is done about what is owed, in order. Parts that broke make one push, which names every part that is down, in the tenant's language.
 * A part that is back pushes nothing: the notification is taken down, once every part it named is back. A connector whose tools changed
 * pushes nothing either: the state file marks it for Settings.
 *
 * @param {{ name: string, group?: string, kind: "down" | "up", detail?: object }[]} events
 * @param {{ checks: State["checks"], tenant: object, words: ReturnType<typeof notificationsIn>, now: number }} options
 * @returns {{ payload?: { from: string, text: string, path: string, tag: string }, close?: string[], covers: { name: string, kind: string }[] }[]}
 */
export function messagesFor(events, { checks, tenant, words }) {
  const out = [];
  const covers = (list) => list.map(({ name, kind }) => ({ name, kind }));
  const down = events.filter((event) => event.kind === "down" && event.detail === undefined);
  if (down.length > 0) {
    const due = new Set(down.map((event) => event.name));
    const already = Object.entries(checks).filter(([name, entry]) => !due.has(name) && entry.group !== "tools" && entry.told && entry.status === "broken").map(([name, entry]) => ({ name, group: entry.group }));
    // A connector both called and recorded as unanswered by a sync is one part.
    const parts = [...new Set([...down, ...already].map((event) => partOf(event, { tenant, words })))];
    out.push({ payload: { ...words.health({ parts }), path: healthPath(), tag: FAULTS_TAG }, covers: covers(down) });
  }
  // A recovery waits while a break is being told: it would be marked handled with the old notification still up if that push failed.
  const quiet = events.filter((event) => event.detail !== undefined || (event.kind === "up" && down.length === 0));
  if (quiet.length > 0) {
    const back = new Set(quiet.filter((event) => event.kind === "up").map((event) => event.name));
    const tags = [...new Set([...back].map((name) => checks[name]?.tag ?? FAULTS_TAG))];
    const close = tags.filter((tag) => !Object.entries(checks).some(([name, entry]) => entry.tag === tag && entry.told && !back.has(name)));
    out.push({ ...(close.length ? { close } : {}), covers: covers(quiet) });
  }
  return out;
}

/** True when a push needs no second try: it reached a device, or there was no device to reach (a push that every device refused is tried again). */
export const reached = (result) => (result?.sent ?? 0) > 0 || (result?.failed ?? []).length === 0;

export const stateFile = (dir) => join(dir, STATE_FILE);

/** @returns {State} */
export function readState(dir) {
  try {
    const data = JSON.parse(readFileSync(stateFile(dir), "utf8"));
    return data?.version === 1 && data.checks && typeof data.checks === "object" ? { ...emptyState(), ...data } : emptyState();
  } catch {
    return emptyState();
  }
}

export function writeState(dir, state) {
  mkdirSync(dir, { recursive: true });
  const file = stateFile(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
  renameSync(tmp, file);
}

const DOCKER = "docker";

/**
 * One pass of checks. Containers, the way in and (when due) the connectors; a daemon that cannot be asked is one check of its own and leaves the containers as they were.
 *
 * @returns {Promise<{ results: object[], ran: string[], serversRan: boolean }>}
 */
export async function collectChecks({ tenant, where, ps, ingress, server, serversDue, lazy = async () => undefined, code = () => checkCode(tenant), tools = async () => [], outages = () => [] }) {
  const results = [];
  const ran = ["ingress"];
  const seen = await ps();
  if (seen === null) {
    results.push({ name: DOCKER, group: "docker", status: "fail", reason: "the daemon could not be asked which containers run" });
  } else {
    results.push({ name: DOCKER, group: "docker", status: "pass" });
    ran.push("containers");
    // A request-only service that is idle is stopped on purpose; the activator says whether it is, or whether it failed to start on its last request.
    for (const row of judgeComposeServices(tenant, seen, { ...where, lazy: await lazy() })) results.push({ ...row, group: "containers" });
  }
  ran.push("docker");
  const door = await ingress();
  results.push({ ...door, name: tenant.domain, group: "ingress" });
  // Vera Code's trackers and runners; with the feature off it has none, and what it had is forgotten.
  const rows = await code();
  // A service that does not answer says nothing about its trackers and runners: they are kept as they were, not forgotten and then announced again.
  if (!(rows.length === 1 && rows[0].status === "fail")) ran.push("code");
  for (const row of rows) results.push({ ...row, group: "code" });
  if (serversDue) {
    ran.push("servers");
    for (const entry of probedServers(tenant)) results.push({ ...(await server(entry)), name: entry.name, group: "servers" });
  }
  // What a sync could not read of a server outside the installation, from the record it left: every one, a connector nothing here can call included.
  ran.push("outage");
  for (const row of outages()) results.push({ ...row, group: "outage" });
  // Read every pass, so what a sync found is told within a minute; the tools themselves are listed when the connectors are called.
  ran.push("tools");
  for (const row of await tools(serversDue)) results.push({ ...row, group: "tools" });
  return { results, ran, serversRan: serversDue };
}

const UNANSWERED = " (no answer)";

/** One check per outside server a sync has read: broken, since when, while the last sync got no answer of it (`outside-servers.mjs`). */
export function outageRows(stateDir) {
  const { down, tools } = readOutages(stateDir);
  return [...new Set([...Object.keys(tools), ...Object.keys(down)])].map((name) => {
    const row = { name: `${name}${UNANSWERED}`, failAfter: 1 };
    return down[name]
      ? { ...row, status: "fail", since: down[name].since, reason: down[name].refused ? "answers again and refuses our key: the agents keep the tools they had of it" : `did not answer the last sync (${down[name].reason}): the agents keep the tools they had of it` }
      : { ...row, status: "pass" };
  });
}

/**
 * One check per connector the watch has seen: broken while there is something nobody has looked at. When `due`, the connectors that can be listed
 * from here are listed and compared first; one that does not answer is judged on what was last seen of it.
 *
 * @param {{ tenant: object, stateDir: string, clientsDir: string, due: boolean, list?: typeof listTools }} args
 */
export async function watchRows({ tenant, stateDir, clientsDir, due, list = listTools }) {
  const listed = {};
  if (due) {
    await Promise.all(liveServers(tenant).filter(isListable).map(async (server) => {
      const prepared = serverProbeHeaders({ server, tenant, clientsDir });
      if (prepared.error) return;
      const answer = await list({ url: server.transport.url, headers: prepared.headers });
      if (answer.ok) listed[server.name] = answer.tools.map((tool) => ({ name: tool.name, readOnly: tool.annotations?.readOnlyHint === true }));
    }));
  }
  const { servers } = due ? updateWatch({ stateDir, tenant, listed }) : readWatch(stateDir);
  return Object.entries(servers).map(([name, entry]) => {
    const row = { name: `${name} tools`, failAfter: 1 };
    if (!needsLooking(entry)) return { ...row, status: "pass" };
    const summary = summaryOf(entry);
    return { ...row, status: "fail", reason: summary, detail: { connector: name, summary } };
  });
}

/**
 * @param {{ repoRoot: string, tenant: string, compose?: string, json?: boolean, env?: NodeJS.ProcessEnv, deps?: object }} args
 *   `deps` are the test seams: `now` (a Date), `ps`, `ingress`, `server`, `code`, `push`, `close`, `stateDir`, `maintenanceDir`, `log`, `resolved` (a `{ tenant, tenantDir }`).
 */
export async function runSelfMonitor({ repoRoot, tenant: tenantId, compose: composeArg, json = false, env = process.env, deps = {} }, out = console.log) {
  const { tenant, tenantDir } = deps.resolved ?? resolveTenant(tenantId);
  if (!tenant.features.selfMonitor) {
    out(`self-monitor: features.selfMonitor is off for ${tenant.id}; nothing to check`);
    return { exitCode: 0, state: null };
  }
  const compose = composeFileFor({ repoRoot, compose: composeArg, env });
  const log = deps.log ?? ((line) => console.error(`[self-monitor] ${line}`));
  const clientsDir = installClientsDir(env);
  const where = { repoRoot, tenantDir, clientsDir, installEnv: installEnvFile(env) };
  const dir = deps.stateDir ?? env.VERA_SELF_MONITOR_DIR ?? join(defaultOutDir(tenant.id), "self-monitor");
  const at = deps.now ?? new Date();
  const now = at.toISOString();

  const socket = env.VERA_DOCKER_SOCKET;
  const quiet = quietUntil(deps.maintenanceDir ?? env.VERA_MAINTENANCE_DIR ?? maintenanceDir(defaultOutDir(tenant.id)), at.getTime());
  const list = deps.ps ?? (socket ? () => guardedPs({ socket, project: env.VERA_COMPOSE_PROJECT || "vera" }) : async () => defaultPs({ compose, outDir: defaultOutDir(tenant.id) }));
  const ingress = deps.ingress ?? (() => checkIngress(tenant, { publicFn: checkDoor }));
  const server = deps.server ?? ((entry) => checkServer({ server: entry, tenant, clientsDir, compose, checkEnvVarFn: () => ({ present: true }) }));
  const lazy = deps.lazy ?? (() => readActivatorStatus());

  let state = readState(dir);
  const ps = async () => {
    const seen = await list();
    if (seen) state = { ...state, containers: countRestarts(state.containers ?? {}, seen, { now: at.getTime(), last: Date.parse(state.at ?? now), quietUntil: quiet }) };
    return seen;
  };
  const serversDue = state.serversAt === null || at.getTime() - Date.parse(state.serversAt) >= SERVERS_EVERY_MS;
  // The watch's file is beside the check's own folder, in the state directory.
  const tools = deps.tools ?? ((due) => watchRows({ tenant, stateDir: dirname(dir), clientsDir, due }));
  const { results, ran, serversRan } = await collectChecks({ tenant, where, ps, ingress, server, serversDue, lazy, code: deps.code, tools, outages: () => outageRows(dirname(dir)) });
  state = step(state, results, { now, ran });
  if (serversRan) state = { ...state, serversAt: now };

  const events = owed(state, { now: at.getTime(), quietUntil: quiet });
  if (events.length > 0) {
    // The installation's health is its owner's to hear.
    const owner = ownerUserIdOf(tenant);
    if (owner === null) {
      log(`${events.length} change${events.length === 1 ? "" : "s"} to tell, and the tenant has no access.ownerUserId to tell them to: set it (the installer does once the first administrator exists)`);
    } else {
      const push = deps.push ?? (async (payload, options) => (await import("../notify/librechat-say.mjs")).pushToEveryDevice(payload, options));
      const close = deps.close ?? (async (tags, options) => (await import("../notify/librechat-say.mjs")).closeNotifications({ tags, userId: owner }, options));
      for (const message of messagesFor(events, { checks: state.checks, tenant, words: notificationsIn(tenant.locale?.default) })) {
        try {
          if (!message.payload) {
            if (message.close) await close(message.close, { tenant, now: at.getTime() });
            state = settle(state, message.covers);
            continue;
          }
          const result = await push(message.payload, { userId: owner, tenant, now: at.getTime() });
          if (reached(result)) {
            state = settle(state, message.covers, message.payload.tag);
            log(`told the owner: ${message.payload.from}`);
          } else {
            log(`could not reach the owner's devices (${(result.failed ?? []).join("; ")}); will try again`);
          }
        } catch (error) {
          log(`push failed (${error?.message ?? error}); will try again`);
        }
      }
    }
  }

  writeState(dir, state);
  const broken = Object.entries(state.checks).filter(([, entry]) => entry.status === "broken");
  if (json) out(JSON.stringify(state, null, 2));
  else for (const [name, entry] of Object.entries(state.checks)) if (entry.status === "broken" || entry.last === "fail") out(`${name}: ${entry.status === "broken" ? "broken" : "failed once"} (${entry.reason})`);
  // The pass itself succeeded when it ran to the end: a broken service is the owner's news, not a failed timer run.
  return { exitCode: 0, state, broken: broken.map(([name]) => name) };
}
