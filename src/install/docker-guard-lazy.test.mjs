// The lazy guard (`DOCKER_GUARD_MODE=lazy`). The activator may look at, start and stop the containers of the request-only services, and nothing else: no create, no exec, no log, no kill, no remove,
// no other container by name or by id, no body, no query beyond the seconds a stop waits. `docker-guard.lazy.fixture.json` holds the calls the activator's own client made to a recording stand-in
// for the daemon (the inspect, the start and the stop of a container), and this file checks that the guard allows them as sent, that the client still sends exactly them, and that it refuses everything else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDockerClient } from "../services/activator/docker-client.mjs";
import { ContainerBrowserSchema } from "../browsers/config.mjs";
import { LAZY_CONTAINERS } from "./lazy-services.mjs";
import { decide, lazyPolicy, serve, settingsOptionsFromEnv, settingsPolicyFromTenant } from "./docker-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(join(HERE, "docker-guard.lazy.fixture.json"), "utf8"));
const policy = lazyPolicy({ containers: LAZY_CONTAINERS });

const judge = ({ method, url, body, bodyBytes }) => {
  const parsed = new URL(url, "http://docker");
  return decide(policy, { method, path: parsed.pathname, query: parsed.searchParams, body, bodyBytes });
};
const refused = (call) => {
  const verdict = judge(call);
  assert.equal(verdict.allow, false, `${call.method} ${call.url} was allowed`);
  return verdict.reason;
};
/** The recorded call, aimed at another container. */
const aimed = (item, name) => ({ ...item, url: item.url.replace("vera-pages", name) });

test("the inspect, the start and the stop of every container that starts on request are allowed, exactly as the activator sends them", () => {
  assert.deepEqual(FIXTURE.map((f) => f.label), ["inspect", "start", "stop"]);
  for (const name of LAZY_CONTAINERS) for (const item of FIXTURE) assert.deepEqual(judge(aimed(item, name)), { allow: true }, `${item.label} ${name}`);
  assert.deepEqual(judge({ method: "GET", url: "/_ping" }), { allow: true });
  // The client library may name an API version; the version is not part of the policy.
  assert.deepEqual(judge({ method: "POST", url: "/v1.54/containers/vera-workspace/start" }), { allow: true });
  assert.deepEqual(judge({ method: "POST", url: "/containers/vera-workspace/stop" }), { allow: true }, "the seconds are optional");
});

test("the containers are the request-only services and what the workspace needs, and no others: the always-on services, the guards, the head and the database are refused by name", () => {
  assert.deepEqual([...policy.containers].sort(), ["vera-artifacts", "vera-browser-live", "vera-docker-guard-sandbox", "vera-pages", "vera-sandbox-egress", "vera-websearch", "vera-workspace"]);
  for (const name of ["vera-dispatch", "vera-escalation", "vera-browser-broker", "vera-docker-guard", "vera-docker-guard-settings", "vera-docker-guard-lazy", "vera-docker-guard-agents", "vera-activator", "vera-librechat", "vera-mongodb", "vera-proxy", "vera-settings", "vera-hindsight", "vera-secrets-broker"]) {
    for (const item of FIXTURE) assert.match(refused(aimed(item, name)), /is not one that starts on request/, `${item.label} ${name}`);
  }
  // A name that only looks like one: a prefix, a suffix, another case, a path that walks to another container, an id.
  for (const name of ["vera-pages2", "vera-pages-evil", "evera-pages", "VERA-PAGES", "vera-pages%20", "", "vera-pages%2Fjson", "..%2Fvera-dispatch", "0123456789abcdef".repeat(4), "0123456789ab"]) {
    for (const item of FIXTURE) assert.equal(judge(aimed(item, name)).allow, false, `${item.label} ${JSON.stringify(name)}`);
  }
  assert.equal(judge({ method: "POST", url: "/containers/vera-pages/../vera-dispatch/stop" }).allow, false);
});

