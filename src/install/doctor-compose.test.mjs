import { test } from "node:test";
import { join } from "node:path";
import assert from "node:assert/strict";
import { checkAppsHost, checkComposeServices, checkIngress, expectedServices, judgeComposeServices } from "./doctor-compose.mjs";
import { LAZY_COMPOSE_SERVICES } from "./lazy-services.mjs";
import { WHERE, composeTenant } from "./fixture.mjs";

const where = { ...WHERE, compose: "/c.yml", repoRoot: WHERE.repo };

test("every service the features enable is expected, the guard with the broker, the proxy with its ingress kind", () => {
  const full = composeTenant({ features: "full", browserEgress: ["example.com"] });
  const names = expectedServices(full, where);
  for (const name of ["escalation", "browser-broker", "docker-guard", "websearch", "proxy", "memory-gate", "hindsight"]) assert.ok(names.includes(name), name);
  assert.ok(!names.includes("tunnel"));
  for (const name of ["dispatch", "reap", "docker-guard-agents", "agents-probe"]) assert.ok(!names.includes(name), `${name} is not run any more`);
  assert.ok(names.includes("workspace") && names.includes("docker-guard-sandbox"), "the workspace service and the guard its runs go through");
  assert.ok(names.includes("sandbox-egress"), "and the proxy a run reaches the internet through");
  const noWorkspace = composeTenant({ features: "minimal" });
  assert.ok(!expectedServices(noWorkspace, where).includes("sandbox-egress"), "nobody runs it where there is no workspace");
});

test("each expected service passes only as a running container that is not unhealthy", () => {
  const tenant = composeTenant({ features: "minimal", ingress: { kind: "internal" } });
  const rows = (map) => judgeComposeServices(tenant, new Map(Object.entries(map)), where);
  const up = { state: "running", health: null };
  const door = { "head-switch": up, activator: up, "docker-guard-lazy": up };
  assert.deepEqual(rows({ websearch: { state: "running", health: null }, proxy: { state: "running", health: "healthy" }, ...door }).map((r) => r.status), ["pass", "pass", "pass", "pass", "pass"]);
  // Without a word from the activator, a stopped request-only service is as broken as any other.
  const failed = rows({ websearch: { state: "exited", health: null }, proxy: { state: "running", health: "unhealthy" }, ...door });
  assert.deepEqual(failed.map((r) => [r.name, r.status, r.reason]), [["vera-websearch", "fail", "container is exited"], ["vera-activator", "pass", undefined], ["vera-docker-guard-lazy", "pass", undefined], ["vera-proxy", "fail", "container health is unhealthy"], ["vera-head-switch", "pass", undefined]]);
  // The door the head is reached at is judged when there is one (an installation older than it has none): a door that is not running is a head nobody reaches, and the check says it.
  assert.deepEqual(rows({ websearch: up, proxy: up, activator: up, "docker-guard-lazy": up, "head-switch": { state: "exited", health: null } }).filter((r) => r.status === "fail").map((r) => [r.name, r.reason]), [["vera-head-switch", "container is exited"]]);
  assert.equal(rows({ websearch: up, proxy: up, activator: up, "docker-guard-lazy": up }).length, 4, "no door on the machine: nothing to judge");
  assert.equal(rows({})[0].reason, "container not created");
  assert.ok(judgeComposeServices(tenant, null, where).every((r) => r.reason === "docker compose could not be asked"));
});

