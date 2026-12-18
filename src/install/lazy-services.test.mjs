// The request-only services end to end: a real activator, its real client, a real lazy guard and a stand-in daemon whose containers are real HTTP servers. The first request to the address the clients use
// starts the container through the guard and is answered; an idle service is stopped through the guard; `readActivatorStatus` (what `doctor` and the installation's check read) says which is which.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "../../guard/free-port.fixture.mjs";
import { createActivator } from "../services/activator/activator.mjs";
import { createDockerClient } from "../services/activator/docker-client.mjs";
import { lazyPolicy, serve } from "./docker-guard.mjs";
import { ACTIVATOR_PORT, FEED_BUSY_MS, FEED_RULES, LAZY_CONTAINERS, LAZY_SERVICES, RESERVED_PORTS, backendPortOf, isLazyComposeService, lazyTargets, readActivatorStatus } from "./lazy-services.mjs";

const ask = (port, path = "/") =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });

test("the table: every group ends with the service itself, every backend port is its own, and the guard's names are the groups' containers", () => {
  const backends = Object.values(LAZY_SERVICES).map((row) => row.backend);
  assert.equal(new Set(backends).size, backends.length);
  for (const [name, row] of Object.entries(LAZY_SERVICES)) assert.equal(row.group.at(-1), name, `${name}: the service is started last, after what it needs`);
  assert.deepEqual([...LAZY_CONTAINERS].sort(), Object.values(LAZY_SERVICES).flatMap((row) => row.group.map((s) => `vera-${s}`)).sort());
  assert.ok(isLazyComposeService("sandbox-egress") && isLazyComposeService("docker-guard-sandbox") && isLazyComposeService("pages"));
  for (const always of ["dispatch", "escalation", "activator", "docker-guard-lazy", "settings", "proxy", "api"]) assert.equal(isLazyComposeService(always), false, always);
  assert.equal(backendPortOf("workspace"), 8345);
  const targets = lazyTargets({ ports: { pages: 8325, websearch: 8320, workspace: 8330, artifacts: 8327, live: 8326 } }, ["websearch", "workspace", "activator"]);
  assert.deepEqual(targets.map((t) => [t.name, t.port, t.backendPort]), [["websearch", 8320, 8343], ["workspace", 8330, 8345]]);
});

