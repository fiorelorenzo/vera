import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutFor } from "../install.mjs";
import { DEFAULTS, runUpdate, tail } from "./run.mjs";
import { readActive } from "./head-switch.mjs";
import { backupLockFile, readJson, updatePaths } from "./state.mjs";

const digest = (c) => `sha256:${c.repeat(64)}`;
const images = (c) => ({ head: `r/librechat@${digest(c)}`, services: `r/vera-services@${digest(c)}`, worker: `r/vera-worker@${digest(c)}` });
// What the previous release left of the coding agents' services: compose does not remove them, so the update looks for them by their labels and networks.
const LEFTOVER = () => ({
  containers: [["c1", "vera-dispatch", "dispatch"], ["c2", "vera-reap", "reap"], ["c3", "vera-docker-guard-agents", "docker-guard-agents"], ["c4", "vera-agents-probe", "agents-probe"]],
  // dispatch and reap are on the host's network (`network_mode: host`): only the guard, the probe and a run's own container sit on the two networks.
  attached: [["c3", "vera-docker-guard-agents"], ["c4", "vera-agents-probe"], ["c5", "vera-agent-run-x"]],
  networks: ["vera-agents", "vera-agent-runs", "vera-memory"],
  volumes: ["vera_docker-guard-agents-socket", "vera_librechat-data"],
});
const COMPOSE = "name: vera\nservices:\n  api:\n    image: x\n  api-next:\n    image: x\n";
const SERVICES = ["api", "api-next", "head-switch", "mongodb", "escalation", "settings", "docker-guard-settings", "activator", "docker-guard-lazy"];

/**
 * An installation on disk (a root, its state and install.env, a tenant with no browser) and an engine that answers from a script: every `docker` call is recorded in order,
 * the door is the file the switch writes, and a head answers on the port a test has up.
 */
function world({ current = "1.0.0", doctor = [0], layoutDoor = true, health = {}, procNet = () => "", runs = [], previous = null, composeText = COMPOSE, candidateUp = true, signal = "ok", onSync = null, services = SERVICES, leftover = null, listFails = false, rolesCode = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "update-run-"));
  const L = { ...layoutFor(root, "t"), tenantId: "t" };
  for (const dir of [L.state, L.configHome, join(L.tenantDir), join(L.product, "deploy/compose"), L.svcHome]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(L.tenantDir, "tenant.yaml"), "id: t\n");
  writeFileSync(join(L.product, "deploy/compose/compose.yml"), composeText);
  writeFileSync(L.installEnv, `VERA_SERVICES_IMAGE=${images("a").services}\nVERA_WORKER_IMAGE=${images("a").worker}\nVERA_HEAD_IMAGE=${images("a").head}\n`);
  writeFileSync(join(L.state, "image"), "vera-librechat:old\n");
  writeFileSync(join(L.state, "image.base"), `${images("a").head}\n`);
  const p = updatePaths(L.state);
  mkdirSync(p.dir, { recursive: true });
  writeFileSync(p.release, JSON.stringify({ version: current, images: images("a"), overlay: "vera-librechat:old", installedAt: "2026-01-01T00:00:00Z" }));
  if (previous) {
    mkdirSync(p.previousDir, { recursive: true });
    writeFileSync(p.previousRelease, JSON.stringify(previous.record));
    mkdirSync(join(p.previousDir, "product/deploy/compose"), { recursive: true });
    writeFileSync(join(p.previousDir, "product/deploy/compose/compose.yml"), previous.compose ?? COMPOSE);
  }
  const calls = [];
  const doctorCodes = [...doctor];
  let now = Date.parse("2026-11-01T12:00:00Z");
  const doorPort = () => readActive(L.state);
  const up = new Set(Object.keys(health).length ? Object.keys(health).map(Number) : [3081]);
  // The door (a container) or, on an installation with none, the head itself answers on 3080.
  const here = { door: layoutDoor, directHead: !layoutDoor };
  const runDir = join(L.svcHome, ".local/state/agent-pickup/runs");
  for (const r of runs) {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, `${r}.json`), JSON.stringify({ identifier: r, state: "running", worktree: null }));
  }
  const left = leftover ? structuredClone(leftover) : { containers: [], attached: [], networks: [], volumes: [] };
  const socketsDir = join(root, "run", "sockets", "agents");
  const lines = [];
  const io = {
    log: (line) => lines.push(line),
    now: () => now,
    sleep: async (ms) => { now += ms; sleeps.push(ms); onSleep?.(); },
    procNet: async () => [procNet(now), ""],
    fetch: async (url, init) => {
      const u = new URL(url);
      if (u.port === "3080" && !here.door) {
        calls.push("direct 3080");
        if (!here.directHead) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
        return new Response("ok", { status: 200 });
      }
      if (u.port === "3080") {
        const port = doorPort();
        calls.push(`door ${port}`);
        return new Response("ok", { status: up.has(port) ? 200 : 502, headers: init?.headers?.["x-vera-probe"] ? { "x-vera-head": String(port) } : {} });
      }
      const ok = up.has(Number(u.port)) && (health[u.port] ?? 200) === 200;
      return new Response("ok", { status: ok ? 200 : 503 });
    },
    exec: async (cmd, args, o) => {
      const line = `${cmd} ${args.join(" ")}`;
      calls.push(line);
      const out = (stdout = "", code = 0) => ({ code, stdout, stderr: "" });
      if (args[0] === "exec" && args.includes("sh")) {
        if (signal === "throw") throw new Error("docker is gone");
        return signal === "fail" ? { code: 1, stdout: "", stderr: "cat: can't open '/tmp/librechat-head.pid': No such file or directory" } : out();
      }
      // The engine ANDs repeated filters, so a query that names two services finds nothing.
      const filters = args.flatMap((a, i) => (args[i - 1] === "--filter" ? [String(a)] : []));
      if (args[0] === "ps" && filters.includes("label=com.docker.compose.service=tunnel")) return out(left.containers.filter(([, , service]) => service === "tunnel").map(([id]) => id).join("\n"));
      if (args[0] === "ps" && args.some((a) => String(a).startsWith("{{.ID}}"))) {
        if (listFails) return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
        const labelsOf = ([, , service]) => ({ "com.docker.compose.project": "vera", "com.docker.compose.service": service });
        const wanted = filters.filter((f) => f.startsWith("label=")).map((f) => f.slice(6).split("="));
        return out(left.containers.filter((c) => wanted.every(([k, v]) => labelsOf(c)[k] === v)).map(([id, name, service]) => `${id} ${name} ${service}`).join("\n"));
      }
      if (args[0] === "ps" && args.includes("-aq") && filters.some((f) => f.startsWith("network="))) {
        const nets = filters.filter((f) => f.startsWith("network=")).map((f) => f.slice(8));
        return out(nets.every((n) => left.networks.includes(n)) ? left.attached.map(([id]) => id).join("\n") : "");
      }
      if (args[0] === "volume" && args[1] === "ls") return out(left.volumes.join("\n"));
      if (args[0] === "volume" && args[1] === "rm") { left.volumes = left.volumes.filter((v) => v !== args[2]); return out(); }
      if (args[0] === "network" && args[1] === "ls") return out(left.networks.join("\n"));
      if (args[0] === "network" && args[1] === "rm") { left.networks = left.networks.filter((n) => n !== args[2]); return out(); }
      if (args[0] === "rm" && args[1] === "-f" && args.slice(2).some((id) => left.containers.some(([c]) => c === id) || left.attached.some(([c]) => c === id))) {
        const gone = new Set(args.slice(2));
        left.containers = left.containers.filter(([id]) => !gone.has(id));
        left.attached = left.attached.filter(([id]) => !gone.has(id));
        return out();
      }
      if (args[0] === "ps") return out(layoutDoor ? "vera-head-switch\n" : "");
      if (args[0] === "image" && args[1] === "inspect") return out();
      if (args[0] === "images") return out("");
      if (args[0] === "compose" && args.includes("config")) return out(services.join("\n"));
      if (args[0] === "run" && args.includes("doctor")) return out("", doctorCodes.length > 1 ? doctorCodes.shift() : doctorCodes[0]);
      if (args[0] === "run" && args.includes("build.mjs")) return out();
      if (args[0] === "run" && args.includes("render")) return out();
      if (args[0] === "run" && args.includes("src/render/sync-roles.mjs")) return out(rolesCode === 0 ? "applied 2 changes across 2 roles\n" : "", rolesCode);
      if (args[0] === "run" && args.includes("sync")) { onSync?.(join(L.state, "librechat.yaml"), o?.onLine); return out(); }
      if (args[0] === "compose" && args.includes("api-next") && args.includes("up")) { if (candidateUp) up.add(3082); return out(); }
      if (args[0] === "compose" && args.includes("stop") && args.at(-1) === "api") { here.directHead = false; return out(); }
      if (args[0] === "compose" && args.includes("up") && args.at(-1) === "head-switch") { here.door = true; return out(); }
      if (args[0] === "compose" && args.includes("rm") && args.at(-1) === "head-switch") { here.door = false; return out(); }
      if (args[0] === "compose" && args.includes("api") && args.includes("up")) { if (here.door) up.add(3081); else here.directHead = true; return out(); }
      if (args[0] === "compose" && args.includes("api-next") && args.includes("rm")) { up.delete(3082); return out(); }
      return out();
    },
  };
  const sleeps = [];
  let onSleep = null;
  return { L, io, calls, lines, p, up, sleeps, left, socketsDir, doorPort, setOnSleep: (fn) => { onSleep = fn; }, clock: () => now, runDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const target = (version, c = "b") => ({ version, images: images(c) });
const indexOfCall = (calls, re, from = 0) => calls.findIndex((c, i) => i >= from && re.test(c));
const FAST = { doctorPauseSeconds: 0, healthSeconds: 10, drainSeconds: 30 };

test("the candidate step says what it is doing, each phase with its time and the sync voice by voice", async () => {
  const statuses = [];
  let w;
  const onSync = (_yaml, line) => {
    line("memory: 4 of 9 mounted");
    line("  + recall_mcp_memory");
    line("acme: 12 eager tools, 3,000 of 9,000 budget tokens (33%)");
    statuses.push(readJson(w.p.status).detail);
  };
  w = world({ onSync });
  try {
    await runUpdate({ layout: w.L, plan: { id: "u-phases", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    const log = readFileSync(w.p.log, "utf8");
    for (const name of ["starting the next head", "waiting for the next head to answer", "reading the next head's page and configuration", "syncing the agents", "syncing the roles", "doctor, attempt 1 of"]) {
      assert.match(log, new RegExp(`${name}.*: done in \\d+ s`), name);
    }
    assert.match(log, /sync: acme: 12 eager tools/);
    assert.doesNotMatch(log, /recall_mcp_memory/);
    assert.deepEqual(statuses, ["syncing the agents (acme)"]);
    assert.equal(readJson(w.p.status).detail, null);
  } finally {
    w.cleanup();
  }
});

test("an update moves the door to the next head before the running head's container is touched, and back only after the replaced one answers", async () => {
  const w = world();
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u1", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.deepEqual(result, { outcome: "done", message: null });
    const c = w.calls;
    const candidate = indexOfCall(c, /compose .*--profile head-next .*up -d --no-deps api-next/);
    const toNext = indexOfCall(c, /^door 3082$/);
    const doctor = indexOfCall(c, /run .* doctor /);
    const replace = indexOfCall(c, /compose .* up -d --no-deps api$/);
    const toHead = indexOfCall(c, /^door 3081$/, replace);
    // The Settings guard names the head's image: replaced with the other services while the previous head still ran, it is made again once the new head is the head.
    const guard = indexOfCall(c, /compose .* up -d --no-deps docker-guard-settings$/, replace);
    assert.ok(guard > replace && guard < toHead, "the guard follows the head before the door goes back to it");
    const removeNext = indexOfCall(c, /compose .* rm -sf api-next/);
    assert.ok(candidate >= 0 && candidate < toNext, "the next head starts, then the door moves to it");
    assert.ok(toNext < doctor, "doctor runs with the next head answering");
    assert.ok(doctor < replace, "the running head's container is made again only after doctor passed");
    assert.ok(replace < toHead && toHead < removeNext, "the door goes back to the replaced head before the next head is removed");
    assert.equal(c.filter((l) => /stop api|rm -f vera-librechat/.test(l)).length, 0, "the head that answered is never stopped on its own");
    const sync = c.find((l) => /^docker run .* sync --tenant /.test(l));
    assert.ok(sync && sync.includes("-e LIBRECHAT_URL=http://127.0.0.1:3082") && sync.includes("-e LIBRECHAT_CONTAINER=vera-librechat-next"), "the agents are synced, and their stdio tools read, through the next head");
    const roles = indexOfCall(c, /^docker run .* node src\/render\/sync-roles\.mjs --write/);
    assert.ok(roles > c.indexOf(sync) && roles < toNext, "the roles are converged after the agents, before the door moves to the next head");
    assert.ok(c[roles].includes("-e LIBRECHAT_URL=http://127.0.0.1:3082") && c[roles].includes(`-e VERA_TENANT_DIR=${w.L.tenantDir}`), "the roles are synced through the next head, for this installation's tenant");
    assert.ok(w.lines.includes("the head's roles: applied 2 changes across 2 roles"), "the update's log says what the role sync did");
    assert.equal(w.doorPort(), 3081);
    const record = readJson(w.p.release);
    assert.equal(record.version, "1.1.0");
    assert.equal(readJson(w.p.previousRelease).version, "1.0.0", "what it replaced is kept to go back to");
    assert.equal(readJson(w.p.status).outcome, "done");
    assert.ok(!existsSync(w.p.lock), "the lock is released");
    assert.ok(!existsSync(join(w.L.state, "image.next")), "the next head's image is now the head's");
  } finally {
    w.cleanup();
  }
});

test("a role sync that fails rolls the update back before the door moves, and says why", async () => {
  const w = world({ rolesCode: 1 });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u-roles", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /sync of the roles through the next head failed/);
    assert.equal(indexOfCall(w.calls, /^door 3082$/), -1, "the door never moved to the next head");
    assert.equal(readJson(w.p.release).version, "1.0.0", "the release in place is still the previous one");
  } finally {
    w.cleanup();
  }
});

test("a release that fails doctor puts the door back on the head that kept running and the previous release back, and the head's container is never replaced", async () => {
  const w = world({ doctor: [1, 1, 1] });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u2", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /did not pass `doctor`/);
    const c = w.calls;
    assert.equal(c.filter((l) => /run .* doctor /.test(l)).length, 3, "doctor is tried three times before the update is called failed");
    const back = indexOfCall(c, /^door 3081$/, indexOfCall(c, /^door 3082$/));
    const removeNext = indexOfCall(c, /compose .* rm -sf api-next/);
    assert.ok(back > 0 && back < removeNext, "the door goes back before the next head is removed");
    assert.equal(w.doorPort(), 3081);
    assert.equal(c.filter((l) => /compose .* up -d --no-deps api$/.test(l)).length, 0, "the head's container was not made again");
    assert.equal(readJson(w.p.release).version, "1.0.0", "the record still says the release it came from");
    assert.equal(readFileSync(w.L.installEnv, "utf8").includes(images("b").services), false, "install.env is back to the previous images");
    assert.equal(readFileSync(join(w.L.state, "image"), "utf8").trim(), "vera-librechat:old");
    assert.equal(readJson(w.p.status).outcome, "rolled-back");
  } finally {
    w.cleanup();
  }
});

test("an update that is undone leaves the rollback where it was: the release the last update that stayed had replaced, or nothing when none had", async () => {
  const older = { version: "0.9.0", images: images("a"), overlay: "vera-librechat:older", installedAt: "2026-01-01T00:00:00Z" };
  const kept = world({ doctor: [1, 1, 1], previous: { record: older } });
  try {
    const result = await runUpdate({ layout: kept.L, plan: { id: "u3", kind: "update", target: target("1.1.0"), options: FAST }, io: kept.io });
    assert.equal(result.outcome, "rolled-back");
    assert.equal(readJson(kept.p.previousRelease).version, "0.9.0", "a rollback still goes to the release the last update that stayed replaced");
    assert.equal(existsSync(kept.p.earlier), false);
  } finally {
    kept.cleanup();
  }
  const first = world({ doctor: [1, 1, 1] });
  try {
    const result = await runUpdate({ layout: first.L, plan: { id: "u4", kind: "update", target: target("1.1.0"), options: FAST }, io: first.io });
    assert.equal(result.outcome, "rolled-back");
    assert.equal(existsSync(first.p.previousRelease), false, "no update has replaced anything, so there is nothing to roll back to");
  } finally {
    first.cleanup();
  }
});

test("a check that fails once and passes on the second attempt is an update that succeeded", async () => {
  const w = world({ doctor: [1, 0] });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u3", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.equal(w.calls.filter((l) => /run .* doctor /.test(l)).length, 2);
  } finally {
    w.cleanup();
  }
});