test("a container that is running at each look but keeps being restarted fails, and one that stays up after a restart passes", async () => {
  const tenant = composeTenant({ features: "minimal", ingress: { kind: "none" } });
  // Each container dies every `diesAfter` ms, so it is `running` whenever it is asked; `websearch` is the one under test.
  const doctor = async ({ restarts = 0, upFor = 0, diesAfter = Infinity, stops = false, silentAfter = Infinity, step = 0 }) => {
    let clock = 1_000_000;
    const born = clock - upFor;
    let looks = 0;
    let slept = 0;
    const inspectFn = (ids) => {
      looks++;
      if (looks > silentAfter) return new Map();
      return new Map(ids.map((id) => {
        if (id !== "websearch") return [id, { restarts: 0, startedAt: 0, state: "running" }];
        const died = diesAfter === Infinity ? 0 : Math.floor((clock - born) / diesAfter);
        return [id, { restarts: restarts + died, startedAt: born + (died ? died * diesAfter : 0), state: stops && looks > 1 ? "exited" : "running" }];
      }));
    };
    const psFn = () => new Map(["websearch", "activator", "docker-guard-lazy"].map((id) => [id, { id, state: "running", health: null }]));
    const rows = await checkComposeServices(tenant, { ...where, psFn }, { inspectFn, sleep: async (ms) => { clock += ms; slept += ms; }, now: () => clock - (slept ? step : 0) });
    return { row: rows.find((r) => r.name === "vera-websearch"), others: rows.filter((r) => r.name !== "vera-websearch").map((r) => r.status), waited: slept };
  };
  const loop = await doctor({ restarts: 4, upFor: 5000, diesAfter: 20_000 });
  assert.equal(loop.row.status, "fail");
  assert.match(loop.row.reason, /keeps restarting \(5 restarts so far\)/);
  assert.deepEqual(loop.others, ["pass", "pass"]);

  const settled = await doctor({ restarts: 2, upFor: 5000 });
  assert.equal(settled.row.status, "pass");
  assert.ok(settled.waited >= 55_000 && settled.waited <= 60_000, `watched until it had a minute of life (${settled.waited})`);

  assert.equal((await doctor({ restarts: 1, upFor: 5000, stops: true })).row.reason, "container is exited");
  // Docker saying nothing is not a container that runs, at the first look or later; and a clock put back an hour does not make the watch longer.
  for (const silentAfter of [0, 1]) assert.match((await doctor({ restarts: 2, upFor: 5000, silentAfter })).row.reason, /Docker could not say how it is/);
  assert.equal((await doctor({ restarts: 2, upFor: 5000, step: 3_600_000 })).waited, settled.waited);
  for (const calm of [{ restarts: 0, upFor: 1000 }, { restarts: 7, upFor: 3_600_000 }]) {
    const { row, waited } = await doctor(calm);
    assert.deepEqual([row.status, waited], ["pass", 0], "never restarted, or up for an hour since: nothing to wait for");
  }
});

test("a container the Cloudflare tunnel left is named as a warning, never a failure", () => {
  const tenant = composeTenant({ features: "minimal", ingress: { kind: "none" } });
  const up = { state: "running", health: null };
  const rows = judgeComposeServices(tenant, new Map([["websearch", up], ["activator", up], ["docker-guard-lazy", up], ["tunnel", up]]), where);
  assert.deepEqual(rows.filter((r) => r.status !== "pass").map((r) => [r.name, r.status]), [["vera-tunnel", "warn"]]);
  assert.match(rows[0].reason, /docker rm -f vera-tunnel/);
});

test("ingress: kind none asks the head directly, internal asks the proxy for the tenant's own name, acme asks the public name", async () => {
  const none = composeTenant({ features: "minimal", ingress: { kind: "none" } });
  assert.equal((await checkIngress(none, { headFn: async () => 200, publicFn: async () => assert.fail("no public name") })).status, "pass");
  assert.equal((await checkIngress(none, { headFn: async () => 0, publicFn: async () => {} })).status, "fail");

  const internal = composeTenant({ features: "minimal", ingress: { kind: "internal" } });
  const asked = [];
  const ok = await checkIngress(internal, { probeFn: async (domain) => { asked.push(domain); return { status: 200, issuer: "Caddy Local Authority" }; }, publicFn: async () => assert.fail("no public name") });
  assert.deepEqual(asked, ["vera.example.test"]);
  assert.match(ok.reason, /Caddy Local Authority/);
  assert.match((await checkIngress(internal, { probeFn: async () => ({ error: "ECONNREFUSED" }), publicFn: async () => {} })).reason, /did not answer on 127\.0\.0\.1:443 \(ECONNREFUSED\)/);
  assert.match((await checkIngress(internal, { probeFn: async () => ({ status: 502 }), publicFn: async () => {} })).reason, /answered 502/);

  for (const kind of ["acme"]) {
    const tenant = composeTenant({ features: "minimal", ingress: { kind } });
    assert.deepEqual(await checkIngress(tenant, { publicFn: async (d) => ({ status: "pass", reason: d }) }), { status: "pass", reason: "vera.example.test" });
  }
});

test("the installation's own check is expected with the guard it reads the containers through", () => {
  const on = composeTenant({ features: "standard", ingress: { kind: "none" } });
  assert.ok(on.features.selfMonitor);
  const names = expectedServices(on, where);
  assert.ok(names.includes("self-monitor") && names.includes("docker-guard-monitor"));
  const off = composeTenant({ features: "standard", ingress: { kind: "none" } }, (t) => { t.features.selfMonitor = false; });
  assert.ok(!expectedServices(off, where).some((n) => n.includes("monitor")));
});