test("the whole chain: the first request starts the container through the guard and is answered, an idle service is stopped through the guard, and the status says which", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lazy-chain-"));
  const backendPort = await freePort();
  // The daemon: containers that become real servers when started.
  const state = { pages: { running: false, server: null } };
  const calls = [];
  const daemonSocket = join(dir, "daemon.sock");
  const daemon = createServer((req, res) => {
    const m = /^\/containers\/([^/]+)\/(json|start|stop)(?:\?.*)?$/.exec(req.url);
    const finish = async () => {
      calls.push(`${req.method} ${req.url}`);
      const container = m && m[1] === "vera-pages" ? state.pages : null;
      if (!container) return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "No such container" }));
      if (m[2] === "json") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ State: { Running: container.running, ExitCode: 0 } }));
      if (m[2] === "start" && !container.running) {
        container.server = createServer((rq, rs) => rs.end(`real answer to ${rq.url}`));
        await new Promise((resolve) => container.server.listen(backendPort, "127.0.0.1", resolve));
        container.running = true;
      }
      if (m[2] === "stop" && container.running) {
        container.running = false;
        container.server.closeAllConnections();
        await new Promise((resolve) => container.server.close(resolve));
      }
      res.writeHead(204).end();
    };
    req.resume();
    req.on("end", finish);
  });
  await new Promise((r) => daemon.listen(daemonSocket, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy: lazyPolicy({ containers: LAZY_CONTAINERS }), socket: guardSocket, upstream: daemonSocket, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  const clock = { now: 3_000_000 };
  const activator = createActivator({
    targets: [{ name: "pages", services: ["pages"], port: 0, backendPort, containers: ["vera-pages"] }],
    docker: createDockerClient({ socketPath: guardSocket }),
    idleMs: 15 * 60_000,
    statusPort: 0,
    now: () => clock.now,
    pollMs: 5,
    tickMs: 3_600_000,
  });
  await activator.start();
  try {
    const status = () => readActivatorStatus({ port: activator.statusPortOf() });
    assert.deepEqual(await status(), new Map([["pages", { phase: "stopped", reason: null }]]), "idle at first: stopped, and not a failure");
    assert.equal(state.pages.running, false);
    assert.equal((await ask(activator.portOf("pages"), "/hello")).text, "real answer to /hello", "the first request got the real answer");
    assert.equal(state.pages.running, true);
    assert.deepEqual(await status(), new Map([["pages", { phase: "running", reason: null }]]));
    clock.now += 15 * 60_000;
    await activator.tick();
    assert.equal(state.pages.running, false, "stopped after the idle period");
    assert.deepEqual(await status(), new Map([["pages", { phase: "stopped", reason: null }]]));
    assert.equal((await ask(activator.portOf("pages"), "/again")).text, "real answer to /again");
    assert.deepEqual(calls.filter((c) => !c.startsWith("GET")), ["POST /containers/vera-pages/start", "POST /containers/vera-pages/stop?t=10", "POST /containers/vera-pages/start"], "everything the daemon was asked to change was a start or a stop of the one container");
  } finally {
    await activator.close();
    if (state.pages.server?.listening) await new Promise((resolve) => state.pages.server.close(resolve));
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readActivatorStatus: the services of a target by name, the reason of a failed one, and nothing when the activator does not answer or answers badly", async () => {
  const answers = [
    { status: 200, body: { version: 1, targets: [{ name: "workspace", services: ["sandbox-egress", "docker-guard-sandbox", "workspace"], phase: "failed", reason: "vera-workspace is unhealthy" }, { name: "pages", services: ["pages"], phase: "running", reason: null }] } },
    { status: 500, body: {} },
    { status: 200, body: "not an object" },
  ];
  const server = createServer((req, res) => {
    const answer = answers.shift();
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const seen = await readActivatorStatus({ port });
    assert.deepEqual([...seen], [
      ["sandbox-egress", { phase: "failed", reason: "vera-workspace is unhealthy" }],
      ["docker-guard-sandbox", { phase: "failed", reason: "vera-workspace is unhealthy" }],
      ["workspace", { phase: "failed", reason: "vera-workspace is unhealthy" }],
      ["pages", { phase: "running", reason: null }],
    ]);
    assert.equal(await readActivatorStatus({ port }), null, "a refusal");
    assert.equal(await readActivatorStatus({ port }), null, "an answer that is not a status");
  } finally {
    server.close();
  }
  assert.equal(await readActivatorStatus({ port }), null, "a port nobody holds");
});

test("a client address on a port the activator or a backend uses, or two services on one port, is refused rather than started to fail", () => {
  const ports = { pages: 8325, websearch: 8320, workspace: 8330, artifacts: 8327, live: 8326 };
  const all = ["websearch", "pages", "artifacts", "browser-live", "workspace"];
  assert.equal(lazyTargets({ ports }, all).length, 5);
  assert.deepEqual(RESERVED_PORTS, [ACTIVATOR_PORT, 8341, 8342, 8343, 8344, 8345]);
  for (const port of RESERVED_PORTS) assert.throws(() => lazyTargets({ ports: { ...ports, pages: port } }, all), new RegExp(`pages: port ${port} is the activator's`), String(port));
  assert.equal(lazyTargets({ ports: { ...ports, pages: 8339 } }, all).length, 5, "8339 is free");
  assert.equal(lazyTargets({ ports: { ...ports, pages: 8346 } }, all).length, 5, "and so is 8346");
  assert.throws(() => lazyTargets({ ports: { ...ports, artifacts: 8325 } }, all), /artifacts and pages are both on port 8325/);
  // A service the tenant does not run is not judged: its port is nobody's.
  assert.equal(lazyTargets({ ports: { ...ports, pages: 8341 } }, ["websearch"]).length, 1);
});

// LOR-1406: the live browser's activity feed is open in every visible tab. It is passive, and only an event that says a browser is in use counts as use of the service.
test("the live browser's activity feed is the one passive path, it survives the JSON the activator is given, and every rule it names exists", () => {
  const live = lazyTargets({ ports: { live: 8326 } }, ["browser-live"]);
  assert.deepEqual(live[0].passive, [{ path: "/live/activity", inUse: "browser-activity" }]);
  assert.deepEqual(JSON.parse(JSON.stringify(live))[0].passive, live[0].passive, "targets travel to the activator as JSON: a rule is named, never a function");
  for (const target of lazyTargets({ ports: { pages: 8325, websearch: 8320, workspace: 8330, artifacts: 8327, live: 8326 } }, Object.keys(LAZY_SERVICES))) {
    for (const rule of target.passive ?? []) assert.equal(typeof FEED_RULES[rule.inUse], "function", `${target.name}: ${rule.path}`);
    if (target.name !== "browser-live") assert.equal(target.passive, undefined, `${target.name} has no passive path`);
  }
});

test("a browser is in use when a person holds a running profile's screen or a running profile's tabs changed lately; a profile that only runs, or a feed that says nothing, is not", () => {
  const inUse = FEED_RULES["browser-activity"];
  const at = 1_800_000_000_000;
  const profile = (extra) => ({ name: "shop", running: true, handoff: false, changedAt: at - 3_600_000, ...extra });
  assert.equal(inUse({ at, profiles: [profile({})] }), false, "running, untouched for an hour");
  assert.equal(inUse({ at, profiles: [profile({ changedAt: at - 5_000 })] }), true, "its tabs moved five seconds ago");
  assert.equal(inUse({ at, profiles: [profile({ changedAt: at - FEED_BUSY_MS })] }), false, "the window is exclusive");
  assert.equal(inUse({ at, profiles: [profile({ handoff: true })] }), true, "a person holds the screen, however still");
  assert.equal(inUse({ at, profiles: [profile({ running: false, handoff: true, changedAt: at })] }), false, "a profile that is off is nobody's work");
  assert.equal(inUse({ at, profiles: [profile({ changedAt: null })] }), false, "no change time, no use");
  for (const junk of [null, {}, { at, profiles: "x" }, { profiles: [profile({ changedAt: 1 })] }, { at: "soon", profiles: [profile({ changedAt: 1 })] }]) assert.equal(inUse(junk), false, JSON.stringify(junk));
});