test("nothing but those three calls on those containers is allowed: no create, exec, log, kill, restart, pause, remove, update, wait, attach, copy, list, image, volume or network call", () => {
  const calls = [
    ["POST", "/containers/create?name=vera-pages", { Image: "vera-services:latest" }],
    ["POST", "/containers/create", { Image: "alpine", HostConfig: { Privileged: true } }],
    ["POST", "/containers/vera-pages/exec", { Cmd: ["sh"] }],
    ["POST", `/exec/${"a".repeat(64)}/start`, { Detach: true }],
    ["GET", "/containers/vera-pages/logs"],
    ["GET", "/containers/vera-pages/archive?path=/etc"],
    ["PUT", "/containers/vera-pages/archive?path=/"],
    ["POST", "/containers/vera-pages/kill"],
    ["POST", "/containers/vera-pages/restart"],
    ["POST", "/containers/vera-pages/pause"],
    ["POST", "/containers/vera-pages/unpause"],
    ["POST", "/containers/vera-pages/update", { Memory: 1 }],
    ["POST", "/containers/vera-pages/rename?name=x"],
    ["POST", "/containers/vera-pages/wait"],
    ["POST", "/containers/vera-pages/attach"],
    ["POST", "/containers/vera-pages/resize"],
    ["GET", "/containers/vera-pages/top"],
    ["GET", "/containers/vera-pages/stats"],
    ["GET", "/containers/vera-pages/changes"],
    ["GET", "/containers/vera-pages/export"],
    ["DELETE", "/containers/vera-pages"],
    ["DELETE", "/containers/vera-pages?force=1"],
    ["POST", "/containers/prune"],
    ["GET", "/containers/json"],
    ["GET", "/containers/json?all=1&filters=%7B%22label%22%3A%5B%22com.docker.compose.project%3Dvera%22%5D%7D"],
    ["GET", "/images/json"],
    ["POST", "/images/create?fromImage=alpine"],
    ["GET", "/volumes"],
    ["POST", "/volumes/create", { Name: "x" }],
    ["GET", "/networks"],
    ["POST", "/networks/create", { Name: "x" }],
    ["GET", "/info"],
    ["GET", "/version"],
    ["GET", "/events"],
    ["POST", "/build"],
    ["GET", "/"],
  ];
  for (const [method, url, body] of calls) assert.match(refused({ method, url, body }), /./, `${method} ${url}`);
});

test("the verbs take the method and the arguments the activator uses and no others", () => {
  assert.match(refused({ method: "GET", url: "/containers/vera-pages/start" }), /POST/ , "a GET is not a start");
  assert.match(refused({ method: "POST", url: "/containers/vera-pages/json" }), /GET/);
  assert.match(refused({ method: "DELETE", url: "/containers/vera-pages/stop" }), /POST/);
  assert.match(refused({ method: "GET", url: "/containers/vera-pages/json?size=1" }), /takes no query/);
  assert.match(refused({ method: "POST", url: "/containers/vera-pages/start?detachKeys=ctrl-x" }), /takes no query/);
  assert.match(refused({ method: "POST", url: "/containers/vera-pages/stop?signal=SIGKILL" }), /only the seconds/);
  assert.match(refused({ method: "POST", url: "/containers/vera-pages/stop?t=10&t=20" }), /only the seconds/);
  for (const t of ["61", "999", "-1", "x", "", "1e1", "0x10", "010a"]) assert.match(refused({ method: "POST", url: `/containers/vera-pages/stop?t=${t}` }), /whole number of seconds/, `t=${JSON.stringify(t)}`);
  assert.equal(judge({ method: "POST", url: "/containers/vera-pages/stop?t=0" }).allow, true);
  assert.equal(judge({ method: "POST", url: "/containers/vera-pages/stop?t=60" }).allow, true);
  // A start with a body would be read by an old daemon as a host configuration: no body, parsed or not.
  assert.match(refused({ method: "POST", url: "/containers/vera-pages/start", body: { HostConfig: { Privileged: true } } }), /takes no body/);
  assert.match(refused({ method: "POST", url: "/containers/vera-pages/start", body: undefined, bodyBytes: 12 }), /takes no body/, "a body that is not JSON is still a body");
  assert.match(refused({ method: "POST", url: "/containers/vera-pages/stop", body: null }), /takes no body/);
  assert.match(refused({ method: "POST", url: "/containers/vera-pages%zz/start" }), /malformed/);
});

test("a policy with no containers, or a name that is not one, is refused when the guard starts", () => {
  assert.throws(() => lazyPolicy({ containers: [] }), /needs the names/);
  assert.throws(() => lazyPolicy({ containers: ["vera-pages", "../x"] }), /not a container name/);
  assert.throws(() => lazyPolicy({ containers: ["vera-pages"], project: "Bad Project" }), /not a compose project name/);
});

/** A daemon that records what reaches it. */
async function stubDaemon(dir) {
  const upstream = join(dir, "daemon.sock");
  const seen = [];
  const daemon = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString("utf8") });
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ State: { Running: true, Restarting: false, ExitCode: 0, Error: "", Health: { Status: "healthy" } } }));
      } else {
        res.writeHead(204).end();
      }
    });
  });
  await new Promise((r) => daemon.listen(upstream, r));
  return { upstream, seen, daemon };
}

