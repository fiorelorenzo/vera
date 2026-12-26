// A server of a standalone install names only what the install serves. The rule is what `veractl doctor` runs
// (`src/cli/doctor-install.test.mjs` is the command's side); the loaded tenants here come from the scaffold through the real schema.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkInstallReach, installPorts } from "../tenant/install-reach.mjs";
import { SERVER_FEATURE } from "../tenant/tenant.mjs";
import { defaultValues } from "../tenant/service-values.mjs";
import { composeTenant } from "./fixture.mjs";

const server = (name, transport, extra = {}) => ({ name, transport, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: name, ...extra });
const http = (name, url, extra) => server(name, { kind: "streamable-http", url }, extra);
const stdio = (name, command, args, extra) => server(name, { kind: "stdio", command, args }, extra);
const reach = (servers, answers = { features: "standard" }, edit = () => {}) => checkInstallReach(composeTenant(answers, (t) => { t.servers.push(...servers); edit(t); }));
const named = (found) => found.map((f) => f.server);

test("the servers a fresh install makes name nothing of the box, with and without the browser", () => {
  for (const features of ["minimal", "standard", "full"]) {
    const tenant = composeTenant({ features, browserEgress: ["example.com"] });
    assert.deepEqual(checkInstallReach(tenant), [], features);
  }
});

test("a loopback port nothing of the install serves is a port of the box, and the server that names it is named", () => {
  const found = reach([http("gws-personal", "http://127.0.0.1:8771/mcp"), http("gws-seaview", "http://localhost:8772/mcp")]);
  assert.deepEqual(named(found), ["gws-personal", "gws-seaview"]);
  assert.match(found[0].reason, /127\.0\.0\.1:8771.*outside the install/);
});

test("an address the install serves passes: the product's own services, a hosted account, OpenWA and Telegram's gate", () => {
  const header = (ref) => ({ kind: "header", header: "Authorization", ref, scheme: "Bearer" });
  const found = reach(
    [
      http("escalation-too", "http://127.0.0.1:8321/mcp"),
      http("gws-personal", "http://127.0.0.1:8771/mcp", { hosted: { kind: "google-workspace", clientFile: "google-oauth-personal.pat" } }),
      http("openwa", "http://127.0.0.1:2785/mcp", { owner: "ann@example.com", auth: header("OPENWA_API_KEY"), hosted: { kind: "openwa", account: "ann" } }),
      http("telegram", "http://127.0.0.1:2786/mcp", { owner: "ann@example.com", auth: header("TELEGRAM_MCP_TOKEN"), hosted: { kind: "telegram", account: "ann", apiIdFile: "telegram-api-id.secret", apiHashFile: "telegram-api-hash.secret" } }),
    ],
    { features: "standard" },
    (t) => { t.credentials.OPENWA_API_KEY = "openwa-api-key.secret"; t.credentials.TELEGRAM_MCP_TOKEN = "telegram-mcp-token.secret"; },
  );
  assert.deepEqual(named(found), []);
});

test("the same port is the box's until a service of the install sits on it: turning a feature off takes its port out of the install", () => {
  const on = composeTenant({ features: "standard" });
  assert.ok(installPorts(on).has(8327), "the artifacts service is the install's");
  const off = composeTenant({ features: "standard" }, (t) => { t.features.artifacts = false; t.servers = t.servers.filter((s) => s.name !== "artifacts"); for (const v of t.voices) v.servers = v.servers.filter((n) => n !== "artifacts"); });
  assert.ok(!installPorts(off).has(8327));
  assert.deepEqual(named(reach([http("old-artifacts", "http://127.0.0.1:8327/mcp")], { features: "minimal" })), ["old-artifacts"]);
});

test("every server of the product's own is the install's while its feature is on, so a new service cannot fail the doctor of an update", () => {
  const served = defaultValues().ports;
  const base = composeTenant({ features: "minimal" });
  for (const [name, feature] of Object.entries(SERVER_FEATURE)) {
    // The browser's server is a process the head starts, not an address.
    if (name === "browser") continue;
    const tenant = { ...base, features: { ...base.features, [feature]: true }, servers: [http(name, "http://127.0.0.1:18999/mcp")] };
    const ports = installPorts(tenant);
    assert.ok(ports.has(18999) || ports.has(served[feature]), `${name} has no port in installPorts`);
  }
});