test("a next head that never answers is removed, the door never moves, and the installation is as it was", async () => {
  const w = world({ candidateUp: false });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u4", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /the next head did not answer on 127\.0\.0\.1:3082/);
    assert.ok(!w.calls.includes("door 3082"), "traffic was never sent to it");
    assert.ok(w.calls.some((l) => /rm -sf api-next/.test(l)));
    assert.equal(w.doorPort(), 3081);
  } finally {
    w.cleanup();
  }
});

test("the old head is stopped only when nothing is connected to it: connections still open hold it, and the cap lets go", async () => {
  const w = world({ procNet: () => "  sl  local_address rem_address st\n   0: 0100007F:0C09 0100007F:9C40 01 0 0 0 0\n" });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u5", kind: "update", target: target("1.1.0"), options: { ...FAST, drainSeconds: 20 } }, io: w.io });
    assert.equal(result.outcome, "done");
    // The head that was running kept a connection open throughout: the update waited the cap, 20 s of two-second looks, and went on.
    assert.ok(w.sleeps.filter((ms) => ms === 2000).length >= 10, "it waited");
  } finally {
    w.cleanup();
  }
});

const callsOf = (w, re) => w.calls.filter((l) => re.test(l));
const retired = (w) => callsOf(w, /^docker (rm -f|network rm) /);