const sendRaw = (socketPath, { method, path, body }) =>
  new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: body === undefined ? {} : { "content-length": Buffer.byteLength(body), "content-type": "application/json" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });

test("through a real guard: the activator's own client works, and every other call is refused before the daemon sees it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-lazy-"));
  const { upstream, seen, daemon } = await stubDaemon(dir);
  const socket = join(dir, "guard.sock");
  const logs = [];
  const guard = serve({ policy, socket, upstream, log: (line) => logs.push(line) });
  await new Promise((r) => guard.once("listening", r));
  try {
    const docker = createDockerClient({ socketPath: socket });
    assert.deepEqual(await docker.inspect("vera-pages"), { running: true, restarting: false, health: "healthy", exitCode: 0, error: "" });
    await docker.start("vera-pages");
    await docker.stop("vera-pages");
    // What the daemon was asked is what the fixture records: the client and the policy cannot drift apart unseen.
    assert.deepEqual(seen.map(({ method, url, body }) => ({ method, url, body })), FIXTURE.map(({ method, url }) => ({ method, url, body: "" })));
    seen.length = 0;
    for (const call of [
      { method: "POST", path: "/containers/create?name=vera-evil", body: JSON.stringify({ Image: "alpine", HostConfig: { Privileged: true, Binds: ["/:/host"] } }) },
      { method: "POST", path: "/containers/vera-pages/exec", body: JSON.stringify({ Cmd: ["sh"] }) },
      { method: "POST", path: "/containers/vera-dispatch/stop" },
      { method: "POST", path: "/containers/vera-librechat/start" },
      { method: "GET", path: "/containers/vera-mongodb/json" },
      { method: "POST", path: "/containers/vera-pages/kill" },
      { method: "DELETE", path: "/containers/vera-pages?force=1" },
      { method: "GET", path: "/containers/vera-pages/logs" },
      { method: "POST", path: "/containers/vera-pages/start", body: "{" },
      { method: "POST", path: "/containers/vera-pages/start", body: JSON.stringify({ HostConfig: { Privileged: true } }) },
      { method: "POST", path: `/containers/${"a".repeat(64)}/stop` },
    ]) assert.equal(await sendRaw(socket, call), 403, `${call.method} ${call.path}`);
    assert.deepEqual(seen.filter((s) => !/^GET \/containers\/[0-9a-f]{64}\/json$/.test(`${s.method} ${s.url}`)), [], "none of them reached the daemon");
    assert.ok(logs.some((line) => /refused POST \/containers\/vera-dispatch\/stop/.test(line)), "and each refusal is on the record");
    assert.ok(logs.some((line) => /allowed POST \/containers\/vera-pages\/stop/.test(line)), "so is each stop and start it allowed");
  } finally {
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the settings service may recreate the lazy guard, with the daemon's socket, as the guard's own command, and it is a guard the project knows by name", () => {
  const config = ContainerBrowserSchema.parse({ secretFile: "m", voices: { chat: { port: 9391, egress: ["example.com"] } } });
  const env = { DOCKER_GUARD_PROJECT: "vera", DOCKER_GUARD_IMAGES: "vera-services:latest", DOCKER_GUARD_HEAD_IMAGE: "vera-librechat:proof", DOCKER_GUARD_BIND_ROOTS: "/srv/vera/admin" };
  const settings = settingsPolicyFromTenant({ id: "vera", containerBrowser: config }, settingsOptionsFromEnv(env));
  assert.ok(settings.project.guards.has("vera-docker-guard-lazy"));
  const body = (cmd) => ({ Image: "vera-services:latest", Labels: { "com.docker.compose.project": "vera" }, Cmd: cmd, HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock", "vera_docker-guard-lazy-socket:/run/docker-guard"] } });
  const create = (name, cmd) => decide(settings, { method: "POST", path: "/v1.56/containers/create", query: new URLSearchParams({ name }), body: body(cmd) });
  assert.equal(create("vera-docker-guard-lazy", ["node", "src/install/docker-guard.mjs"]).allow, true);
  assert.equal(create("vera-activator", ["node", "src/install/docker-guard.mjs"]).allow, false, "the activator is not a guard and never holds the socket");
  assert.equal(create("vera-docker-guard-lazy", ["sh"]).allow, false, "a guard runs the guard and nothing else");
});
