// LOR-783: the monitor guard. The installation's own check may read one list, this project's containers with their state and health; it may not create, start, stop,
// exec, read a log, list another project's containers or an unfiltered list. Through a real guard in front of a stand-in daemon, `guardedPs` reads the list as the check does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, monitorPolicyFromTenant, serve } from "./docker-guard.mjs";
import { guardedPs } from "./doctor-compose.mjs";

const policy = monitorPolicyFromTenant({ id: "assistant" }, { project: "librechat" });
const filters = (label) => encodeURIComponent(JSON.stringify({ label }));
const list = (query) => decide(policy, { method: "GET", path: "/v1.56/containers/json", query: new URLSearchParams(query) });

test("the project's own list and the ping are allowed; nothing else is", () => {
  assert.equal(list(`all=1&filters=${filters(["com.docker.compose.project=librechat"])}`).allow, true);
  assert.equal(decide(policy, { method: "GET", path: "/_ping" }).allow, true);
  assert.equal(list("all=1").allow, false, "an unfiltered list is every project's");
  assert.equal(list(`filters=${filters(["com.docker.compose.project=other"])}`).allow, false, "another project's");
  assert.equal(list(`filters=${filters(["com.docker.compose.service=pages"])}`).allow, false, "a label that is not the project's");
  for (const [method, path] of [["POST", "/containers/json"], ["GET", "/containers/assistant-pages/json"], ["GET", "/containers/assistant-pages/logs"], ["POST", "/containers/assistant-pages/stop"], ["POST", "/containers/create"], ["POST", "/containers/assistant-pages/exec"], ["GET", "/volumes"], ["GET", "/info"], ["DELETE", "/containers/assistant-pages"]]) {
    assert.equal(decide(policy, { method, path, query: new URLSearchParams(`filters=${filters(["com.docker.compose.project=librechat"])}`), body: {} }).allow, false, `${method} ${path}`);
  }
});

test("guardedPs reads each service's state and the health word of its status through the guard, and a refusal or a dead daemon is null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-monitor-"));
  const upstream = join(dir, "daemon.sock");
  const rows = [
    { Names: ["/assistant-pages"], State: "running", Status: "Up 2 minutes", Labels: { "com.docker.compose.service": "pages" } },
    { Names: ["/assistant-hindsight"], State: "running", Status: "Up 3 hours (unhealthy)", Labels: { "com.docker.compose.service": "hindsight" } },
    { Names: ["/assistant-proxy"], State: "running", Status: "Up 3 hours (healthy)", Labels: { "com.docker.compose.service": "proxy" } },
    { Names: ["/assistant-openwa"], State: "running", Status: "Up 4 seconds (health: starting)", Labels: { "com.docker.compose.service": "openwa" } },
    { Names: ["/assistant-watch"], State: "exited", Status: "Exited (1) 5 minutes ago", Labels: { "com.docker.compose.service": "watch" } },
    { Names: ["/assistant-unlabelled"], State: "running", Status: "Up 1 hour", Labels: {} },
  ];
  const seen = [];
  const daemon = createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(rows));
  });
  await new Promise((r) => daemon.listen(upstream, r));
  const guardSocket = join(dir, "guard.sock");
  const guard = serve({ policy, socket: guardSocket, upstream, log: () => {} });
  await new Promise((r) => guard.once("listening", r));
  try {
    const ps = await guardedPs({ socket: guardSocket, project: "librechat" });
    assert.deepEqual([...ps], [
      ["pages", { state: "running", health: null }],
      ["hindsight", { state: "running", health: "unhealthy" }],
      ["proxy", { state: "running", health: "healthy" }],
      ["openwa", { state: "running", health: "starting" }],
      ["watch", { state: "exited", health: null }],
    ]);
    assert.equal(seen.length, 1);
    assert.equal(await guardedPs({ socket: guardSocket, project: "other" }), null, "the guard refuses another project's list");
    assert.equal(seen.length, 1, "and the daemon was not asked");
    const refused = await new Promise((resolve, reject) => {
      const req = request({ socketPath: guardSocket, method: "POST", path: "/containers/assistant-pages/stop" }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      req.on("error", reject);
      req.end();
    });
    assert.equal(refused, 403);
  } finally {
    guard.close();
    daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(await guardedPs({ socket: join(dir, "gone.sock"), project: "librechat" }), null);
});
