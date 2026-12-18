// The activator, against a stand-in daemon whose "containers" are real HTTP servers on real loopback ports: a request to the address the clients use starts the service and gets its real
// answer; a service with no request for the idle period is stopped; one that cannot start says why, to the client and in the status, and is retried by the next request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { freePort } from "../../../guard/free-port.fixture.mjs";
import { MAX_AWAITED_MS, createActivator } from "./activator.mjs";

const IDLE_MS = 15 * 60_000;

/** A request with a connection of its own (no pooling: each one is a new connection to the activator). */
function ask(port, path = "/", { body, method = body ? "POST" : "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, agent: false, headers: body ? { "content-length": Buffer.byteLength(body) } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * A daemon with containers: `start` makes a container run and, for the one that serves, opens its HTTP server on its backend port; `stop` closes it. `calls` is everything asked, in order.
 * `serving` maps a container to `{ port, answer }`; `broken` maps one to the failure its start has.
 */
function stubDaemon({ serving = {}, broken = {} } = {}) {
  const containers = new Map();
  const servers = new Map();
  const calls = [];
  const get = (name) => containers.get(name);
  const docker = {
    async inspect(name) {
      calls.push(["inspect", name]);
      const c = get(name);
      return c ? { running: c.running, restarting: false, health: c.health ?? null, exitCode: c.exitCode ?? 0, error: "" } : null;
    },
    async start(name) {
      calls.push(["start", name]);
      const c = get(name);
      if (broken[name]?.refuses) throw new Error(broken[name].refuses);
      c.running = !broken[name]?.exits;
      if (broken[name]?.exits) c.exitCode = broken[name].exits;
      if (c.running && serving[name]) {
        const server = createServer((req, res) => {
          const chunks = [];
          req.on("data", (d) => chunks.push(d));
          req.on("end", () => res.end(`${serving[name].answer}:${req.method} ${req.url}:${Buffer.concat(chunks).toString("utf8")}`));
        });
        await new Promise((resolve) => server.listen(serving[name].port, "127.0.0.1", resolve));
        servers.set(name, server);
      }
    },
    async stop(name) {
      calls.push(["stop", name]);
      get(name).running = false;
      const server = servers.get(name);
      if (server) {
        servers.delete(name);
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
  return {
    docker,
    calls,
    add: (name, { running = false, health } = {}) => containers.set(name, { running, health }),
    running: (name) => get(name).running,
    /** The container dies on its own, with an exit code. */
    crash: async (name, exitCode) => {
      get(name).running = false;
      get(name).exitCode = exitCode;
      const server = servers.get(name);
      if (server) {
        servers.delete(name);
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
    serves: (name) => servers.has(name),
    close: async () => {
      for (const server of servers.values()) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
}

/** One target on a fresh backend port, one activator on port 0, a clock the test moves. */
async function rig({ containers = ["vera-pages"], idleMs = IDLE_MS, broken = {}, wakeEveryMs, health = {} } = {}) {
  const backendPort = await freePort();
  const main = containers.at(-1);
  const daemon = stubDaemon({ serving: { [main]: { port: backendPort, answer: "pages" } }, broken });
  for (const name of containers) daemon.add(name, { health: health[name] });
  const clock = { now: 1_000_000 };
  const logs = [];
  const target = { name: "pages", port: 0, backendPort, containers, ...(wakeEveryMs ? { wakeEveryMs } : {}) };
  const activator = createActivator({ targets: [target], docker: daemon.docker, idleMs, statusPort: 0, now: () => clock.now, log: (line) => logs.push(line), pollMs: 5, startTimeoutMs: 2000, dependencyGraceMs: 200, tickMs: 3_600_000 });
  await activator.start();
  return { activator, daemon, clock, logs, port: activator.portOf("pages"), phase: () => activator.status().targets[0], close: async () => { await activator.close(); await daemon.close(); } };
}

test("nothing is started until something connects; the first request starts the service and gets its real answer", async () => {
  const r = await rig();
  try {
    assert.equal(r.daemon.calls.filter(([verb]) => verb === "start").length, 0, "the activator started nothing by itself");
    assert.equal(r.phase().phase, "stopped");
    const answer = await ask(r.port, "/mcp?x=1", { body: "hello" });
    assert.deepEqual(answer, { status: 200, text: "pages:POST /mcp?x=1:hello" }, "the request reached the service, body and all, and its answer came back");
    assert.deepEqual(r.daemon.calls.filter(([verb]) => verb === "start"), [["start", "vera-pages"]]);
    assert.equal(r.phase().phase, "running");
    assert.equal((await ask(r.port, "/again")).text, "pages:GET /again:");
    assert.equal(r.daemon.calls.filter(([verb]) => verb === "start").length, 1, "a service that is up is not started again");
  } finally {
    await r.close();
  }
});

test("concurrent first requests share one start, and each gets an answer", async () => {
  const r = await rig();
  try {
    const answers = await Promise.all([1, 2, 3, 4, 5].map((n) => ask(r.port, `/${n}`)));
    assert.deepEqual(answers.map((a) => a.text), [1, 2, 3, 4, 5].map((n) => `pages:GET /${n}:`));
    assert.equal(r.daemon.calls.filter(([verb]) => verb === "start").length, 1);
  } finally {
    await r.close();
  }
});

test("a service with no request for the idle period is stopped, and the next request starts it again and is answered", async () => {
  const r = await rig();
  try {
    await ask(r.port);
    r.clock.now += IDLE_MS - 1000;
    await r.activator.tick();
    assert.equal(r.daemon.running("vera-pages"), true, "not idle long enough");
    // A request in the window starts the count again.
    await ask(r.port, "/keep");
    r.clock.now += IDLE_MS - 1000;
    await r.activator.tick();
    assert.equal(r.daemon.running("vera-pages"), true, "the request moved the idle clock");
    r.clock.now += 2000;
    await r.activator.tick();
    assert.equal(r.daemon.running("vera-pages"), false, "idle for the whole period: stopped");
    assert.equal(r.daemon.serves("vera-pages"), false);
    assert.equal(r.phase().phase, "stopped");
    assert.equal(r.phase().reason, null, "an idle stop is not a failure");
    const again = await ask(r.port, "/after-idle");
    assert.equal(again.text, "pages:GET /after-idle:", "the next request starts it and gets the real answer");
    assert.equal(r.daemon.calls.filter(([verb]) => verb === "start").length, 2);
    assert.equal(r.phase().phase, "running");
  } finally {
    await r.close();
  }
});

test("a service that streams keeps itself alive: bytes in either direction are activity, a connection that only stays open is not", async () => {
  const backendPort = await freePort();
  const responses = [];
  const service = createServer((req, res) => {
    res.writeHead(200);
    res.write("first\n");
    responses.push(res);
  });
  let running = false;
  const docker = {
    async inspect() {
      return { running, restarting: false, health: null, exitCode: 0, error: "" };
    },
    async start() {
      await new Promise((resolve) => service.listen(backendPort, "127.0.0.1", resolve));
      running = true;
    },
    async stop() {
      running = false;
      service.closeAllConnections();
      await new Promise((resolve) => service.close(resolve));
    },
  };
  const clock = { now: 5_000_000 };
  const activator = createActivator({ targets: [{ name: "pages", port: 0, backendPort, containers: ["vera-pages"] }], docker, idleMs: IDLE_MS, now: () => clock.now, pollMs: 5, tickMs: 3_600_000 });
  await activator.start();
  const received = [];
  const req = request({ host: "127.0.0.1", port: activator.portOf("pages"), path: "/", agent: false });
  req.on("response", (res) => res.on("data", (chunk) => received.push(chunk.toString())));
  req.on("error", () => {});
  req.end();
  const until = async (done) => {
    for (let i = 0; i < 400 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(done());
  };
  try {
    await until(() => received.length === 1);
    clock.now += IDLE_MS - 1000;
    responses[0].write("more\n");
    await until(() => received.length === 2);
    clock.now += IDLE_MS - 1000;
    await activator.tick();
    assert.equal(running, true, "data moved a moment ago: not idle, although the connection is old");
    clock.now += 2000;
    await activator.tick();
    assert.equal(running, false, "a connection that says nothing for the whole idle period does not keep a service up");
  } finally {
    req.destroy();
    await activator.close();
    if (service.listening) await new Promise((resolve) => service.close(resolve));
  }
});

test("a request still waiting for its answer keeps its service up however quiet it is, up to a cap; once answered the idle period starts over", async () => {
  const backendPort = await freePort();
  const held = [];
  const service = createServer((req, res) => held.push(res));
  let running = false;
  const docker = {
    async inspect() {
      return { running, restarting: false, health: null, exitCode: 0, error: "" };
    },
    async start() {
      await new Promise((resolve) => service.listen(backendPort, "127.0.0.1", resolve));
      running = true;
    },
    async stop() {
      running = false;
      service.closeAllConnections();
      await new Promise((resolve) => service.close(resolve));
    },
  };
  const clock = { now: 7_000_000 };
  const activator = createActivator({ targets: [{ name: "workspace", port: 0, backendPort, containers: ["vera-workspace"] }], docker, idleMs: IDLE_MS, now: () => clock.now, pollMs: 5, tickMs: 3_600_000 });
  await activator.start();
  const until = async (done) => {
    for (let i = 0; i < 400 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(done());
  };
  const send = () => {
    const out = { text: null };
    const req = request({ host: "127.0.0.1", port: activator.portOf("workspace"), path: "/run", method: "POST", agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => (out.text = Buffer.concat(chunks).toString("utf8")));
    });
    req.on("error", () => {});
    req.end("{}");
    return { out, req };
  };
  try {
    // A run that takes longer than the idle period is not idle: the service is at work.
    let call = send();
    await until(() => held.length === 1);
    clock.now += 3 * IDLE_MS;
    await activator.tick();
    assert.equal(running, true, "a request is waiting for its answer");
    // Answered after a long time: the idle period counts from the answer.
    held[0].end("done");
    await until(() => call.out.text === "done");
    await activator.tick();
    assert.equal(running, true, "it answered a moment ago");
    clock.now += IDLE_MS;
    await activator.tick();
    assert.equal(running, false, "idle for the whole period after its last answer");
    // A request that never gets an answer is not work for ever.
    held.length = 0;
    call = send();
    await until(() => held.length === 1);
    clock.now += MAX_AWAITED_MS - 1000;
    await activator.tick();
    assert.equal(running, true);
    clock.now += 2000;
    await activator.tick();
    assert.equal(running, false, "waiting longer than the cap is not work in progress");
    call.req.destroy();
  } finally {
    await activator.close();
    if (service.listening) await new Promise((resolve) => service.close(resolve));
  }
});

test("a connection that stays open and says nothing (a keep-alive, a pooled socket) is not activity: it neither keeps the service up nor outlives its stop", async () => {
  const r = await rig();
  try {
    await ask(r.port);
    const idle = netConnect({ host: "127.0.0.1", port: r.port });
    await new Promise((resolve) => idle.once("connect", resolve));
    const closed = new Promise((resolve) => idle.once("close", resolve));
    // Open since the clock below; nothing has crossed it since.
    r.clock.now += IDLE_MS - 1000;
    await r.activator.tick();
    assert.equal(r.daemon.running("vera-pages"), true, "not idle for the whole period yet");
    assert.ok(r.activator.status().targets[0].connections >= 1, "the open connection is a connection, not work");
    r.clock.now += 2000;
    await r.activator.tick();
    assert.equal(r.daemon.running("vera-pages"), false, "an open socket with no bytes did not hold it up");
    await closed;
    // A client whose pooled socket was closed by the stop just connects again.
    assert.equal((await ask(r.port, "/next")).text, "pages:GET /next:");
  } finally {
    await r.close();
  }
});

test("a service that fails to start is reported to the client and in the status with the reason, and the next request tries again", async () => {
  const broken = { "vera-pages": { refuses: "docker start vera-pages: 500 no space left on device" } };
  const r = await rig({ broken });
  try {
    const refused = await ask(r.port);
    assert.equal(refused.status, 503);
    assert.match(refused.text, /pages did not start: docker start vera-pages: 500 no space left on device/);
    assert.deepEqual([r.phase().phase, r.phase().reason], ["failed", "docker start vera-pages: 500 no space left on device"]);
    assert.ok(r.logs.some((line) => /pages: could not start/.test(line)));
    // The cause goes away: the next request is the retry, and it works.
    delete broken["vera-pages"];
    assert.equal((await ask(r.port)).text, "pages:GET /:");
    assert.deepEqual([r.phase().phase, r.phase().reason], ["running", null]);
  } finally {
    await r.close();
  }
});

test("a container that starts and exits at once is a failed start, with its exit code", async () => {
  const r = await rig({ broken: { "vera-pages": { exits: 78 } } });
  try {
    const answer = await ask(r.port);
    assert.equal(answer.status, 503);
    assert.match(answer.text, /vera-pages stopped right after it was started \(exit code 78\)/);
    assert.equal(r.phase().phase, "failed");
  } finally {
    await r.close();
  }
});

test("a service that never listens is a failed start that says so, not a request that hangs", async () => {
  const backendPort = await freePort();
  const daemon = stubDaemon();
  daemon.add("vera-pages");
  const activator = createActivator({ targets: [{ name: "pages", port: 0, backendPort, containers: ["vera-pages"] }], docker: daemon.docker, idleMs: IDLE_MS, pollMs: 5, startTimeoutMs: 150, tickMs: 3_600_000 });
  await activator.start();
  try {
    const answer = await ask(activator.portOf("pages"));
    assert.equal(answer.status, 503);
    assert.match(answer.text, /vera-pages did not listen on port \d+ after/);
  } finally {
    await activator.close();
  }
});

test("a group starts its containers in order, all of them before any is waited for, the service last; and stops them in reverse", async () => {
  const containers = ["vera-sandbox-egress", "vera-docker-guard-sandbox", "vera-workspace"];
  const r = await rig({ containers, health: { "vera-sandbox-egress": "starting" } });
  try {
    const first = ask(r.port);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(r.daemon.calls.filter(([verb]) => verb === "start"), [["start", "vera-sandbox-egress"], ["start", "vera-docker-guard-sandbox"], ["start", "vera-workspace"]], "no container waits for another's health to be started");
    assert.equal((await first).text, "pages:GET /:", "answered once the way out has had its grace, not after its healthcheck interval");
    r.clock.now += IDLE_MS;
    await r.activator.tick();
    assert.deepEqual(r.daemon.calls.filter(([verb]) => verb === "stop"), [["stop", "vera-workspace"], ["stop", "vera-docker-guard-sandbox"], ["stop", "vera-sandbox-egress"]]);
  } finally {
    await r.close();
  }
});

test("a container the service needs is not waited for past the grace while its health is still starting, and the service's own health is waited for as long as it takes", async () => {
  // The way out has a slow healthcheck (30 s between checks): a first request after an idle period waits a moment for it, not for the interval.
  const dependency = await rig({ containers: ["vera-sandbox-egress", "vera-workspace"], health: { "vera-sandbox-egress": "starting" } });
  dependency.close = async () => { await dependency.activator.close(); await dependency.daemon.close(); };
  try {
    const t0 = Date.now();
    assert.equal((await ask(dependency.port)).text, "pages:GET /:");
    assert.ok(Date.now() - t0 < 1500, `answered in ${Date.now() - t0} ms, not after the dependency's healthcheck`);
    assert.deepEqual(dependency.daemon.calls.filter(([verb]) => verb === "start"), [["start", "vera-sandbox-egress"], ["start", "vera-workspace"]]);
  } finally {
    await dependency.close();
  }
  // The service that answers the client is another matter: it is not joined to a client before it is healthy.
  const serving = await rig({ health: { "vera-pages": "starting" } });
  try {
    const pending = ask(serving.port);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(serving.phase().phase, "starting", "still waiting for the service's own health, past the dependency grace");
    serving.daemon.add("vera-pages", { running: true, health: "healthy" });
    assert.equal((await pending).text, "pages:GET /:");
  } finally {
    await serving.close();
  }
});

test("a dependency that is unhealthy is the failure, named", async () => {
  const r = await rig({ containers: ["vera-sandbox-egress", "vera-workspace"], health: { "vera-sandbox-egress": "unhealthy" } });
  try {
    const answer = await ask(r.port);
    assert.equal(answer.status, 503);
    assert.match(answer.text, /vera-sandbox-egress is unhealthy/);
    assert.equal(r.activator.status().targets[0].phase, "failed");
  } finally {
    await r.close();
  }
});

test("a container someone else started (compose up) gets the idle clock, and is stopped when nobody asks for it", async () => {
  const backendPort = await freePort();
  const daemon = stubDaemon({ serving: { "vera-pages": { port: backendPort, answer: "pages" } } });
  daemon.add("vera-pages");
  await daemon.docker.start("vera-pages");
  daemon.calls.length = 0;
  const clock = { now: 9_000_000 };
  const activator = createActivator({ targets: [{ name: "pages", port: 0, backendPort, containers: ["vera-pages"] }], docker: daemon.docker, idleMs: IDLE_MS, now: () => clock.now, pollMs: 5, tickMs: 3_600_000 });
  await activator.start();
  try {
    assert.equal(activator.status().targets[0].phase, "running", "found running at the first look");
    clock.now += IDLE_MS - 1000;
    await activator.tick();
    assert.equal(daemon.running("vera-pages"), true);
    clock.now += 2000;
    await activator.tick();
    assert.equal(daemon.running("vera-pages"), false);
    assert.deepEqual(daemon.calls.filter(([verb]) => verb === "stop"), [["stop", "vera-pages"]]);
    assert.equal(daemon.calls.filter(([verb]) => verb === "start").length, 0, "nothing was started to be stopped");
  } finally {
    await activator.close();
    await daemon.close();
  }
});

test("idle minutes 0 never stops a service", async () => {
  const r = await rig({ idleMs: 0 });
  try {
    await ask(r.port);
    r.clock.now += 365 * 24 * 3_600_000;
    await r.activator.tick();
    assert.equal(r.daemon.running("vera-pages"), true);
    assert.equal(r.daemon.calls.some(([verb]) => verb === "stop"), false);
  } finally {
    await r.close();
  }
});

test("a service that is found stopped without the activator's doing is a failure only when it exited non-zero", async () => {
  const r = await rig();
  try {
    await ask(r.port);
    // Someone's `docker stop`: the service handles SIGTERM and exits 0.
    await r.daemon.crash("vera-pages", 0);
    await r.activator.tick();
    assert.deepEqual([r.phase().phase, r.phase().reason], ["stopped", null]);
    assert.equal((await ask(r.port)).text, "pages:GET /:", "the next request starts it");
    // A crash: the status says so until a request starts it again.
    await r.daemon.crash("vera-pages", 137);
    await r.activator.tick();
    assert.deepEqual([r.phase().phase, r.phase().reason], ["failed", "vera-pages exited (exit code 137)"]);
    assert.equal((await ask(r.port)).text, "pages:GET /:");
    assert.equal(r.phase().phase, "running");
  } finally {
    await r.close();
  }
});

test("an artifacts-style service is woken on its own schedule, so its sweep runs, and goes idle again", async () => {
  const r = await rig({ wakeEveryMs: 24 * 3_600_000 });
  try {
    await r.activator.tick();
    assert.equal(r.daemon.calls.filter(([verb]) => verb === "start").length, 0, "not due");
    r.clock.now += 24 * 3_600_000;
    await r.activator.tick();
    for (let i = 0; i < 100 && r.phase().phase !== "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(r.phase().phase, "running", "woken without a request");
    r.clock.now += IDLE_MS;
    await r.activator.tick();
    assert.equal(r.daemon.running("vera-pages"), false, "and idle after the usual period");
  } finally {
    await r.close();
  }
});

test("the status endpoint lists each target's phase and reason on its own loopback port", async () => {
  const r = await rig({ broken: { "vera-pages": { refuses: "boom" } } });
  try {
    const before = JSON.parse((await ask(r.activator.statusPortOf(), "/status")).text);
    assert.deepEqual(before.targets.map(({ name, services, phase, reason, connections }) => ({ name, services, phase, reason, connections })), [{ name: "pages", services: ["pages"], phase: "stopped", reason: null, connections: 0 }]);
    assert.equal(before.idleMinutes, 15);
    await ask(r.port);
    const after = JSON.parse((await ask(r.activator.statusPortOf(), "/status")).text);
    assert.deepEqual([after.targets[0].phase, after.targets[0].reason], ["failed", "boom"]);
    assert.equal((await ask(r.activator.statusPortOf(), "/other")).status, 404);
    assert.equal((await ask(r.activator.statusPortOf(), "/status", { body: "x" })).status, 404, "read only");
  } finally {
    await r.close();
  }
});

test("an address still held by the old service of an update is waited for, then taken", async () => {
  const held = createNetServer();
  await new Promise((resolve) => held.listen(0, "127.0.0.1", resolve));
  const port = held.address().port;
  const daemon = stubDaemon();
  daemon.add("vera-pages");
  const logs = [];
  const activator = createActivator({ targets: [{ name: "pages", port, backendPort: await freePort(), containers: ["vera-pages"] }], docker: daemon.docker, idleMs: IDLE_MS, listenRetryMs: 10, listenAttempts: 200, log: (line) => logs.push(line), tickMs: 3_600_000 });
  const started = activator.start();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(logs.some((line) => /is in use, waiting for it/.test(line)), "it says what it waits for");
    await new Promise((resolve) => held.close(resolve));
    await started;
    assert.equal(activator.portOf("pages"), port);
  } finally {
    await activator.close();
  }
  // And an address that never frees is an error, so compose's restart policy tries again, not a silent half start.
  const stuck = createNetServer();
  await new Promise((resolve) => stuck.listen(0, "127.0.0.1", resolve));
  const never = createActivator({ targets: [{ name: "pages", port: stuck.address().port, backendPort: 1, containers: ["vera-pages"] }], docker: daemon.docker, idleMs: IDLE_MS, listenRetryMs: 1, listenAttempts: 3, tickMs: 3_600_000 });
  await assert.rejects(never.start(), /EADDRINUSE/);
  await new Promise((resolve) => stuck.close(resolve));
});

test("a request that arrives while the service is being stopped waits for the stop, starts it again and is answered, never joined to the process going away", async () => {
  const r = await rig();
  try {
    await ask(r.port);
    // The stop takes a while.
    const stop = r.daemon.docker.stop;
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let stopping;
    const stopStarted = new Promise((resolve) => (stopping = resolve));
    r.daemon.docker.stop = async (name) => {
      stopping();
      await gate;
      return stop(name);
    };
    r.clock.now += IDLE_MS;
    const ticking = r.activator.tick();
    await stopStarted;
    const answered = ask(r.port, "/during-stop");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(r.daemon.calls.filter(([verb]) => verb === "start").length, 1, "nothing is started on top of a stop that is not over");
    release();
    await ticking;
    assert.equal((await answered).text, "pages:GET /during-stop:", "started again once the stop was over, and answered by the new process");
    assert.equal(r.daemon.calls.filter(([verb]) => verb === "start").length, 2);
    assert.equal(r.phase().phase, "running");
  } finally {
    await r.close();
  }
});