test("what the previous release left of the coding agents' services is removed once the new release answers, after the working run ends", async () => {
  const w = world({ runs: ["run-a"], leftover: LEFTOVER() });
  mkdirSync(w.socketsDir, { recursive: true });
  for (const name of ["dispatch", "reap"]) mkdirSync(join(w.L.state, "svc", name, "credentials"), { recursive: true });
  for (const name of ["run.sock", "relay.sock", "memory.sock"]) writeFileSync(join(w.socketsDir, name), "");
  try {
    let wakes = 0;
    w.setOnSleep(() => {
      // The run ends after the update has waited for it for a while.
      if (w.calls.some((l) => /compose .* up -d --no-deps api$/.test(l)) && ++wakes === 4) rmSync(join(w.runDir, "run-a.json"));
      if (existsSync(join(w.runDir, "run-a.json"))) assert.ok(existsSync(join(w.L.state, "svc", "dispatch", "credentials")), "the credentials dispatch has mounted stay while it waits for a run");
    });
    const result = await runUpdate({ layout: w.L, plan: { id: "u6", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const replaceHead = indexOfCall(w.calls, /compose .* up -d --no-deps api$/);
    const removal = indexOfCall(w.calls, /^docker rm -f c1 c2 c3 c4 c5$/);
    assert.ok(replaceHead > 0 && removal > replaceHead, "the head is in place before anything is removed");
    assert.ok(wakes >= 4, "it waited for the run");
    assert.ok(w.calls.indexOf("docker network rm vera-agents") > removal && w.calls.includes("docker network rm vera-agent-runs"), "then the two networks");
    assert.equal(w.calls.includes("docker network rm vera-memory"), false, "no other network is touched");
    assert.deepEqual(w.left, { containers: [], attached: [], networks: ["vera-memory"], volumes: ["vera_librechat-data"] });
    assert.ok(w.calls.includes("docker volume rm vera_docker-guard-agents-socket"), "the guard's engine volume goes too");
    assert.equal(existsSync(join(w.L.state, "svc", "dispatch")) || existsSync(join(w.L.state, "svc", "reap")), false, "their credential copies go after the wait, not at the render");
    assert.equal(existsSync(join(w.socketsDir, "run.sock")) || existsSync(join(w.socketsDir, "relay.sock")), false, "dispatch's sockets are gone");
    assert.equal(existsSync(join(w.socketsDir, "memory.sock")), false, "nor the old run-token listener of the memory gate");
    assert.equal(existsSync(w.socketsDir), true, "the directory stays: the Settings service mounts it");
    assert.ok(w.lines.some((l) => /coding agent services are retired|coding agents' services are retired/.test(l)));
    assert.ok(w.lines.some((l) => /coding-data remove/.test(l) && /Nothing removes it by itself/.test(l)), "the run records are still on disk, and the update says which command removes them");
    assert.equal(existsSync(join(w.L.svcHome, ".local/state/agent-pickup/runs")), true, "and it removed none of them");
    assert.ok(!w.calls.slice(0, removal).some((l) => /up -d --no-deps.*\b(dispatch|reap|docker-guard-agents|agents-probe)\b/.test(l)), "the release's compose names none of them, so none is made again");
  } finally {
    w.cleanup();
  }
});

test("the container and files the Cloudflare tunnel left are removed once the new release has passed its check", async () => {
  const w = world({ leftover: { containers: [["c9", "vera-tunnel", "tunnel"]], attached: [], networks: [], volumes: [] } });
  writeFileSync(join(w.L.state, "tunnel.env"), "TUNNEL_TOKEN=x\n");
  mkdirSync(join(w.L.state, "tunnel"), { recursive: true });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u-leftover", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const check = indexOfCall(w.calls, /run .* doctor /);
    const removal = indexOfCall(w.calls, /^docker rm -f c9$/);
    assert.ok(check > -1 && removal > check);
    assert.equal(existsSync(join(w.L.state, "tunnel.env")) || existsSync(join(w.L.state, "tunnel")), false);
  } finally {
    w.cleanup();
  }
});

test("a run that outlasts the bounded wait is said and cut short with the service, and the release is in place either way", async () => {
  const w = world({ runs: ["run-a"], leftover: LEFTOVER() });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u7", kind: "update", target: target("1.1.0"), options: { ...FAST, retireWaitSeconds: 30 } }, io: w.io });
    assert.deepEqual(result, { outcome: "done", message: null });
    assert.ok(w.lines.some((l) => /1 coding agent run\(s\) are still working after 30 s/.test(l)));
    assert.equal(readJson(w.p.release).version, "1.1.0");
    assert.equal(w.left.containers.length, 0, "the containers went all the same");
    assert.ok(existsSync(join(w.runDir, "run-a.json")), "what the run recorded stays on disk");
    assert.equal(w.doorPort(), 3081);
  } finally {
    w.cleanup();
  }
});

test("an update whose plan was written by an updater from before desktops reads the desktop image from the release's manifest, and records it", async () => {
  const w = world();
  try {
    writeFileSync(join(w.L.tenantDir, "tenant.yaml"), "id: t\nfeatures:\n  desktop: true\n");
    const desktop = `r/vera-desktop@${digest("d")}`;
    const asked = [];
    w.io.releaseImage = async ({ version, services }) => (asked.push([version, services]), desktop);
    const result = await runUpdate({ layout: w.L, plan: { id: "u-dt", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.deepEqual(result, { outcome: "done", message: null });
    assert.deepEqual(asked, [["1.1.0", images("b").services]]);
    assert.equal(readJson(w.p.release).images.desktop, desktop);
  } finally {
    w.cleanup();
  }
});

test("an update from a release whose manifest names a worker image to one that names none works, and what runs after it names none", async () => {
  const w = world();
  try {
    assert.ok(readJson(w.p.release).images.worker, "the installation runs a release made while the worker image existed");
    const { worker: _gone, ...noWorker } = images("b");
    const result = await runUpdate({ layout: w.L, plan: { id: "u-nw", kind: "update", target: { version: "1.1.0", images: noWorker }, options: FAST }, io: w.io });
    assert.deepEqual(result, { outcome: "done", message: null });
    const record = readJson(w.p.release);
    assert.equal(record.version, "1.1.0");
    assert.equal("worker" in record.images, false);
    assert.equal(w.calls.filter((l) => /^docker run /.test(l)).some((l) => /VERA_WORKER_IMAGE/.test(l) && l.includes(images("b").services)), false, "the release's own render is not given a worker image");
  } finally {
    w.cleanup();
  }
});

test("a listing the engine refuses is said and is not read as nothing to retire; a removal it refuses prints the commands to finish by hand", async () => {
  const w = world({ leftover: LEFTOVER(), listFails: true });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u-lf", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.ok(w.lines.some((l) => /could not list the project's containers: Cannot connect to the Docker daemon/.test(l)));
    assert.ok(w.lines.some((l) => /could not finish retiring.*docker ps -a --filter label=com\.docker\.compose\.project=vera/.test(l)));
  } finally {
    w.cleanup();
  }
  const v = world({ leftover: LEFTOVER() });
  const exec = v.io.exec;
  v.io.exec = async (cmd, args) => (args[0] === "network" && args[1] === "rm" && args[2] === "vera-agents" ? { code: 1, stdout: "", stderr: "network vera-agents has active endpoints" } : exec(cmd, args));
  try {
    const result = await runUpdate({ layout: v.L, plan: { id: "u-nf", kind: "update", target: target("1.1.0"), options: FAST }, io: v.io });
    assert.equal(result.outcome, "done");
    assert.ok(v.lines.some((l) => /to finish now, run by hand: docker network rm vera-agents/.test(l)), v.lines.join("\n"));
    assert.ok(v.left.networks.includes("vera-agents") && !v.left.networks.includes("vera-agent-runs"), "the other network went");
  } finally {
    v.cleanup();
  }
});

test("a second update changes nothing of it: no container, network or wait, though a stale run record is still on disk", async () => {
  const w = world({ runs: ["run-a"], leftover: LEFTOVER() });
  try {
    const first = await runUpdate({ layout: w.L, plan: { id: "u7a", kind: "update", target: target("1.1.0"), options: { ...FAST, retireWaitSeconds: 30 } }, io: w.io });
    assert.equal(first.outcome, "done");
    assert.ok(retired(w).length > 0);
    const before = w.calls.length;
    const slept = w.sleeps.length;
    const second = await runUpdate({ layout: w.L, plan: { id: "u7b", kind: "update", target: target("1.2.0", "c"), options: FAST }, io: w.io });
    assert.equal(second.outcome, "done");
    const after = w.calls.slice(before);
    assert.deepEqual(after.filter((l) => /^docker (rm -f|network rm) /.test(l)), [], "nothing is removed");
    assert.equal(after.some((l) => /^docker ps -a .*\{\{\.ID\}\}/.test(l)), true, "it did look");
    assert.equal(w.lines.filter((l) => /agents' services are retired/.test(l)).length, 1, "and said nothing the second time");
    assert.equal(w.sleeps.slice(slept).includes(5000), false, "it did not wait for the record of a run that has no service");
  } finally {
    w.cleanup();
  }
});

test("an installation that never ran the agents' services is asked the same questions and removes nothing", async () => {
  const w = world();
  try {
    assert.equal((await runUpdate({ layout: w.L, plan: { id: "u7c", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io })).outcome, "done");
    assert.deepEqual(retired(w), []);
  } finally {
    w.cleanup();
  }
});

test("a rollback leaves the agents' services alone: the release it goes back to runs them", async () => {
  const w = world({ current: "1.1.0", leftover: LEFTOVER(), previous: { record: { version: "1.0.0", images: images("a"), overlay: "vera-librechat:older", installedAt: "2026-01-01T00:00:00Z" } } });
  try {
    assert.equal((await runUpdate({ layout: w.L, plan: { id: "r3", kind: "rollback", target: { version: "1.0.0", images: images("a") }, options: FAST }, io: w.io })).outcome, "done");
    assert.deepEqual(retired(w), []);
  } finally {
    w.cleanup();
  }
});

test("an update is refused while the tenant file names something the new release no longer has, before any container or file is touched", async () => {
  const w = world();
  try {
    writeFileSync(join(w.L.tenantDir, "tenant.yaml"), "id: t\ndeploy:\n  ingress:\n    kind: tunnel\n    tunnelTokenRef: TUNNEL_TOKEN\n");
    const env = readFileSync(w.L.installEnv, "utf8");
    const result = await runUpdate({ layout: w.L, plan: { id: "u-tunnel", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "failed");
    assert.match(result.message, /Cloudflare tunnel was removed: use deploy\.ingress\.kind acme/);
    assert.match(result.message, /Nothing was changed/);
    assert.equal(w.calls.filter((l) => /compose|run /.test(l)).length, 0, "no container was touched");
    assert.equal(readFileSync(w.L.installEnv, "utf8"), env);
  } finally {
    w.cleanup();
  }
});

test("an update is refused while teams are on and the release it would leave to go back to does not know person accounts", async () => {
  const w = world();
  try {
    writeFileSync(join(w.L.tenantDir, "tenant.yaml"), "id: t\nfeatures:\n  teams: true\n");
    const result = await runUpdate({ layout: w.L, plan: { id: "u-teams", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "failed");
    assert.match(result.message, /features\.teams is true .* does not know person accounts, artifacts shared with a team and projects a team owns.*Nothing was changed/);
    assert.equal(w.calls.filter((l) => /compose|run /.test(l)).length, 0, "no container was touched");
  } finally {
    w.cleanup();
  }
});

test("an update is refused when the installation already runs that release or a newer one, and nothing is changed", async () => {
  const w = world({ current: "1.2.0" });
  try {
    for (const version of ["1.2.0", "1.1.0"]) {
      const result = await runUpdate({ layout: w.L, plan: { id: `u-${version}`, kind: "update", target: target(version), options: FAST }, io: w.io });
      assert.equal(result.outcome, "failed");
      assert.match(result.message, /already runs 1\.2\.0|older than 1\.2\.0/);
    }
    assert.equal(w.calls.filter((l) => /compose|run /.test(l)).length, 0, "no container was touched");
    assert.equal(readFileSync(w.L.installEnv, "utf8").includes(images("b").services), false);
  } finally {
    w.cleanup();
  }
});

test("an installation with no door gets one in the update, and the one gap is the head stopped to give up its port", async () => {
  const w = world({ layoutDoor: false });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u9", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const candidate = indexOfCall(w.calls, /--profile head-next .* up -d --no-deps api-next/);
    const stop = indexOfCall(w.calls, /compose .* stop api$/);
    const door = indexOfCall(w.calls, /compose .* up -d --no-deps head-switch/);
    assert.ok(candidate > 0 && candidate < stop && stop < door, "the next head is up and proven before the running one stops, and the door starts right after");
    assert.equal(w.calls.filter((l) => /compose .* stop api$/.test(l)).length, 1);
  } finally {
    w.cleanup();
  }
});

test("a failure after the running head was stopped for the door takes the door down and makes the head again where it was", async () => {
  const w = world({ layoutDoor: false, doctor: [1, 1, 1] });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u10", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    const stop = indexOfCall(w.calls, /compose .* stop api$/);
    const removeDoor = indexOfCall(w.calls, /compose .* rm -sf head-switch/);
    const remake = indexOfCall(w.calls, /compose .* up -d --no-deps api$/, removeDoor);
    assert.ok(stop > 0 && stop < removeDoor && removeDoor < remake, "the door goes before the head takes its port back");
  } finally {
    w.cleanup();
  }
});

test("the subscription streams of a head are ended right after the door left it and before it is drained, for the running head and for the candidate", async () => {
  let w;
  w = world({ procNet: () => { w.calls.push("procNet"); return ""; } });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u20", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const c = w.calls;
    const old = indexOfCall(c, /^docker exec vera-librechat sh -c pid="\$\(cat \/tmp\/librechat-head\.pid\)" && .* && kill -USR2 "\$pid"$/);
    const next = indexOfCall(c, /^docker exec vera-librechat-next sh -c pid=.* kill -USR2 /);
    const toNext = indexOfCall(c, /^door 3082$/);
    const replace = indexOfCall(c, /compose .* up -d --no-deps api$/);
    const toHead = indexOfCall(c, /^door 3081$/, replace);
    const removeNext = indexOfCall(c, /compose .* rm -sf api-next/);
    assert.ok(toNext >= 0 && old > toNext, "the running head is signalled once the door has moved to the candidate");
    assert.ok(indexOfCall(c, /^procNet$/) > old && indexOfCall(c, /^procNet$/) < replace, "and before its connections are counted");
    assert.ok(next > toHead, "the candidate is signalled once the door is back on the replaced head");
    assert.ok(indexOfCall(c, /^procNet$/, toHead) > next && next < removeNext, "and before its connections are counted");
    assert.equal(c.filter((l) => /kill -USR2/.test(l)).length, 2, "one signal for each head, no more");
    assert.ok(w.lines.some((l) => /the head that was running: its subscription streams were asked to end/.test(l)));
  } finally {
    w.cleanup();
  }
});

test("a head that cannot be signalled (no pid file, no handler, the engine refusing) is said once and drained as before, and the update still succeeds", async () => {
  for (const signal of ["fail", "throw"]) {
    let w;
    w = world({ signal, procNet: () => "  sl  local_address rem_address st\n   0: 0100007F:0C09 0100007F:9C40 01 0 0 0 0\n" });
    try {
      const result = await runUpdate({ layout: w.L, plan: { id: `u21-${signal}`, kind: "update", target: target("1.1.0"), options: { ...FAST, drainSeconds: 10 } }, io: w.io });
      assert.equal(result.outcome, "done", signal);
      assert.equal(w.calls.filter((l) => /kill -USR2/.test(l)).length, 2, "each head is tried once");
      assert.equal(w.lines.filter((l) => /the head that was running: its subscription streams could not be ended/.test(l)).length, 1, "said once for the running head");
      assert.equal(w.lines.filter((l) => /the next head: its subscription streams could not be ended/.test(l)).length, 1, "and once for the candidate");
      assert.ok(w.sleeps.filter((ms) => ms === 2000).length >= 5, "the drain waited its cap as it always did");
    } finally {
      w.cleanup();
    }
  }
});

// What a render decides by `previous/release.json` must not flip at the next one (`way-back.mjs`).
test("every render of an update finds the release being left in previous/, and the render of the release put back is told the record previous/ returns to", async () => {
  const older = { version: "0.9.0", images: images("a"), overlay: "vera-librechat:older", installedAt: "2026-01-01T00:00:00Z" };
  const w = world({ doctor: [1, 1, 1], previous: { record: older } });
  try {
    const seen = [];
    const exec = w.io.exec;
    w.io.exec = async (cmd, args, ...rest) => {
      if (args[0] === "run" && args.includes("render")) seen.push({ left: readJson(w.p.previousRelease).version, kept: args.find((a) => a.startsWith("VERA_UPDATE_KEPT_RECORD=")) ?? null });
      return exec(cmd, args, ...rest);
    };
    const result = await update(w, "u4");
    assert.equal(result.outcome, "rolled-back");
    assert.ok(seen.length > 1);
    assert.deepEqual(seen.map((r) => r.left), seen.map(() => "1.0.0"));
    assert.deepEqual(seen.map((r) => r.kept), [...seen.slice(1).map(() => null), `VERA_UPDATE_KEPT_RECORD=${join(w.p.earlier, "release.json")}`]);
  } finally {
    w.cleanup();
  }
});

test("the undo of a rollback tells the render the record previous/ returns to", async () => {
  const w = world({ current: "1.1.0", doctor: [1, 1, 1], previous: { record: { version: "1.0.0", images: images("a"), overlay: "vera-librechat:older", installedAt: "2026-01-01T00:00:00Z" } } });
  try {
    const kept = [];
    const exec = w.io.exec;
    w.io.exec = async (cmd, args, ...rest) => {
      if (args[0] === "run" && args.includes("render")) kept.push(args.find((a) => a.startsWith("VERA_UPDATE_KEPT_RECORD=")) ?? null);
      return exec(cmd, args, ...rest);
    };
    const result = await runUpdate({ layout: w.L, plan: { id: "r3", kind: "rollback", target: { version: "1.0.0", images: images("a") }, options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    assert.equal(kept.at(-1), `VERA_UPDATE_KEPT_RECORD=${join(w.p.rollbackSource, "release.json")}`);
    assert.equal(readJson(w.p.previousRelease).version, "1.0.0");
  } finally {
    w.cleanup();
  }
});

test("a rollback is an update to the release it replaced: the same dance, no migrations, and the release it left becomes the one to go back to", async () => {
  const w = world({ current: "1.1.0", previous: { record: { version: "1.0.0", images: images("a"), overlay: "vera-librechat:older", installedAt: "2026-01-01T00:00:00Z" } } });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "r1", kind: "rollback", target: { version: "1.0.0", images: images("a") }, options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.equal(readJson(w.p.release).version, "1.0.0");
    assert.equal(readJson(w.p.previousRelease).version, "1.1.0", "the newer release is what a second rollback returns to");
    assert.ok(w.calls.some((l) => /--profile head-next .* up -d --no-deps api-next/.test(l)), "it moves the head the way an update does");
  } finally {
    w.cleanup();
  }
});

test("a rollback to a release with no activator removes the activator and its guard before that release's services start, which would otherwise find their addresses held", async () => {
  const before = SERVICES.filter((name) => name !== "activator" && name !== "docker-guard-lazy");
  const w = world({ current: "1.1.0", services: before, previous: { record: { version: "1.0.0", images: images("a"), overlay: "vera-librechat:older", installedAt: "2026-01-01T00:00:00Z" } } });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "r2", kind: "rollback", target: { version: "1.0.0", images: images("a") }, options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const replaced = indexOfCall(w.calls, /compose .* up -d --no-deps .*escalation/);
    assert.ok(replaced > 0);
    for (const name of ["activator", "docker-guard-lazy"]) {
      const looked = indexOfCall(w.calls, new RegExp(`^docker ps -aq --filter label=com.docker.compose.project=vera --filter label=com.docker.compose.service=${name}$`));
      assert.ok(looked > 0 && looked < replaced, `${name}'s containers are looked for and removed before the services are replaced`);
      assert.ok(w.calls.slice(looked, replaced).some((l) => /^docker rm -f /.test(l)), `${name}`);
    }
  } finally {
    w.cleanup();
  }
});

test("an update to a release that has the activator leaves it alone: nothing is looked for by its label", async () => {
  const w = world();
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u9", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.equal(w.calls.filter((l) => /label=com.docker.compose.service=(activator|docker-guard-lazy)/.test(l)).length, 0);
  } finally {
    w.cleanup();
  }
});

test("a rollback to a release from before the door stops the head for a few seconds, and says so before it does anything unless it is told to", async () => {
  const old = "name: vera\nservices:\n  api:\n    image: x\n";
  const previous = { record: { version: "0.9.0", images: images("a"), overlay: "vera-librechat:older", installedAt: "2026-01-01T00:00:00Z" }, compose: old };
  const refused = world({ current: "1.0.0", previous });
  try {
    const r = await runUpdate({ layout: refused.L, plan: { id: "r2", kind: "rollback", target: { version: "0.9.0", images: images("a") }, options: FAST }, io: refused.io });
    assert.equal(r.outcome, "failed");
    assert.match(r.message, /no door in front of its head.*--allow-downtime/);
    assert.equal(refused.calls.filter((l) => /compose .* up|compose .* stop/.test(l)).length, 0);
  } finally {
    refused.cleanup();
  }
  const allowed = world({ current: "1.0.0", previous });
  try {
    const r = await runUpdate({ layout: allowed.L, plan: { id: "r3", kind: "rollback", target: { version: "0.9.0", images: images("a") }, options: { ...FAST, allowDowntime: true } }, io: allowed.io });
    assert.equal(r.outcome, "done");
    assert.ok(allowed.calls.some((l) => /rm -f vera-head-switch vera-librechat-next/.test(l)), "the door and the next head go");
    assert.ok(!allowed.calls.some((l) => /--profile head-next/.test(l)), "no candidate: the release has no such service");
    assert.ok(allowed.calls.some((l) => /compose .* up -d --no-deps --remove-orphans api$/.test(l)));
    assert.ok(!allowed.calls.some((l) => /kill -USR2/.test(l)), "no door, no drain, nothing to end");
  } finally {
    allowed.cleanup();
  }
});

test("a second updater is refused while one runs, and a dead one's lock does not hold the next", async () => {
  const w = world();
  try {
    const live = { id: "other", startedAt: "x" };
    writeFileSync(w.p.lock, JSON.stringify(live));
    writeFileSync(w.p.status, JSON.stringify({ outcome: "running", heartbeat: new Date(w.clock()).toISOString() }));
    await assert.rejects(runUpdate({ layout: w.L, plan: { id: "u11", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io }), /already running/);
    writeFileSync(w.p.status, JSON.stringify({ outcome: "running", heartbeat: new Date(w.clock() - 10 * 60_000).toISOString() }));
    const result = await runUpdate({ layout: w.L, plan: { id: "u12", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
  } finally {
    w.cleanup();
  }
});

test("the defaults wait long enough for a streamed answer and for a working agent, and not forever", () => {
  assert.ok(DEFAULTS.drainSeconds >= 300 && DEFAULTS.drainSeconds <= 3600);
  assert.ok(DEFAULTS.retireWaitSeconds >= 600 && DEFAULTS.retireWaitSeconds <= 6 * 3600);
});

test("a command that died on an uncaught error is reported by its error, not by its stack", () => {
  const stderr = [
    "file:///opt/vera/src/render/sync-agents.mjs:286",
    "    throw new Error(",
    "          ^",
    "",
    "Error: chat: the eager set costs 21,104 budget tokens, over the ceiling of 21,000.",
    "Nothing was written. Defer something, or raise the ceiling deliberately in the tenant file.",
    "    at enforceCeiling (file:///opt/vera/src/render/sync-agents.mjs:286:11)",
    "    at file:///opt/vera/src/render/sync-agents.mjs:410:3",
    "",
    "Node.js v24.22.0",
  ].join("\n");
  assert.equal(tail({ stderr }), "Error: chat: the eager set costs 21,104 budget tokens, over the ceiling of 21,000. | Nothing was written. Defer something, or raise the ceiling deliberately in the tenant file.");
  assert.equal(tail({ stdout: "one\ntwo\nthree\nfour\nfive" }), "two | three | four | five", "output with no error keeps its last lines");
});

test("the next head is asked for the tools only once the replaced services are healthy, and one that never is rolls the update back by name", async () => {
  const w = world();
  try {
    const exec = w.io.exec;
    let asked = 0;
    w.io.exec = async (cmd, args) => {
      if (args[0] === "compose" && args.includes("ps")) {
        await exec(cmd, args);
        asked += 1;
        return { code: 0, stdout: asked < 3 ? "hindsight starting\nwatch\n" : "hindsight healthy\nwatch\n", stderr: "" };
      }
      return exec(cmd, args);
    };
    const result = await runUpdate({ layout: w.L, plan: { id: "u-h", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const lastPs = w.calls.findLastIndex((c) => /compose .* ps --format/.test(c));
    assert.ok(lastPs !== -1 && lastPs < indexOfCall(w.calls, /--profile head-next .*up -d --no-deps api-next/), "the candidate starts after the last health read");
    assert.equal(asked, 3);
  } finally {
    w.cleanup();
  }
  const v = world();
  try {
    const exec = v.io.exec;
    v.io.exec = async (cmd, args) => (args[0] === "compose" && args.includes("ps") ? { code: 0, stdout: "hindsight unhealthy\n", stderr: "" } : exec(cmd, args));
    const result = await runUpdate({ layout: v.L, plan: { id: "u-u", kind: "update", target: target("1.1.0"), options: FAST }, io: v.io });
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /hindsight \(unhealthy\)/);
    assert.equal(indexOfCall(v.calls, /--profile head-next .*up -d --no-deps api-next/), -1, "no candidate is started");
  } finally {
    v.cleanup();
  }
});

test("no service of the coding agents is brought up with the others: the release's compose does not name them", async () => {
  const w = world();
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "u-a", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.deepEqual(callsOf(w, /compose .* up -d --no-deps .*\b(dispatch|reap|docker-guard-agents|agents-probe)\b/), []);
  } finally {
    w.cleanup();
  }
});

/** The world with a container browser: its tag names image `new`, and the engine lists the tenant's browser containers as `boxes` ({ profile, image, running, screen }). */
function browserWorld(boxes, { ensure = () => 200, load } = {}) {
  const w = world();
  writeFileSync(join(w.L.tenantDir, "tenant.yaml"), "id: t\ncontainerBrowser:\n  image: vera-browser:t\n");
  writeFileSync(join(w.L.state, "browser-gate.key"), "k".repeat(40));
  // `sidecarOnly`: a profile whose browser container is gone and only its egress sidecar is left (what a start that did not finish leaves).
  const names = boxes.flatMap((b) => [`/b-${b.profile}`, `/b-${b.profile}--egress`].map((name, i) => ({ ...b, name, id: `${name}#${i}` })).filter((n) => !b.sidecarOnly || n.name.endsWith("--egress")));
  if (load) w.io.load = load;
  const stopped = new Set();
  const exec = w.io.exec;
  w.io.exec = async (cmd, args) => {
    const out = (stdout = "", code = 0) => ({ code, stdout, stderr: "" });
    if (args[0] === "image" && args[1] === "inspect" && args[2] === "--format") { w.calls.push(`${cmd} ${args.join(" ")}`); return out("sha256:new\n"); }
    if (args[0] === "ps" && args[1] === "-aq") { w.calls.push(`${cmd} ${args.join(" ")}`); return out(names.map((n) => n.id).join("\n")); }
    if (args[0] === "inspect") {
      w.calls.push(`${cmd} ${args.join(" ")}`);
      return out(names.filter((n) => args.includes(n.id)).map((n) => `${n.name}\t${n.profile}\t${n.image}\t${n.running && !stopped.has(n.profile)}`).join("\n"));
    }
    if (args[0] === "exec") { w.calls.push(`docker exec ${args[1]}`); return out("", boxes.find((b) => args[1] === `b-${b.profile}`)?.screen ? 3 : 0); }
    if (args[0] === "stop") { w.calls.push(`docker stop ${args.slice(1).join(" ")}`); for (const n of args.slice(1)) stopped.add(n.replace(/^b-/, "").replace(/--egress$/, "")); return out(); }
    return exec(cmd, args);
  };
  const fetch = w.io.fetch;
  w.io.fetch = async (url, init) => {
    if (String(url) === "http://127.0.0.1:8322/ensure") {
      const { profile } = JSON.parse(init.body);
      w.calls.push(`ensure ${profile} key=${init.headers["x-browser-gate-key"]?.length}`);
      const answered = await ensure(profile, init);
      const { status = 200, body = {} } = typeof answered === "number" ? { status: answered } : answered;
      return new Response(JSON.stringify(body), { status });
    }
    return fetch(url, init);
  };
  return w;
}

test("the browsers on another image are brought up on the release's before the next head is asked for their tools, and the ones already on it are left alone", async () => {
  const w = browserWorld([
    { profile: "chat", image: "sha256:old", running: true },
    { profile: "idle", image: "sha256:old", running: false },
    { profile: "fresh", image: "sha256:new", running: true },
  ]);
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "b1", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const c = w.calls;
    const stop = indexOfCall(c, /^docker stop b-chat b-chat--egress$/);
    const ensureChat = indexOfCall(c, /^ensure chat key=40$/);
    const ensureIdle = indexOfCall(c, /^ensure idle key=40$/);
    const candidate = indexOfCall(c, /--profile head-next .*up -d --no-deps api-next/);
    const sync = indexOfCall(c, /^docker run .* sync --tenant /);
    assert.ok(indexOfCall(c, /compose .* up -d --no-deps/) < stop, "after the services");
    assert.ok(stop > 0 && stop < ensureChat, "a browser that is up is stopped, then the broker starts it on the new image");
    assert.ok(ensureIdle > 0 && ensureChat < candidate && ensureIdle < candidate && candidate < sync, "all of it before the next head and the sync");
    assert.equal(c.filter((l) => /^docker stop /.test(l)).length, 1, "a stopped browser is not stopped again, and one on the image is not touched");
    assert.equal(c.filter((l) => /^ensure fresh/.test(l)).length, 0);
  } finally {
    w.cleanup();
  }
});

test("an update whose browsers are all on the image already asks the broker for nothing, so running it again changes nothing", async () => {
  const w = browserWorld([{ profile: "chat", image: "sha256:new", running: true }]);
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "b2", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.equal(w.calls.filter((l) => /^ensure |^docker stop /.test(l)).length, 0);
  } finally {
    w.cleanup();
  }
});

test("a browser a person holds the screen of is left on its image, and the update goes on", async () => {
  const w = browserWorld([{ profile: "chat", image: "sha256:old", running: true, screen: true }]);
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "b3", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.equal(w.calls.filter((l) => /^ensure |^docker stop /.test(l)).length, 0);
  } finally {
    w.cleanup();
  }
});

test("a browser that does not come up on the new image rolls the update back before any head is started, and the browsers are put back on the previous image last", async () => {
  let asked = 0;
  const w = browserWorld([{ profile: "chat", image: "sha256:old", running: true }], { ensure: () => (++asked === 1 ? 503 : 200) });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "b4", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /chat browser did not come up on the new image/);
    assert.equal(indexOfCall(w.calls, /--profile head-next .*up -d --no-deps api-next/), -1, "no candidate is started");
    assert.equal(asked, 2, "asked again when the previous release is back");
    assert.ok(w.calls.findLastIndex((l) => /^ensure chat/.test(l)) > w.calls.findLastIndex((l) => /compose .* up -d --no-deps/.test(l)), "after the previous services are back");
  } finally {
    w.cleanup();
  }
});

test("the next head starts again after the sync only when a voice now opens another agent, not when the sync only rewrote the block in its own shape", async () => {
  const rendered = 'modelSpecs:\n  enforce: false\n  list:\n    - name: chat\n      preset:\n        endpoint: agents\n        agent_id: agent_a\n';
  const syncShape = (agent) => `# >>> generated by sync-agents.mjs\nmodelSpecs:\n  enforce: false\n  prioritize: true\n  list:\n    - name: "chat"\n      iconURL: "/images/chat.png"\n      preset:\n        endpoint: 'agents'\n        agent_id: "${agent}"\n# <<< end generated modelSpecs\n`;
  for (const [agent, restarts] of [["agent_a", false], ["agent_b", true]]) {
    const w = world({ onSync: (file) => writeFileSync(file, syncShape(agent)) });
    try {
      writeFileSync(join(w.L.state, "librechat.yaml"), rendered);
      const result = await runUpdate({ layout: w.L, plan: { id: `u-sync-${agent}`, kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
      assert.equal(result.outcome, "done");
      assert.equal(w.calls.some((l) => l === "docker restart vera-librechat-next"), restarts, restarts ? "a voice that opens another agent is read by a new start" : "the same agents in another shape are not");
    } finally {
      w.cleanup();
    }
  }
});

test("a profile reduced to its egress sidecar, on the release's image, gets its browser started and nothing is stopped", async () => {
  const w = browserWorld([{ profile: "info", image: "sha256:new", running: true, sidecarOnly: true }, { profile: "whole", image: "sha256:new", running: true }]);
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "b-side", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const c = w.calls;
    assert.equal(c.filter((l) => /^ensure info key=40$/.test(l)).length, 1, "the browser of the profile that has none is asked for");
    assert.equal(c.filter((l) => /^ensure whole/.test(l)).length, 0, "a profile with both containers on the image is left alone");
    assert.equal(c.filter((l) => /^docker stop /.test(l)).length, 0, "the sidecar is on the image already: stopping it would only cost a start");
    assert.equal(c.filter((l) => /^docker exec b-/.test(l)).length, 0, "no browser is up, so there is no screen to ask about");
    assert.ok(w.lines.some((l) => /the info browser is started on vera-browser:t \(only its egress sidecar was left\)/.test(l)));
    assert.ok(indexOfCall(c, /^ensure info/) < indexOfCall(c, /--profile head-next .*up -d --no-deps api-next/), "before the sync reads its tools");
  } finally {
    w.cleanup();
  }
});

test("a sidecar-only profile whose sidecar is on another image is stopped and started again, and a rollback puts such a browser back too", async () => {
  let asked = 0;
  const w = browserWorld([{ profile: "info", image: "sha256:old", running: true, sidecarOnly: true }], { ensure: () => (++asked === 1 ? 503 : 200) });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "b-side2", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    assert.equal(w.calls.filter((l) => /^docker stop b-info--egress$/.test(l)).length, 1, "a sidecar on the old image goes before the browser is made on the new one");
    assert.equal(asked, 2, "the rollback asked again, so the profile is not left with a sidecar and no browser");
  } finally {
    w.cleanup();
  }
});

test("a browser on a loaded box is given a deadline that follows the load, and the log says how long it took and where", async () => {
  const w = browserWorld([{ profile: "chat", image: "sha256:old", running: false }], {
    load: () => ({ load1: 13, cpus: 8 }),
    ensure: async () => {
      await w.io.sleep(15_000);
      return { body: { startedMs: 9000, waitedMs: 3000 } };
    },
  });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "b-load", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done", "15 s is past the 10 s of the health deadline and inside the one a box at load 13 on 8 cores gets");
    assert.ok(w.lines.some((l) => /the chat browser is started on .* it has 20 s \(load 13\.0 on 8 cores\)/.test(l)), w.lines.join("\n"));
    assert.ok(w.lines.some((l) => /the chat browser answers after 15 s \(stopping 0 s, waiting for memory 3 s, the broker starting its containers and Chrome 9 s, the rest 3 s\)/.test(l)), w.lines.join("\n"));
  } finally {
    w.cleanup();
  }
});

test("a browser that outlasts its deadline fails the update by name with the time it took", async () => {
  const w = browserWorld([{ profile: "chat", image: "sha256:old", running: false }], {
    load: () => ({ load1: 1, cpus: 8 }),
    ensure: async () => {
      await w.io.sleep(11_000);
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    },
  });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "b-slow", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /the chat browser did not come up within 10 s \(The operation was aborted due to timeout\); stopping it took 0 s, the broker's start 11 s before it gave up/);
  } finally {
    w.cleanup();
  }
});

test("one ask to the broker never outlasts what the engine's fetch tolerates: a start that takes longer is asked for again until the deadline", async () => {
  const signals = [];
  let asks = 0;
  const w = browserWorld([{ profile: "chat", image: "sha256:old", running: false }], {
    ensure: async (_profile, init) => {
      signals.push(init.signal instanceof AbortSignal);
      if (++asks === 1) {
        await w.io.sleep(240_000);
        throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      }
      await w.io.sleep(60_000);
      return 200;
    },
  });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "b-ask", kind: "update", target: target("1.1.0"), options: { ...FAST, healthSeconds: 400 } }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.equal(asks, 2);
    assert.deepEqual(signals, [true, true], "every ask carries a deadline of its own");
    assert.ok(w.lines.some((l) => /the chat browser has not answered after 240 s; asking again/.test(l)));
  } finally {
    w.cleanup();
  }
});

// ---- the data of a service whose image migrates it --------------------------------------------------------
const WITH_DATA = (openwa, hindsight) => `${COMPOSE}  openwa:\n    image: ghcr.io/x/openwa:${openwa}\n  hindsight:\n    image: ghcr.io/x/hindsight:${hindsight}\n`;
const VOLUMES = { "vera-openwa": "vera_openwa-data", "vera-hindsight": "vera_hindsight-data" };

/** The world with OpenWA and Hindsight in the project, on `from` images, and a release whose compose file names `to` (the product's files are put in place by a container: the fake writes it there). */
function dataWorld({ from = ["0.23.7", "0.9.2"], to = ["0.34.0", "1.2.1"], copyFails = null, doctor, runs, leftover } = {}) {
  const w = world({ composeText: WITH_DATA(...from), doctor, runs, leftover });
  const exec = w.io.exec;
  w.io.exec = async (cmd, args) => {
    const joined = args.join(" ");
    if (joined.includes("copyProductParts")) writeFileSync(join(w.L.product, "deploy/compose/compose.yml"), WITH_DATA(...to));
    if (args[0] === "compose" && args.includes("config") && args.includes("--services")) { w.calls.push(`${cmd} ${joined}`); return { code: 0, stdout: [...SERVICES, "openwa", "hindsight"].join("\n"), stderr: "" }; }
    if (args[0] === "run" && args.at(-2) === "-c" && /^du -sk/.test(args.at(-1))) { w.calls.push(`${cmd} ${joined}`); return { code: 0, stdout: "1048576\n83886080\n", stderr: "" }; }
    if (args[0] === "inspect" && VOLUMES[args.at(-1)]) { w.calls.push(`${cmd} ${joined}`); return { code: 0, stdout: `${VOLUMES[args.at(-1)]}\n`, stderr: "" }; }
    if (args[0] === "run" && joined.includes("cp -a /from/. /to/") && copyFails && joined.includes(copyFails)) { w.calls.push(`${cmd} ${joined}`); return { code: 1, stdout: "", stderr: "cp: no space left on device" }; }
    return exec(cmd, args);
  };
  return w;
}
const copies = (calls) => calls.map((l, i) => ({ l, i })).filter(({ l }) => /^docker run .*cp -a \/from\/\. \/to\/$/.test(l));
const copyOf = (l) => ({ from: /-v ([^ ]+):\/from:ro/.exec(l)?.[1], to: /-v ([^ ]+):\/to /.exec(l)?.[1] });

test("an update that replaces OpenWA's and Hindsight's image copies their volumes aside, stopped, before either new image starts, and removes the copies once it stays", async () => {
  const w = dataWorld();
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "d1", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const c = w.calls;
    const made = copies(c);
    assert.deepEqual(made.map(({ l }) => copyOf(l)), [
      { from: "vera_openwa-data", to: "vera_openwa-data.pre-update" },
      { from: "vera_hindsight-data", to: "vera_hindsight-data.pre-update" },
    ], "each volume into a copy of its own, and nothing is copied back");
    const services = indexOfCall(c, /compose .* up -d --no-deps .*escalation/);
    for (const [name, at] of [["vera-openwa", made[0].i], ["vera-hindsight", made[1].i]]) {
      const stop = indexOfCall(c, new RegExp(`^docker stop -t 60 ${name}$`));
      assert.ok(stop >= 0 && stop < at && at < services, `${name} is stopped, then its volume copied, before the services are replaced`);
    }
    assert.match(made[0].l, /--network none .*--user 0 .*--entrypoint sh r\/vera-services@sha256:b{64} /, "by the release's own services image, as root with no network");
    assert.ok(indexOfCall(c, /^docker volume rm -f vera_openwa-data\.pre-update$/, services) > 0, "the copy is removed once the update stays");
    assert.ok(indexOfCall(c, /^docker volume rm -f vera_hindsight-data\.pre-update$/, services) > 0);
    assert.equal(existsSync(w.p.data), false);
  } finally {
    w.cleanup();
  }
});

test("an update that rolls back for another reason puts OpenWA's and Hindsight's data back before the previous images start on it, and the same update can be run again", async () => {
  const w = dataWorld({ doctor: [1] });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "d2", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    const c = w.calls;
    const all = copies(c);
    assert.equal(all.length, 4, "two copies aside, two put back");
    assert.deepEqual(all.slice(2).map(({ l }) => copyOf(l)), [
      { from: "vera_openwa-data.pre-update", to: "vera_openwa-data" },
      { from: "vera_hindsight-data.pre-update", to: "vera_hindsight-data" },
    ]);
    const servicesUp = indexOfCall(c, /compose .* up -d --no-deps .*escalation/);
    const back = all[2].i;
    const stopBack = c.findLastIndex((l, i) => i < back && /^docker stop -t 60 vera-openwa$/.test(l));
    const rendered = c.findLastIndex((l) => /^docker run .* render /.test(l));
    const previousServices = c.findLastIndex((l) => /compose .* up -d --no-deps/.test(l));
    assert.ok(stopBack > servicesUp, "the container the new image runs is stopped while its volume is replaced");
    assert.ok(rendered < back && back < previousServices, "after the previous release's files are back and rendered, before the services are made again from them");
    assert.ok(indexOfCall(c, /^docker volume rm -f vera_hindsight-data\.pre-update$/, back) > back, "the copies go once the data is back");
    assert.equal(existsSync(w.p.data), false);
    // The installation is what it was: the same update runs again from it.
    const again = await runUpdate({ layout: w.L, plan: { id: "d2b", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(again.outcome, "rolled-back", "(doctor fails again here, which is the same path)");
    assert.equal(copies(w.calls).length, 8);
  } finally {
    w.cleanup();
  }
});

test("a copy that cannot be made stops the update before any new image starts, and nothing is copied back over the data that was never touched", async () => {
  const w = dataWorld({ copyFails: "hindsight-data" });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "d3", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /copying vera_hindsight-data to vera_hindsight-data\.pre-update failed \(exit 1\): cp: no space left on device/);
    assert.equal(copies(w.calls).filter(({ l }) => /\/from:ro/.test(l) && copyOf(l).to === "vera_hindsight-data").length, 0);
    assert.equal(copies(w.calls).filter(({ l }) => copyOf(l).to === "vera_openwa-data").length, 0, "the copy of OpenWA that was finished is not put back: no new image ever started on it");
    assert.ok(w.calls.some((l) => /^docker volume rm -f vera_hindsight-data\.pre-update$/.test(l)), "the half copy is removed");
    assert.ok(indexOfCall(w.calls, /compose .* up -d --no-deps/, indexOfCall(w.calls, /^docker stop -t 60 vera-hindsight$/)) > 0, "the services are started again from the previous files, Hindsight included");
  } finally {
    w.cleanup();
  }
});

test("an update that leaves the images of OpenWA and Hindsight alone copies and stops nothing", async () => {
  const w = dataWorld({ to: ["0.23.7", "0.9.2"] });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "d4", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.equal(copies(w.calls).length, 0);
    assert.equal(w.calls.filter((l) => /^docker stop -t 60 /.test(l)).length, 0);
  } finally {
    w.cleanup();
  }
});

// ---- the vectors of Hindsight, when the update moves its embedding model --------------------------------------
const LEGACY_ENV = "HINDSIGHT_API_TENANT_API_KEY=hs-secret\nHINDSIGHT_API_EMBEDDINGS_PROVIDER=local\nHINDSIGHT_API_RERANKER_MAX_CANDIDATES=100\n";
const ONNX_ENV = "HINDSIGHT_API_TENANT_API_KEY=hs-secret\nHINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx\nHINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID=intfloat/multilingual-e5-small\nHINDSIGHT_API_EMBEDDINGS_ONNX_FILE=onnx/model_qint8_avx512_vnni.onnx\nHINDSIGHT_API_EMBEDDINGS_ONNX_DIMENSIONS=384\nHF_HOME=/home/hindsight/.pg0/huggingface\n";
const ONNX = "onnx:intfloat/multilingual-e5-small:onnx/model_qint8_avx512_vnni.onnx";
const GIB_KB = 1048576;

/**
 * The data world on one image of Hindsight (the release moves no image). The release's render writes `rendered` into `hindsight.env` (the render of the release put back writes `was`),
 * `stamp` is what the installation says its vectors belong to, `volumeKb`/`freeKb` what the space probe answers.
 */
function embeddingWorld({ was = LEGACY_ENV, rendered = ONNX_ENV, stamp = "local:default", reembedFails = false, finishFails = false, renderFails = false, container = true, volumeExists = true, volumeKb = 2 * GIB_KB, freeKb = 80 * GIB_KB, doctor, runs, leftover } = {}) {
  const w = dataWorld({ from: ["0.34.0", "1.2.1"], to: ["0.34.0", "1.2.1"], doctor, runs, leftover });
  const envFile = join(w.L.state, "hindsight.env");
  if (was !== null) writeFileSync(envFile, was);
  if (stamp !== null) writeFileSync(w.p.embeddingStamp, JSON.stringify({ model: stamp }));
  const exec = w.io.exec;
  w.io.exec = async (cmd, args) => {
    const line = `${cmd} ${args.join(" ")}`;
    if (args[0] === "run" && args.includes("render")) {
      // The release's own render writes the file, and a render that fails does so after it did.
      const mine = args.some((a) => String(a).includes(images("b").services));
      if (mine && renderFails) { w.calls.push(line); writeFileSync(envFile, rendered); return { code: 1, stdout: "", stderr: "Error: render failed: the vault is locked" }; }
      writeFileSync(envFile, mine ? rendered : was ?? "");
      if (mine) assert.ok(args.includes(`${"VERA_ALLOW_EMBEDDING_MOVE"}=1`), "the update's own render is the one that may move the model");
      w.calls.push(line);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "run" && args.includes("--name") && args.includes("vera-hindsight-reembed")) {
      w.calls.push(line);
      if (reembedFails) return { code: 1, stdout: "", stderr: "RuntimeError: public: could not take the swap lock after 20 attempts; re-run" };
      return { code: 0, stdout: "  public: swapped, 70778 rows embedded\n", stderr: "" };
    }
    if (args[0] === "run" && args.at(-2) === "-c" && /^du -sk/.test(args.at(-1))) { w.calls.push(line); return { code: 0, stdout: `${volumeKb}\n${freeKb}\n`, stderr: "" }; }
    if (args[0] === "exec" && args.includes("hindsight-admin")) { w.calls.push(line); return finishFails ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: "  public: finished\n", stderr: "" }; }
    if (args[0] === "inspect" && args.at(-1) === "vera-hindsight" && !container) { w.calls.push(line); return { code: 1, stdout: "", stderr: "No such object" }; }
    if (args[0] === "volume" && args[1] === "inspect") { w.calls.push(line); return volumeExists ? { code: 0, stdout: "[]", stderr: "" } : { code: 1, stdout: "", stderr: "No such volume" }; }
    return exec(cmd, args);
  };
  return w;
}
const reembeds = (calls) => calls.map((l, i) => ({ l, i })).filter(({ l }) => /^docker run .*--name vera-hindsight-reembed /.test(l));
const update = (w, id, extra = {}) => runUpdate({ layout: w.L, plan: { id, kind: "update", target: target("1.1.0"), options: FAST, ...extra }, io: w.io });
const savedCopies = (w) => readJson(w.p.data)?.copies ?? [];

test("an update that moves Hindsight's embedding model stops it, copies its volume aside, re-embeds the vectors, starts the services, and only then removes the write guard and stamps the new model", async () => {
  const w = embeddingWorld();
  try {
    const result = await update(w, "e1");
    assert.deepEqual(result, { outcome: "done", message: null });
    const c = w.calls;
    const made = copies(c);
    assert.deepEqual(made.map(({ l }) => copyOf(l)), [{ from: "vera_hindsight-data", to: "vera_hindsight-data.pre-update" }], "only Hindsight's volume: the image of OpenWA did not move");
    const [re] = reembeds(c);
    assert.equal(reembeds(c).length, 1);
    const stop = indexOfCall(c, /^docker stop -t 60 vera-hindsight$/);
    const rendered = indexOfCall(c, /^docker run .* render /);
    const services = indexOfCall(c, /compose .* up -d --no-deps .*escalation/);
    const finish = indexOfCall(c, /^docker exec vera-hindsight hindsight-admin reembed --all-schemas --finish$/);
    assert.ok(rendered < stop && stop < made[0].i && made[0].i < re.i && re.i < services && services < finish, "rendered, stopped, copied aside, re-embedded, the services start, and only then the write guard goes");
    assert.match(re.l, /-v vera_hindsight-data:\/home\/hindsight\/\.pg0 .*-e HINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx .*-e HF_HOME=\/home\/hindsight\/\.pg0\/huggingface .*--entrypoint sh ghcr\.io\/x\/hindsight:1\.2\.1 -c /, "in the image that made the data, with the new settings");
    assert.ok(!/--finish/.test(re.l) && !/hs-secret/.test(re.l), "the guard stays while no server runs on the new model; the container holds no key");
    assert.equal(readJson(w.p.release).reembedded, true, "the record says the vectors are the new model's: a rollback past it is refused");
    assert.equal(readJson(w.p.previousRelease)?.reembedded, undefined);
    assert.equal(readJson(w.p.embeddingStamp).model, ONNX, "the stamp changes at the end, with the update that stayed");
    assert.ok(indexOfCall(c, /^docker volume rm -f vera_hindsight-data\.pre-update$/, finish) > finish, "the copy goes once the update stays");
    assert.equal(existsSync(w.p.data), false);
  } finally {
    w.cleanup();
  }
});

test("a re-embed that fails puts the copy of the volume back over the half-rewritten vectors, and leaves the stamp on the model of those vectors", async () => {
  const w = embeddingWorld({ reembedFails: true });
  try {
    const result = await update(w, "e2");
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /re-embedding vera_hindsight-data failed \(exit 1\): RuntimeError: public: could not take the swap lock/);
    const c = w.calls;
    const all = copies(c);
    assert.deepEqual(all.map(({ l }) => copyOf(l)), [
      { from: "vera_hindsight-data", to: "vera_hindsight-data.pre-update" },
      { from: "vera_hindsight-data.pre-update", to: "vera_hindsight-data" },
    ], "no service ever started on the volume, and the copy still goes back: the re-embed had written into it");
    const previousServices = c.findLastIndex((l) => /compose .* up -d --no-deps/.test(l));
    assert.ok(all[1].i < previousServices, "back before the services of the previous release start");
    assert.ok(indexOfCall(c, /^docker volume rm -f vera_hindsight-data\.pre-update$/, all[1].i) > all[1].i);
    assert.equal(readJson(w.p.release).reembedded, undefined);
    assert.equal(readJson(w.p.embeddingStamp).model, "local:default");
    assert.equal(readFileSync(join(w.L.state, "hindsight.env"), "utf8"), LEGACY_ENV, "the settings of the release put back");
  } finally {
    w.cleanup();
  }
});

test("the write guard failing to come off after the new Hindsight answers is a failed update that puts the old data and settings back", async () => {
  const w = embeddingWorld({ finishFails: true });
  try {
    const result = await update(w, "e2f");
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /removing the re-embed's write guard from Hindsight failed/);
    assert.equal(copies(w.calls).length, 2, "the copy is put back although the services had started on the new vectors");
    assert.equal(readJson(w.p.embeddingStamp).model, "local:default");
  } finally {
    w.cleanup();
  }
});

test("an update that renders the model the stamp names, or that finds no Hindsight at all, stops nothing and copies nothing", async () => {
  for (const [opts, label] of [[{ was: ONNX_ENV, stamp: ONNX }, "the same model"], [{ was: null, stamp: null, volumeExists: false }, "memory was never on"]]) {
    const w = embeddingWorld(opts);
    try {
      const result = await update(w, "e3");
      assert.equal(result.outcome, "done", label);
      assert.equal(reembeds(w.calls).length, 0, label);
      assert.equal(copies(w.calls).length, 0, label);
      assert.equal(w.calls.filter((l) => /^docker stop -t 60 |hindsight-admin/.test(l)).length, 0, label);
      assert.equal(readJson(w.p.release).reembedded, undefined, label);
    } finally {
      w.cleanup();
    }
  }
});

test("an update run again after a render that failed leaves the stamp on the old model and still re-embeds: what the file says is not what the vectors are", async () => {
  const w = embeddingWorld({ renderFails: true });
  try {
    const first = await update(w, "e4a");
    assert.notEqual(first.outcome, "done");
    assert.equal(reembeds(w.calls).length, 0, "nothing was re-embedded: the render failed first");
    assert.equal(readJson(w.p.embeddingStamp).model, "local:default");
    // The failure left the new settings on disk (a render that fails after it wrote the file): the second run must not take them for the model the vectors are on.
    writeFileSync(join(w.L.state, "hindsight.env"), ONNX_ENV);
    const io = w.io.exec;
    w.io.exec = async (cmd, args) => (args[0] === "run" && args.includes("render") ? (writeFileSync(join(w.L.state, "hindsight.env"), ONNX_ENV), { code: 0, stdout: "", stderr: "" }) : io(cmd, args));
    const second = await update(w, "e4b");
    assert.equal(second.outcome, "done");
    assert.equal(reembeds(w.calls).length, 1);
    assert.equal(readJson(w.p.embeddingStamp).model, ONNX);
  } finally {
    w.cleanup();
  }
});

test("a legacy installation whose hindsight.env is gone (memory switched off and on) but whose volume is still there is stamped as the image's own model before the render", async () => {
  const w = embeddingWorld({ was: null, stamp: null });
  try {
    const result = await update(w, "e4c");
    assert.equal(result.outcome, "done");
    assert.equal(reembeds(w.calls).length, 1, "the volume holds vectors of the model the image made, and the render names another");
    assert.ok(w.lines.some((l) => /taken to be local:default/.test(l)));
  } finally {
    w.cleanup();
  }
});

test("an update run again after its updater died in the re-embed keeps the one good copy, does not copy the half-rewritten volume over it, and re-embeds again", async () => {
  const w = embeddingWorld({ was: ONNX_ENV });
  try {
    writeFileSync(w.p.data, JSON.stringify({ copies: [{ service: "hindsight", container: "vera-hindsight", volume: "vera_hindsight-data", copy: "vera_hindsight-data.pre-update", done: true, phase: "copied" }] }));
    const result = await update(w, "e5");
    assert.equal(result.outcome, "done");
    const c = w.calls;
    assert.equal(copies(c).length, 0, "no copy of the volume, which a killed re-embed had half rewritten");
    assert.equal(c.filter((l) => /^docker volume (rm -f|create) vera_hindsight-data\.pre-update/.test(l)).length, 1, "the copy is removed once, when the update has stayed, never before");
    const removed = indexOfCall(c, /^docker volume rm -f vera_hindsight-data\.pre-update$/);
    assert.ok(removed > indexOfCall(c, /hindsight-admin reembed --all-schemas --finish/));
    assert.equal(reembeds(c).length, 1);
    assert.ok(indexOfCall(c, /^docker rm -f vera-hindsight-reembed$/) < reembeds(c)[0].i, "the container the killed updater left is gone first");
  } finally {
    w.cleanup();
  }
});

test("a failure on a run that found a copy of an earlier one puts that copy back", async () => {
  const w = embeddingWorld({ was: ONNX_ENV, reembedFails: true });
  try {
    writeFileSync(w.p.data, JSON.stringify({ copies: [{ service: "hindsight", container: "vera-hindsight", volume: "vera_hindsight-data", copy: "vera_hindsight-data.pre-update", done: true, phase: "copied" }] }));
    const result = await update(w, "e5b");
    assert.equal(result.outcome, "rolled-back");
    assert.deepEqual(copies(w.calls).map(({ l }) => copyOf(l)), [{ from: "vera_hindsight-data.pre-update", to: "vera_hindsight-data" }]);
    const back = copies(w.calls)[0].i;
    assert.ok(w.calls.findLastIndex((l, i) => i < back && /^docker rm -f vera-hindsight-reembed$/.test(l)) > reembeds(w.calls)[0].i, "a re-embed container still at work is removed before the copy goes back");
  } finally {
    w.cleanup();
  }
});

test("a run that finds the vectors already re-embedded does not do it again", async () => {
  const w = embeddingWorld({ was: ONNX_ENV });
  try {
    writeFileSync(w.p.data, JSON.stringify({ copies: [{ service: "hindsight", container: "vera-hindsight", volume: "vera_hindsight-data", copy: "vera_hindsight-data.pre-update", done: true, phase: "reembedded" }] }));
    const result = await update(w, "e6");
    assert.equal(result.outcome, "done");
    assert.equal(reembeds(w.calls).length, 0);
    assert.equal(copies(w.calls).length, 0);
    assert.equal(readJson(w.p.release).reembedded, true, "the release is still the one that moved the model");
    assert.equal(readJson(w.p.embeddingStamp).model, ONNX);
  } finally {
    w.cleanup();
  }
});

test("a container that is gone leaves its volume, which the project names: it is re-embedded all the same; with no volume at all the update stops before the new settings reach anything", async () => {
  const gone = embeddingWorld({ container: false });
  try {
    const result = await update(gone, "e7");
    assert.equal(result.outcome, "done");
    assert.equal(reembeds(gone.calls).length, 1);
    assert.ok(gone.calls.some((l) => /^docker volume inspect vera_hindsight-data$/.test(l)));
  } finally {
    gone.cleanup();
  }
  const none = embeddingWorld({ container: false, volumeExists: false });
  try {
    const result = await update(none, "e7b");
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /embedding model moves from local:default to onnx.*its data volume cannot be found/);
    assert.equal(reembeds(none.calls).length, 0);
    assert.equal(readJson(none.p.embeddingStamp).model, "local:default");
  } finally {
    none.cleanup();
  }
});

test("without the room for the copy and the re-embed the update stops before Hindsight is stopped, and says how much is missing", async () => {
  const w = embeddingWorld({ volumeKb: 2 * GIB_KB, freeKb: 4 * GIB_KB });
  try {
    const result = await update(w, "e8");
    assert.notEqual(result.outcome, "done");
    assert.match(result.message, /has 4\.0 GB free and the copy and the re-embed need 5\.0 GB.*Nothing was changed/);
    assert.equal(w.calls.filter((l) => /^docker stop -t 60 vera-hindsight$/.test(l)).length, 0);
    assert.equal(reembeds(w.calls).length, 0);
    // Nothing: not the files the update puts in place, not the render, not the record of what to go back to.
    assert.equal(w.calls.filter((l) => /^docker run .* (render|copyProductParts)|copyProductParts/.test(l)).length, 0, "the release's files were not put in place and nothing was rendered");
    assert.equal(readFileSync(w.L.installEnv, "utf8").includes(images("b").services), false, "install.env still names the release that runs");
    assert.equal(readFileSync(join(w.L.state, "hindsight.env"), "utf8"), LEGACY_ENV);
    assert.equal(readJson(w.p.embeddingStamp).model, "local:default");
    assert.equal(existsSync(w.p.previousDir), false, "no snapshot: a retry would record replaced files as what to go back to");
  } finally {
    w.cleanup();
  }
  const room = embeddingWorld({ volumeKb: 2 * GIB_KB, freeKb: 5 * GIB_KB + 1 });
  try {
    assert.equal((await update(room, "e8b")).outcome, "done", "twice the volume and a gigabyte is enough");
  } finally {
    room.cleanup();
  }
});

/** An engine that loses the removal of what the previous release left of the agents' services: the last step fails once the release is in place. */
const failingRetirement = (w) => {
  const exec = w.io.exec;
  w.io.exec = async (cmd, args) => {
    if (args[0] === "rm" && args[1] === "-f" && args.includes("c1")) { w.calls.push(`${cmd} ${args.join(" ")}`); throw new Error("the engine went away"); }
    return exec(cmd, args);
  };
};

test("an update whose last step fails once the release is in place has stamped the new model and keeps the record that says so", async () => {
  const w = embeddingWorld({ leftover: LEFTOVER() });
  failingRetirement(w);
  try {
    const first = await update(w, "e9a");
    assert.equal(first.outcome, "failed");
    assert.match(first.message, /the engine went away/);
    assert.equal(readJson(w.p.embeddingStamp).model, ONNX, "the release is the one that runs: the vectors are the new model's, and a render now must agree");
    const record = readJson(w.p.release);
    assert.equal(record.version, "1.1.0");
    assert.equal(record.pending, undefined, "nothing is left to finish: the next update looks again");
    assert.equal(record.reembedded, true, "a rollback past the release that re-embedded is still refused");
    assert.equal(record.embedding, ONNX);
    assert.equal(reembeds(w.calls).length, 1);
  } finally {
    w.cleanup();
  }
});

test("the release that runs may be updated to itself when its vectors belong to another model than it renders, and that update re-embeds them; otherwise it is refused as before", async () => {
  const w = embeddingWorld({ was: null, stamp: "local:default", rendered: ONNX_ENV, doctor: [0] });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "e10", kind: "update", target: target("1.0.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done", result.message);
    assert.equal(reembeds(w.calls).length, 1);
    assert.equal(readJson(w.p.embeddingStamp).model, ONNX);
    const again = await runUpdate({ layout: w.L, plan: { id: "e10b", kind: "update", target: target("1.0.0"), options: FAST }, io: w.io });
    assert.match(again.message, /already runs 1\.0\.0/, "with the vectors on the rendered model nothing allows it");
  } finally {
    w.cleanup();
  }
});

