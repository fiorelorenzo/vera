// `veractl self-monitor --tenant <id> [--compose <path>] [--json]`: one pass of the installation's own check. The compose service runs it every minute.
//
// What it checks is what `veractl doctor` checks on the compose profile, as the same functions: every container the tenant's features enable is running and not
// unhealthy (`judgeComposeServices`), the way in answers (`checkIngress`), and the connectors that declare a healthcheck answer a real call (`checkServer`, which
// is the check that sees a key that expired), and, with Vera Code, whether each of its trackers answers its token and each runner its
// heartbeat (`checkCode`). The containers come from the daemon through a read-only guard's socket (`VERA_DOCKER_SOCKET`,
// `docker-guard.mjs` `monitor` mode) in a container, and from `docker compose ps` on a host.
//
// What it does with it. A check that FAILS TWICE IN A ROW is broken: the owner is pushed once, in the check's own words. A broken check that PASSES TWICE IN A ROW is
// back: the owner is pushed once. One failed pass is nothing (a restart, a slow answer), and a check that flaps never gets past the debounce. A break the owner was
// never told about (it healed before the second failure was pushed) is not announced as a recovery. A push that did not reach anyone's devices is not remembered as sent
// and is tried again on the next pass. Several checks that change in one pass are one push, not one each.
//
// And the rules of the connectors (`shared/tool-watch.mjs`): a connector whose maker renamed or added tools is told once, until somebody looks. It lists the
// ones it can reach by itself as often as it calls them; the others are compared at a sync, and both write the same file.
//
// The push is the one the budget guard uses (`pushToEveryDevice`, `src/services/notify/librechat-say.mjs`): to every device of the owner, a path of the head that opens the
// Features area of Settings, where the last result is shown. It never goes through the chat: the head is one of the things that may be down.
//
// What it leaves: `<state>/self-monitor/state.json` (`VERA_SELF_MONITOR_DIR`), the debounce counters and the last result of every check, which the Settings service reads
// (`src/services/settings/health.mjs`).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { clientsDir as installClientsDir, installEnvFile } from "../../tenant/install.mjs";
import { connectorsPath, healthPath } from "../../shared/push-path.mjs";
import { healthTag } from "../../shared/push-tags.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";
import { defaultPs, guardedPs, judgeComposeServices, checkIngress } from "../../install/doctor-compose.mjs";
import { checkCode } from "../../install/doctor-code.mjs";
import { readActivatorStatus } from "../../install/lazy-services.mjs";
import { probedServers } from "../../install/service-spec.mjs";
import { CliError } from "../../cli/lib/errors.mjs";
import { composeFileFor, checkServer, checkTunnel } from "../../cli/lib/doctor.mjs";
import { defaultOutDir } from "../../cli/lib/render.mjs";
import { resolveTenant } from "../../cli/lib/tenant-resolve.mjs";
import { listTools } from "../../cli/lib/mcp-probe.mjs";
import { serverProbeHeaders } from "../../cli/lib/probe-headers.mjs";
import { liveServers } from "../../tenant/assignment-tools.mjs";
import { isListable, needsLooking, readWatch, summaryOf, updateWatch } from "../../shared/tool-watch.mjs";

/** A check is broken after this many failed passes in a row. */
export const FAIL_AFTER = 2;
/** A broken check is back after this many passing passes in a row. */
export const RECOVER_AFTER = 2;
/** The connectors are called for real, so they are asked this often, not every pass. */
export const SERVERS_EVERY_MS = 5 * 60_000;
/** The most checks a message lists by name; the rest are counted. */
const LISTED = 4;
const STATE_FILE = "state.json";

/**
 * @typedef {{ group: string, status: "ok" | "broken", last: "pass" | "fail", reason: string | null, fails: number, passes: number, since: string, told: boolean, owes: "down" | "up" | null }} Entry
 * @typedef {{ version: 1, at: string | null, serversAt: string | null, checks: Record<string, Entry> }} State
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
      entry.reason = result.reason ?? "failed";
      entry.fails += 1;
      entry.passes = 0;
      if (entry.status === "ok" && entry.fails >= (result.failAfter ?? failAfter)) {
        entry.status = "broken";
        entry.since = now;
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

/** What the owner is owed: one `{ name, kind: "down" | "up", reason, since }` for each check whose change has not been told yet. */
export function owed(state) {
  return Object.entries(state.checks)
    .filter(([, entry]) => entry.owes)
    .map(([name, entry]) => ({ name, kind: entry.owes, reason: entry.reason, since: entry.since, ...(entry.detail === undefined ? {} : { detail: entry.detail }) }));
}

/** Marks what was told: a break is remembered as told (so its recovery is owed), a recovery clears the check's record of having told. */
export function settle(state, covers) {
  const checks = structuredClone(state.checks);
  for (const { name, kind } of covers) {
    const entry = checks[name];
    if (!entry || entry.owes !== kind) continue;
    entry.owes = null;
    entry.told = kind === "down";
  }
  return { ...state, checks };
}