test("doctor: a request-only service that is stopped passes while the activator says it is idle, and fails when its last start did not work or the activator does not answer", () => {
  const tenant = composeTenant({ features: "full", browserEgress: ["example.com"] });
  const running = Object.fromEntries(expectedServices(tenant, where).map((name) => [name, { state: "running", health: null }]));
  const rows = (map, lazy) => Object.fromEntries(judgeComposeServices(tenant, new Map(Object.entries({ ...running, ...map })), { ...where, lazy }).map((r) => [r.name, r]));
  const stopped = Object.fromEntries(LAZY_COMPOSE_SERVICES.map((name) => [name, { state: "exited", health: null }]));
  const idle = new Map(LAZY_COMPOSE_SERVICES.map((name) => [name, { phase: "stopped", reason: null }]));
  const all = rows(stopped, idle);
  for (const name of LAZY_COMPOSE_SERVICES) assert.deepEqual([all[`vera-${name}`].status, all[`vera-${name}`].reason], ["pass", "stopped while idle: it starts on its first request"], name);
  assert.equal(rows({ ...stopped, pages: { state: "created", health: null } }, idle)["vera-pages"].status, "pass", "a container that was made and never started is idle too");
  // Its last start failed: stopped, and the reason is the activator's.
  const failed = rows(stopped, new Map([...idle, ["pages", { phase: "failed", reason: "vera-pages stopped right after it was started (exit code 1)" }]]));
  assert.equal(failed["vera-pages"].status, "fail");
  assert.match(failed["vera-pages"].reason, /it did not start on its last request \(vera-pages stopped right after it was started \(exit code 1\)\)/);
  assert.equal(failed["vera-artifacts"].status, "pass", "and only that one");
  // No activator to start it, or none that knows it.
  assert.match(rows(stopped, null)["vera-pages"].reason, /the activator that starts it on a request does not answer/);
  assert.match(rows(stopped, new Map())["vera-pages"].reason, /the activator does not list it/);
  // Not asked at all (an old caller): a stopped service is a stopped service.
  assert.equal(rows(stopped, undefined)["vera-pages"].reason, "container is exited");
  // A service that always runs gets no such allowance, and neither does a request-only one that is dead, paused or removed.
  assert.equal(rows({ escalation: { state: "exited", health: null } }, idle)["vera-escalation"].reason, "container is exited");
  assert.equal(rows({ pages: { state: "dead", health: null } }, idle)["vera-pages"].reason, "container is dead");
  assert.equal(rows({ pages: { state: "running", health: "unhealthy" } }, idle)["vera-pages"].status, "fail", "running and unhealthy is still unhealthy");
  const missing = { ...running };
  delete missing.pages;
  assert.equal(Object.fromEntries(judgeComposeServices(tenant, new Map(Object.entries(missing)), { ...where, lazy: idle }).map((r) => [r.name, r]))["vera-pages"].reason, "container not created");
  // The activator and its guard always run.
  assert.ok(expectedServices(tenant, where).includes("activator") && expectedServices(tenant, where).includes("docker-guard-lazy"));
  assert.equal(rows({ activator: { state: "exited", health: null } }, idle)["vera-activator"].reason, "container is exited");
});

test("ingress: kind private asks the proxy on the private address it listens on", async () => {
  const tenant = composeTenant({ features: "minimal", ingress: { kind: "private", address: "10.0.1.5", port: 8080, trustedProxies: ["10.0.0.0/24"] } });
  const asked = [];
  const ok = await checkIngress(tenant, { privateFn: async (url) => { asked.push(url); return 200; }, publicFn: async () => assert.fail("no public name") });
  assert.equal(ok.status, "pass");
  assert.deepEqual(asked, ["http://10.0.1.5:8080/health"]);
  assert.equal((await checkIngress(tenant, { privateFn: async () => 0, publicFn: async () => {} })).status, "fail");
});