test("Vera Code's own chat server is the install's while the feature is on, and a port of the box when it is off", () => {
  const code = http("code", "http://127.0.0.1:8329/mcp", { auth: { kind: "header", header: "Authorization", ref: "CODE_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "code_status", args: {} } });
  const answers = { features: "standard" };
  assert.deepEqual(named(reach([code], answers, (t) => { t.features.code = true; t.credentials.CODE_API_KEY = "code.token"; })), []);
  assert.deepEqual(named(reach([code], answers, (t) => { t.credentials.CODE_API_KEY = "code.token"; })), ["code"]);
});

test("a path of the box, in the command or in a script it runs, is named; so is a package dropped into the head's data volume", () => {
  const dbhub = (path) => stdio("dbhub-staging", "sh", ["-c", `umask 077\nprintf 'dsn = "%s"' "$DSN" > /tmp/dbhub.toml\nexec node ${path} --transport stdio --config=/tmp/dbhub.toml\n`]);
  const found = reach([
    dbhub("/app/data/mcp/node_modules/@bytebase/dbhub/dist/index.js"),
    stdio("home-tool", "node", ["/home/user/projects/tool/server.mjs"]),
    stdio("tilde-tool", "sh", ["-c", "exec ~/.local/bin/tool"]),
    stdio("config-tool", "node", ["server.mjs", "--config", "$HOME/.config/tool.json"]),
  ]);
  assert.deepEqual(named(found), ["dbhub-staging", "home-tool", "tilde-tool", "config-tool"]);
  assert.match(found[0].reason, /\/app\/data\/mcp\/.*data volume.*\/app\/mcp/);
  assert.match(found[1].reason, /\/home\/user\/projects\/tool\/server\.mjs/);
  assert.match(found[2].reason, /~\/\.local\/bin\/tool/);
  assert.match(found[3].reason, /\$HOME/);
});

test("a package the image carries, the browser guard, /tmp and the system's own are the install's", () => {
  const found = reach([
    stdio("dbhub-staging", "sh", ["-c", "umask 077\nprintf 'dsn = \"%s\"' \"$DSN\" > /tmp/dbhub.toml\nexec node /app/mcp/node_modules/@bytebase/dbhub/dist/index.js --transport stdio --config=/tmp/dbhub.toml\n"]),
    stdio("tool", "/usr/bin/env", ["node", "/app/browser-guard/mcp-shim.mjs", "--", "node", "/app/browser-guard/mcp-http-client.mjs", "--browserUrl", "http://127.0.0.1:8321"]),
  ]);
  assert.deepEqual(named(found), []);
});

test("an address inside a stdio command is judged like a url: a browser the install does not run is named", () => {
  const found = reach([stdio("other-browser", "node", ["/app/browser-guard/mcp-shim.mjs", "--", "node", "/app/browser-guard/mcp-http-client.mjs", "--browserUrl", "http://127.0.0.1:9394"])]);
  assert.deepEqual(named(found), ["other-browser"]);
  assert.match(found[0].reason, /127\.0\.0\.1:9394/);
  assert.doesNotMatch(found[0].reason, /path/, "the url's // is not read as a path");
});

test("a vendor's server is not judged, and an address of the box's own network that the install does not serve is", () => {
  const found = reach([
    http("linear", "https://mcp.linear.app/mcp"),
    http("lan", "http://192.168.1.20:9000/mcp"),
    http("tailnet", "http://box.tail1234.ts.net:9000/mcp"),
    http("compose-name", "http://hindsight:8888/mcp"),
    http("memory-bridge", "http://172.30.6.10:8888/mcp"),
    http("metadata", "http://host.docker.internal:8771/mcp"),
  ]);
  assert.deepEqual(named(found), ["lan", "tailnet", "compose-name", "metadata"]);
});