test("a run that finds the copy an earlier run finished is not refused for room the copy already uses", async () => {
  const tight = { volumeKb: 2 * GIB_KB, freeKb: 4 * GIB_KB, was: ONNX_ENV };
  const w = embeddingWorld(tight);
  try {
    const refused = await update(w, "e11a");
    assert.match(refused.message, /need 5\.0 GB/, "without the copy the same disk is refused");
  } finally {
    w.cleanup();
  }
  const kept = embeddingWorld(tight);
  try {
    writeFileSync(kept.p.data, JSON.stringify({ copies: [{ service: "hindsight", container: "vera-hindsight", volume: "vera_hindsight-data", copy: "vera_hindsight-data.pre-update", done: true, phase: "copied" }] }));
    const result = await update(kept, "e11b");
    assert.equal(result.outcome, "done", result.message);
    assert.equal(kept.calls.filter((l) => /^docker run .*du -sk/.test(l)).length, 0, "the disk is not even asked");
  } finally {
    kept.cleanup();
  }
});

test("an update is refused while a backup works, before anything is changed, and goes on when the backup's lock is a dead one's", async () => {
  const w = embeddingWorld({ was: ONNX_ENV, stamp: ONNX });
  try {
    writeFileSync(backupLockFile(w.L.state), JSON.stringify({ pid: 1, heartbeat: new Date(w.clock() - 30_000).toISOString() }));
    const refused = await update(w, "e12a");
    assert.equal(refused.outcome, "failed");
    assert.match(refused.message, /a backup is running.*Nothing was changed/);
    assert.equal(w.calls.filter((l) => /^docker (run|stop|compose)/.test(l)).length, 0);
    assert.equal(existsSync(w.p.previousDir), false);
    writeFileSync(backupLockFile(w.L.state), JSON.stringify({ pid: 1, heartbeat: new Date(w.clock() - 10 * 60_000).toISOString() }));
    assert.equal((await update(w, "e12b")).outcome, "done", "a backup that died holds nothing");
  } finally {
    w.cleanup();
  }
});