/**
 * The pushes for what is owed: at most one about breaks and one about recoveries, in the tenant's language, with the check's own sentence.
 *
 * @param {{ name: string, kind: "down" | "up", reason: string | null }[]} events
 * @param {{ words: ReturnType<typeof chatStrings>["health"], persona: string, now: number }} options
 * @returns {{ payload: { from: string, text: string, path: string, tag: string }, covers: { name: string, kind: string }[] }[]}
 */
export function messagesFor(events, { words, persona, now }) {
  // A connector whose tools changed is a message of its own, which opens the Connectors area.
  const out = events
    .filter((event) => event.detail !== undefined && event.kind === "down")
    .map(({ name, kind, detail }) => ({
      payload: { from: words.title(persona), text: words.tools(detail.connector, String(detail.summary).replace(/[.\s]+$/, "")), path: connectorsPath(), tag: healthTag(name) },
      covers: [{ name, kind }],
    }));
  for (const kind of ["down", "up"]) {
    const list = events.filter((event) => event.kind === kind && event.detail === undefined);
    if (list.length === 0) continue;
    let text;
    if (list.length === 1) {
      text = kind === "down" ? words.down(list[0].name, String(list[0].reason ?? "").replace(/[.\s]+$/, "")) : words.up(list[0].name);
    } else {
      const lines = list.slice(0, LISTED).map((event) => (kind === "down" ? `- ${event.name}: ${String(event.reason ?? "").replace(/[.\s]+$/, "")}` : `- ${event.name}`));
      if (list.length > LISTED) lines.push(`- ${words.more(list.length - LISTED)}`);
      text = [kind === "down" ? words.downMany(list.length) : words.upMany(list.length), ...lines].join("\n");
    }
    out.push({
      payload: { from: words.title(persona), text, path: healthPath(), tag: list.length === 1 ? healthTag(list[0].name) : `health-${kind}-${now}` },
      covers: list.map(({ name }) => ({ name, kind })),
    });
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
export async function collectChecks({ tenant, where, ps, ingress, server, serversDue, lazy = async () => undefined, code = () => checkCode(tenant), tools = async () => [] }) {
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
  // Read every pass, so what a sync found is told within a minute; the tools themselves are listed when the connectors are called.
  ran.push("tools");
  for (const row of await tools(serversDue)) results.push({ ...row, group: "tools" });
  return { results, ran, serversRan: serversDue };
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
 *   `deps` are the test seams: `now` (a Date), `ps`, `ingress`, `server`, `code`, `push`, `stateDir`, `log`, `resolved` (a `{ tenant, tenantDir }`).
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
  const ps = deps.ps ?? (socket ? () => guardedPs({ socket, project: env.VERA_COMPOSE_PROJECT || "vera" }) : async () => defaultPs({ compose, outDir: defaultOutDir(tenant.id) }));
  const ingress = deps.ingress ?? (() => checkIngress(tenant, { publicFn: checkTunnel }));
  const server = deps.server ?? ((entry) => checkServer({ server: entry, tenant, clientsDir, compose, checkEnvVarFn: () => ({ present: true }) }));
  const lazy = deps.lazy ?? (() => readActivatorStatus());

  let state = readState(dir);
  const serversDue = state.serversAt === null || at.getTime() - Date.parse(state.serversAt) >= SERVERS_EVERY_MS;
  // The watch's file is beside the check's own folder, in the state directory.
  const tools = deps.tools ?? ((due) => watchRows({ tenant, stateDir: dirname(dir), clientsDir, due }));
  const { results, ran, serversRan } = await collectChecks({ tenant, where, ps, ingress, server, serversDue, lazy, code: deps.code, tools });
  state = step(state, results, { now, ran });
  if (serversRan) state = { ...state, serversAt: now };

  const events = owed(state);
  if (events.length > 0) {
    const owner = ownerUserIdOf(tenant);
    if (owner === null) {
      log(`${events.length} change${events.length === 1 ? "" : "s"} to tell, and the tenant has no access.ownerUserId to tell them to: set it (the installer does once the first administrator exists)`);
    } else {
      const push = deps.push ?? (async (payload, options) => (await import("../notify/librechat-say.mjs")).pushToEveryDevice(payload, options));
      const words = chatStrings(tenant.locale?.default).health;
      const persona = tenant.persona?.name ?? chatStrings(tenant.locale?.default).pushTitle;
      for (const message of messagesFor(events, { words, persona, now: at.getTime() })) {
        try {
          const result = await push(message.payload, { tenant, now: at.getTime() });
          if (reached(result)) {
            state = settle(state, message.covers);
            log(`told the owner: ${message.payload.text.split("\n")[0]}`);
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