test("the apps name is served, not served or answers the wrong page; a name not served warns and never fails", async () => {
  const tenant = composeTenant({ features: "minimal" });
  const page = { status: 200, body: "<script>window.__MCP_SANDBOX_CSP_APPLIED = true;</script>", csp: "frame-ancestors https://vera.example.test, default-src 'none'" };
  const answering = (over = {}, root = { status: 404 }) => async (host, { path }) => {
    assert.equal(host, "apps.vera.example.test");
    return path === "/api/mcp/sandbox" ? { ...page, ...over } : root;
  };
  const judged = async (publicFn) => {
    const got = await checkAppsHost(tenant, { publicFn, probeFn: async () => assert.fail("a public certificate is checked publicly") });
    return [got.status, got.reason];
  };
  assert.equal((await judged(answering()))[0], "pass");
  for (const [publicFn, why] of [
    [async () => ({ error: "getaddrinfo ENOTFOUND" }), /is not served \(getaddrinfo ENOTFOUND\)/],
    [answering({ status: 404 }), /answered 404/],
    [answering({ body: "<html>another site</html>" }), /serves the wrong page/],
    [answering({ csp: "frame-ancestors 'none'" }), /may not frame/],
    [answering({}, { status: 200 }), /serves more than the sandbox page/],
  ]) {
    const [status, reason] = await judged(publicFn);
    assert.equal(status, "warn", reason);
    assert.match(reason, why);
  }
});

test("the apps row: internal asks the proxy on this machine, and where Apps are off nothing is asked", async () => {
  const none = async () => assert.fail("nothing to ask");
  const internal = composeTenant({ features: "minimal", ingress: { kind: "internal" } });
  const asked = [];
  await checkAppsHost(internal, { probeFn: async (host, { path }) => (asked.push(`${host}${path}`), { error: "ECONNREFUSED" }), publicFn: none });
  assert.deepEqual(asked, ["apps.vera.example.test/api/mcp/sandbox"]);
  for (const ingress of [{ kind: "none" }, { kind: "private", address: "10.0.1.5", trustedProxies: ["10.0.0.0/24"] }]) {
    const got = await checkAppsHost(composeTenant({ features: "minimal", ingress }), { probeFn: none, publicFn: none });
    assert.equal(got.status, "skipped", ingress.kind);
  }
});

test("with a certificate authority of the operator's own, a head this machine cannot verify is a warning when the proxy completes the handshake", async () => {
  const acmeCa = "https://acme-staging-v02.api.letsencrypt.org/directory";
  const tenant = composeTenant({ features: "minimal" }, (t) => (t.deploy.ingress = { kind: "acme", acmeCa, address: "203.0.113.5" }));
  const untrusted = async () => ({ status: "fail", reason: "fetch failed" });
  const asked = [];
  const warned = await checkIngress(tenant, { publicFn: untrusted, probeFn: async (domain, { host }) => (asked.push([domain, host]), { status: 200, issuer: "(STAGING) R1" }) });
  assert.equal(warned.status, "warn");
  assert.match(warned.reason, /\(STAGING\) R1.*remove acmeCa/);
  assert.deepEqual(asked, [["vera.example.test", "203.0.113.5"]]);
  assert.equal((await checkIngress(tenant, { publicFn: untrusted, probeFn: async () => ({ error: "handshake failure" }) })).status, "fail");
  // Without it, a certificate nothing trusts stays a failure and the proxy is not asked.
  const plain = composeTenant({ features: "minimal" });
  assert.equal((await checkIngress(plain, { publicFn: untrusted, probeFn: async () => assert.fail("not asked") })).status, "fail");
});

test("the schema takes an address for acme and private alone, and an https directory for acme alone", () => {
  const load = (ingress) => () => composeTenant({ features: "minimal" }, (t) => (t.deploy.ingress = ingress));
  assert.deepEqual(load({ kind: "acme", address: ["2001:db8::5", "203.0.113.5"] })().deploy.ingress.address, ["2001:db8::5", "203.0.113.5"]);
  assert.throws(load({ kind: "acme", address: ["203.0.113.5", "203.0.113.6"] }), /one IPv4 and one IPv6/);
  assert.throws(load({ kind: "acme", address: "0.0.0.0" }), /not an address of this machine/);
  assert.throws(load({ kind: "internal", address: "10.0.1.5" }), /only used with kind "acme" or "private"/);
  assert.throws(load({ kind: "private", address: ["10.0.1.5"], trustedProxies: ["10.0.0.0/24"] }), /one address, not a list/);
  assert.throws(load({ kind: "acme", acmeCa: "http://ca.example.test/directory" }), /https URL/);
  assert.throws(load({ kind: "internal", acmeCa: "https://ca.example.test/directory" }), /only used with kind "acme"/);
});