test("a stamp that cannot be written when the release is kept does not hide how the update ended", async () => {
  const w = embeddingWorld({ leftover: LEFTOVER() });
  const exec = w.io.exec;
  w.io.exec = async (cmd, args) => {
    if (args[0] === "rm" && args[1] === "-f" && args.includes("c1")) {
      // While the last step runs: the stamp becomes a directory, which a rename cannot replace, and the step fails.
      rmSync(w.p.embeddingStamp, { force: true });
      mkdirSync(join(w.p.embeddingStamp, "x"), { recursive: true });
      throw new Error("the engine went away");
    }
    return exec(cmd, args);
  };
  try {
    const result = await update(w, "e13");
    assert.equal(result.outcome, "failed");
    assert.match(result.message, /the engine went away.*the stamp of Hindsight's embedding model could not be written/s);
    assert.equal(readJson(w.p.status).outcome, "failed", "the status was written");
  } finally {
    w.cleanup();
  }
});

// ---- a volume made by hand, without the labels compose gives ------------------------------------------------
const WITH_VOLUME = `${COMPOSE}  openwa:\n    image: ghcr.io/x/openwa:0.34.0\nvolumes:\n  openwa-data:\n`;

/** The world with OpenWA's login volume made by hand: the engine says it has no labels until the update makes it again, then that it has. */
function volumeWorld({ doctor } = {}) {
  const w = world({ composeText: WITH_VOLUME, doctor });
  const exec = w.io.exec;
  const engine = { labelled: false, backup: false, gone: false };
  w.io.exec = async (cmd, args) => {
    const joined = args.join(" ");
    const out = (stdout = "", code = 0, stderr = "") => { w.calls.push(`${cmd} ${joined}`); return { code, stdout, stderr }; };
    if (args[0] === "compose" && args.includes("config") && args.includes("--services")) return out([...SERVICES, "openwa"].join("\n"));
    if (args[0] === "run" && joined.includes("du -sk /v")) return out("1000\t/v\nFilesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda4 1 1 90000000 1% /v");
    if (args[0] === "volume" && args[1] === "inspect") {
      const name = args.at(-1);
      if (name === "vera_openwa-data.unlabelled") return engine.backup ? out("{}") : out("", 1, "Error response from daemon: get x: no such volume");
      if (engine.gone) return out("", 1, "Error response from daemon: get x: no such volume");
      return out(engine.labelled ? JSON.stringify({ "com.docker.compose.project": "vera", "com.docker.compose.volume": "openwa-data" }) : "null");
    }
    if (args[0] === "ps" && args.includes("volume=vera_openwa-data")) return out(engine.gone ? "" : "vera-openwa\trunning\tvera\topenwa");
    if (args[0] === "volume" && args[1] === "create" && args.includes("vera_openwa-data.unlabelled")) { engine.backup = true; return out(); }
    if (args[0] === "volume" && args[1] === "rm" && args.at(-1) === "vera_openwa-data") { engine.gone = true; return out(); }
    if (args[0] === "volume" && args[1] === "create" && args.at(-1) === "vera_openwa-data") { engine.gone = false; engine.labelled = true; return out(); }
    if (args[0] === "volume" && args[1] === "rm" && args.at(-1) === "vera_openwa-data.unlabelled") { engine.backup = false; return out(); }
    return exec(cmd, args);
  };
  w.engine = engine;
  return w;
}

test("an update makes a volume without the project's labels again after the render and before any service is replaced, and removes its copy once it stays", async () => {
  const w = volumeWorld();
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "v1", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    const c = w.calls;
    const render = indexOfCall(c, /^docker run .* render /);
    const stop = indexOfCall(c, /^docker stop -t 120 vera-openwa$/);
    const removeVolume = indexOfCall(c, /^docker volume rm vera_openwa-data$/);
    const made = indexOfCall(c, /^docker volume create --label com\.docker\.compose\.project=vera --label com\.docker\.compose\.volume=openwa-data -- vera_openwa-data$/);
    const services = indexOfCall(c, /compose .* up -d --no-deps .*escalation/);
    const dropped = indexOfCall(c, /^docker volume rm -f vera_openwa-data\.unlabelled$/);
    assert.ok(render < stop && stop < removeVolume && removeVolume < made && made < services && services < dropped, "render, the copy and the new volume, the services started again on it, then the copy goes");
    assert.ok(/--no-deps .*openwa/.test(c[services]), "the container removed for it is made again with the services");
    assert.equal(existsSync(w.p.volumeLabels), false, "nothing is left on disk once it stays");
    assert.equal(w.engine.backup, false);
  } finally {
    w.cleanup();
  }
});

test("a rollback never makes a volume again, and an update with every volume labelled stops and removes nothing", async () => {
  const w = volumeWorld();
  w.engine.labelled = true;
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "v2", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "done");
    assert.equal(w.calls.filter((l) => /^docker (stop|rm|volume create|volume rm)/.test(l)).length, 0);
  } finally {
    w.cleanup();
  }
});

test("an update that rolls back after the volume was made again leaves it labelled with its data, keeps the copy, and the next update that stays removes it", async () => {
  const w = volumeWorld({ doctor: [1, 1, 1, 0] });
  try {
    const result = await runUpdate({ layout: w.L, plan: { id: "v3", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(result.outcome, "rolled-back");
    assert.equal(w.engine.labelled, true, "the volume keeps its labels: the release put back reads it the same");
    assert.equal(w.engine.backup, true, "the copy stays until an update stays");
    assert.equal(readJson(w.p.volumeLabels).volumes["vera_openwa-data"].phase, "restored");
    const back = w.calls.findLastIndex((l) => /compose .* up -d --no-deps/.test(l));
    assert.ok(back > indexOfCall(w.calls, /^docker volume rm vera_openwa-data$/), "the services of the previous release are made again after the volume");
    const calls = w.calls.length;
    const again = await runUpdate({ layout: w.L, plan: { id: "v3b", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
    assert.equal(again.outcome, "done");
    assert.equal(w.calls.slice(calls).filter((l) => /^docker (stop|volume create|volume rm vera_openwa-data$)/.test(l)).length, 0, "the second run does not make it again");
    assert.equal(w.engine.backup, false, "the copy goes when the update stays");
    assert.equal(existsSync(w.p.volumeLabels), false);
  } finally {
    w.cleanup();
  }
});

test("a rollback is refused, with nothing changed, while an update stopped putting a volume back from its copy", async () => {
  const w = world({ current: "1.1.0", previous: { record: { version: "1.0.0", images: images("a"), overlay: "vera-librechat:older", installedAt: "2026-01-01T00:00:00Z" } } });
  try {
    writeFileSync(w.p.volumeLabels, JSON.stringify({ volumes: { "vera_openwa-data": { key: "openwa-data", project: "vera", backup: "vera_openwa-data.unlabelled", phase: "restoring" } } }));
    const result = await runUpdate({ layout: w.L, plan: { id: "r2", kind: "rollback", target: { version: "1.0.0", images: images("a") }, options: FAST }, io: w.io });
    assert.equal(result.outcome, "failed");
    assert.match(result.message, /vera_openwa-data again with the project's labels stopped while its data was put back: run `veractl update` again/);
    assert.equal(w.calls.filter((l) => /^docker (stop|rm|volume|run|compose .* up)/.test(l)).length, 0);
    assert.ok(existsSync(w.p.volumeLabels), "the journal is kept");
  } finally {
    w.cleanup();
  }
});

test("a next head slow to build its first configuration is asked again, and one that never gives it undoes the update naming the path", async () => {
  for (const [slow, outcome] of [[4, "done"], [Infinity, "rolled-back"]]) {
    const w = world({});
    try {
      let asked = 0;
      const fetch = w.io.fetch;
      w.io.fetch = async (url, init) => {
        if (String(url) === "http://127.0.0.1:3082/api/config" && (asked += 1) <= slow) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        return fetch(url, init);
      };
      const result = await runUpdate({ layout: w.L, plan: { id: "s1", kind: "update", target: target("1.1.0"), options: FAST }, io: w.io });
      assert.equal(result.outcome, outcome);
      if (outcome === "done") assert.ok(asked > 4, "asked until it answered");
      else assert.match(JSON.stringify(readJson(w.p.status)), /the head on 3082 did not answer \(.*timeout\) to \/api\/config/);
    } finally {
      w.cleanup();
    }
  }
});

test("the second process pulls no run image either", async () => {
  const w = world();
  try {
    const next = target("1.1.0");
    next.images = { ...next.images, runner: `r/vera-runner@${digest("b")}`, "runner-chrome": `r/vera-runner-chrome@${digest("b")}` };
    assert.equal((await runUpdate({ layout: w.L, plan: { id: "u-run", kind: "update", target: next, options: FAST }, io: w.io })).outcome, "done");
    assert.deepEqual(w.calls.filter((line) => /^docker (pull|image inspect) .*vera-runner/.test(line)), []);
    assert.equal(readJson(w.p.release).images.runner, next.images.runner, "and records it for the machines");
  } finally {
    w.cleanup();
  }
});

// ---- the memory on an outside database ------------------------------------------------------------------------
// Built at run time so the secret scan does not read a test value as a credential.
const DB_PASSWORD = ["s3", "cret"].join("");
const DB_LINE = `HINDSIGHT_API_DATABASE_URL=postgresql://app:${DB_PASSWORD}@db.example.test:5432/memory?sslmode=require\n`;

/**
 * Hindsight on an outside database: the rendered files name its URL, a throwaway container of Postgres's image answers for `psql`, `pg_dump` (which writes the dump where it was
 * told to) and `pg_restore`, and every call keeps the environment it was given. `fail` names the client tools that fail ("reembed" too; "alone" is the check made with Hindsight stopped,
 * which finds another session). `bytes` is the size the database says it has.
 */
function outsideWorld({ from = "1.2.1", to = "1.2.1", was = LEGACY_ENV, rendered = ONNX_ENV, stamp = "local:default", fail = new Set(), server = "180004", bytes = 1000, doctor } = {}) {
  const w = dataWorld({ from: ["0.34.0", from], to: ["0.34.0", to], doctor });
  const envFile = join(w.L.state, "hindsight.env");
  writeFileSync(envFile, was + DB_LINE);
  writeFileSync(w.p.embeddingStamp, JSON.stringify({ model: stamp }));
  const envs = [];
  let lastCheck = "";
  const exec = w.io.exec;
  w.io.exec = async (cmd, args, o) => {
    const line = `${cmd} ${args.join(" ")}`;
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const failed = { code: 1, stdout: "", stderr: "boom" };
    if (args[0] === "run" && args.includes("render")) {
      w.calls.push(line);
      writeFileSync(envFile, (args.some((a) => String(a).includes(images("b").services)) ? rendered : was) + DB_LINE);
      return ok();
    }
    const tool = args.includes("--entrypoint") ? args[args.indexOf("--entrypoint") + 1] : "";
    // The check of the database is a detached container: started, waited for, its log read, removed.
    if (args[0] === "run" && args[1] === "-d" && tool === "psql") {
      const what = line.includes("pg_stat_activity") ? "alone" : "check";
      w.calls.push(line);
      envs.push({ what, env: o?.env });
      lastCheck = what;
      return ok();
    }
    if (args[0] === "wait" && args[1].startsWith("vera-memory-check-")) return ok(fail.has(lastCheck) ? "3\n" : "0\n");
    if (args[0] === "logs" && args[1].startsWith("vera-memory-check-")) return ok("psql: ERROR:  vera: 1 other session(s) of the role app are on the database with Hindsight stopped\n");
    if (args[0] === "run" && ["psql", "pg_dump", "pg_restore"].includes(tool)) {
      const what = tool === "psql" && line.includes("DROP OWNED") ? "empty" : tool === "psql" ? "probe" : tool;
      w.calls.push(line);
      envs.push({ what, env: o?.env });
      if (fail.has(what)) return failed;
      if (what === "pg_dump") {
        const dir = /-v (\S+):\/dump /.exec(line)[1];
        writeFileSync(join(dir, args.find((a) => a.startsWith("--file=/dump/")).slice("--file=/dump/".length)), "dump");
      }
      return ok(what === "probe" ? `${bytes}|${server}\n` : "");
    }
    if (args[0] === "run" && args.includes("vera-hindsight-reembed")) {
      w.calls.push(line);
      envs.push({ what: "reembed", env: o?.env });
      return fail.has("reembed") ? failed : ok("  public: swapped, 12 rows embedded\n");
    }
    if (args[0] === "exec" && args.includes("hindsight-admin")) { w.calls.push(line); return ok("  public: finished\n"); }
    return exec(cmd, args, o);
  };
  const dump = join(w.p.dir, "hindsight-dump", "hindsight.pre-update.dump");
  return { ...w, envs, dump };
}
const clientCall = (calls, what, from = 0) => indexOfCall(calls, what === "empty" ? /--entrypoint psql .*DROP OWNED BY CURRENT_USER/ : new RegExp(`^docker run .*--entrypoint ${what} `), from);
/** What brings Hindsight up: a `compose up` or a start that names it. */
const startsHindsight = (line) => /compose .* up -d .* hindsight( |$)|^docker start .*vera-hindsight( |$)/.test(line);

test("an update that moves the embedding model of an outside database dumps it with Hindsight stopped, re-embeds it over its URL, copies no volume, and removes the dump once it stays", async () => {
  const w = outsideWorld();
  try {
    assert.deepEqual(await update(w, "o1"), { outcome: "done", message: null });
    const c = w.calls;
    const stop = indexOfCall(c, /^docker stop -t 60 vera-hindsight$/);
    const dump = clientCall(c, "pg_dump");
    const [re] = reembeds(c);
    const services = indexOfCall(c, /compose .* up -d --no-deps .*escalation/);
    assert.ok(clientCall(c, "psql") < stop, "asked whether it can be dumped before anything is stopped");
    assert.ok(stop < dump && dump < re.i && re.i < services && services < indexOfCall(c, /reembed --all-schemas --finish/));
    assert.match(re.l, /--network vera-memory -e HINDSIGHT_API_DATABASE_URL /);
    assert.equal(copies(c).filter(({ l }) => l.includes("hindsight")).length, 0, "the volume holds no memory: nothing of it is copied");
    assert.ok(!c.some((l) => l.includes(DB_PASSWORD)), "the password is in no command line");
    assert.equal(w.envs.find((e) => e.what === "pg_dump").env.PGPASSWORD, DB_PASSWORD);
    assert.match(w.envs.find((e) => e.what === "reembed").env.HINDSIGHT_API_DATABASE_URL, /@db\.example\.test:5432\/memory/);
    assert.equal(clientCall(c, "pg_restore"), -1);
    assert.equal(existsSync(w.dump), false);
    assert.equal(existsSync(w.p.data), false);
    assert.equal(readJson(w.p.embeddingStamp).model, ONNX);
    assert.equal(readJson(w.p.release).reembedded, true);
  } finally {
    w.cleanup();
  }
});

test("a re-embed of an outside database that fails loads the dump back into the emptied database before the previous release's services start", async () => {
  const w = outsideWorld({ fail: new Set(["reembed"]) });
  try {
    const result = await update(w, "o2");
    assert.equal(result.outcome, "rolled-back");
    const c = w.calls;
    const emptied = clientCall(c, "empty");
    const loaded = clientCall(c, "pg_restore");
    const back = c.findLastIndex((l) => /compose .* up -d --no-deps/.test(l));
    assert.ok(reembeds(c)[0].i < emptied && emptied < loaded && loaded < back);
    assert.match(c[loaded], /--exit-on-error --single-transaction --dbname=memory \/dump\/hindsight\.pre-update\.dump/);
    assert.equal(readJson(w.p.embeddingStamp).model, "local:default");
    assert.equal(existsSync(w.dump), false);
  } finally {
    w.cleanup();
  }
});

test("a dump that could not be loaded back is kept, refuses a rollback, and is loaded by the next update before that update dumps or re-embeds anything", async () => {
  const fail = new Set(["reembed", "pg_restore"]);
  const w = outsideWorld({ fail });
  try {
    const first = await update(w, "o3a");
    assert.equal(first.outcome, "failed");
    assert.equal(existsSync(w.dump), true, "the one good copy of the memory as it was");
    assert.equal(savedCopies(w)[0].phase, "restoring");
    assert.ok(!w.calls.slice(clientCall(w.calls, "empty")).some(startsHindsight), "Hindsight stays stopped on the database the load did not fill");

    mkdirSync(w.p.previousDir, { recursive: true });
    writeFileSync(w.p.previousRelease, JSON.stringify({ version: "0.9.0", images: images("c"), overlay: "vera-librechat:older" }));
    const back = await runUpdate({ layout: w.L, plan: { id: "o3r", kind: "rollback", target: target("0.9.0", "c"), options: FAST }, io: w.io });
    assert.match(back.message, /half put back.*`veractl update` finishes that/);

    fail.clear();
    const from = w.calls.length;
    assert.equal((await update(w, "o3b")).outcome, "done");
    const loaded = clientCall(w.calls, "pg_restore", from);
    assert.ok(loaded > 0 && loaded < reembeds(w.calls).at(-1).i, "loaded before anything else reads the database");
    assert.equal(clientCall(w.calls, "pg_dump", from), -1, "the dump that was just loaded is the one that stands: the database is not dumped again");
    assert.equal(existsSync(w.dump), false);
  } finally {
    w.cleanup();
  }
});

test("a rollback to a release that cannot keep the memory outside is refused, naming the move back", async () => {
  const w = outsideWorld();
  try {
    mkdirSync(join(w.p.previousDir, "product/deploy/compose"), { recursive: true });
    writeFileSync(w.p.previousRelease, JSON.stringify({ version: "0.9.0", images: images("c"), overlay: "vera-librechat:older" }));
    writeFileSync(join(w.p.previousDir, "product/deploy/compose/compose.yml"), "services: {}\n");
    const back = await runUpdate({ layout: w.L, plan: { id: "o7", kind: "rollback", target: target("0.9.0", "c"), options: FAST }, io: w.io });
    assert.match(back.message, /cannot keep the memory in the database db\.example\.test:5432\/memory.*veractl memory move/s);
  } finally {
    w.cleanup();
  }
});

test("an update that only moves Hindsight's image dumps an outside database and re-embeds nothing; an undone one loads the dump back", async () => {
  for (const [doctor, outcome, loads] of [[[0], "done", false], [[1, 1, 1], "rolled-back", true]]) {
    const w = outsideWorld({ to: "1.3.0", was: ONNX_ENV, stamp: ONNX, doctor });
    try {
      assert.equal((await update(w, "o4")).outcome, outcome);
      assert.ok(clientCall(w.calls, "pg_dump") > 0);
      assert.equal(reembeds(w.calls).length, 0);
      assert.equal(clientCall(w.calls, "pg_restore") > 0, loads, outcome);
      assert.equal(copies(w.calls).filter(({ l }) => l.includes("hindsight")).length, 0);
    } finally {
      w.cleanup();
    }
  }
});

test("a database that somebody else is on once Hindsight has stopped is neither dumped nor rewritten", async () => {
  const w = outsideWorld({ fail: new Set(["alone"]) });
  try {
    const result = await update(w, "o5");
    assert.equal(result.outcome, "rolled-back");
    assert.match(result.message, /is refused: 1 other session/);
    const map = indexOfCall(w.calls, /^docker stop -t 30 vera-memory-map$/);
    const stop = indexOfCall(w.calls, /^docker stop -t 60 vera-hindsight$/);
    assert.ok(map > 0 && map < stop, "the map, which shares Hindsight's network, closes its connections first");
    assert.equal(clientCall(w.calls, "pg_dump"), -1);
    assert.equal(reembeds(w.calls).length, 0);
    assert.equal(clientCall(w.calls, "empty"), -1);
  } finally {
    w.cleanup();
  }
});

test("a disk that cannot hold the dump refuses it before Hindsight is stopped, also for an update that only moves the image", async () => {
  for (const [options, outcome] of [[{}, "failed"], [{ to: "1.3.0", was: ONNX_ENV, stamp: ONNX }, "rolled-back"]]) {
    const w = outsideWorld({ ...options, bytes: 1e18 });
    try {
      const result = await update(w, "o6");
      assert.equal(result.outcome, outcome);
      assert.match(result.message, /the dump of Hindsight's database may take/);
      assert.equal(indexOfCall(w.calls, /^docker stop .*vera-hindsight$/), -1);
      assert.equal(clientCall(w.calls, "pg_dump"), -1);
    } finally {
      w.cleanup();
    }
  }
});

test("an outside server newer than the client tools is refused before anything is stopped or changed: it could not be dumped", async () => {
  const w = outsideWorld({ server: "190001" });
  try {
    const result = await update(w, "o5");
    assert.match(result.message, /PostgreSQL 19.*up to 18.*Nothing was changed/);
    assert.equal(indexOfCall(w.calls, /^docker stop /), -1);
    assert.equal(w.calls.filter((l) => /render|copyProductParts/.test(l)).length, 0);
  } finally {
    w.cleanup();
  }
});
