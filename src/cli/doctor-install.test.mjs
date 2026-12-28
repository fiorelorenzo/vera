// What `veractl doctor` says about the servers of a standalone install: it fails, with the server's name, when one names a port or a path of the
// box underneath; and a hosted Google account is proved by the process answering, not by the head's credential.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInstallServers, checkServer } from "./lib/doctor.mjs";
import { composeTenant } from "../install/fixture.mjs";

const server = (name, transport, extra = {}) => ({ name, transport, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: name, ...extra });
const withServers = (servers, answers = { features: "standard" }) => composeTenant(answers, (t) => t.servers.push(...servers));

// The owner's old shape, as a tenant on a box: three Google accounts on host ports, a database connector in the data volume, a browser on a host profile.
const oldShape = () => [
  server("gws-personal", { kind: "streamable-http", url: "http://127.0.0.1:8771/mcp" }),
  server("gws-seaview", { kind: "streamable-http", url: "http://127.0.0.1:8772/mcp" }),
  server("dbhub-staging", { kind: "stdio", command: "sh", args: ["-c", "exec node /app/data/mcp/node_modules/@bytebase/dbhub/dist/index.js --transport stdio"] }),
  server("notes", { kind: "stdio", command: "node", args: ["/home/user/.config/agents-mcp/notes.mjs"] }),
];

test("a compose install whose servers name the box fails once per server, each named with what it names", () => {
  const rows = checkInstallServers(withServers(oldShape()));
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["gws-personal", "fail"], ["gws-seaview", "fail"], ["dbhub-staging", "fail"], ["notes", "fail"]]);
  assert.match(rows[0].reason, /8771/);
  assert.match(rows[2].reason, /\/app\/data\/mcp/);
  assert.match(rows[3].reason, /\/home\/user\/\.config\/agents-mcp\/notes\.mjs/);
});

test("the same servers moved into the install pass as one row that says so", () => {
  const moved = [
    server("gws-personal", { kind: "streamable-http", url: "http://127.0.0.1:8771/mcp" }, { hosted: { kind: "google-workspace", clientFile: "google-oauth-personal.pat" } }),
    server("dbhub-staging", { kind: "stdio", command: "sh", args: ["-c", "exec node /app/mcp/node_modules/@bytebase/dbhub/dist/index.js --transport stdio"] }),
  ];
  const rows = checkInstallServers(withServers(moved));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "pass");
  assert.match(rows[0].reason, /none of the \d+ servers/);
});

test("a hosted Google account passes when its process answers tools/list, and fails naming the server when it does not", async (t) => {
  const listener = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const message = body ? JSON.parse(body) : {};
      res.setHeader("content-type", "application/json");
      res.setHeader("mcp-session-id", "s1");
      if (message.method === "initialize") res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "stub", version: "0" } } }));
      else if (message.method === "tools/list") res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "search_gmail_messages" }, { name: "get_events" }] } }));
      else res.end("{}");
    });
  });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => listener.close());
  const { port } = listener.address();
  const hosted = (url) => server("gws-personal", { kind: "streamable-http", url }, { hosted: { kind: "google-workspace", clientFile: "g.pat" } });
  const tenant = composeTenant({ features: "minimal" });
  const up = await checkServer({ server: hosted(`http://127.0.0.1:${port}/mcp`), tenant, clientsDir: "/nonexistent", compose: "/x" });
  assert.equal(up.status, "pass");
  assert.match(up.reason, /2 tools/);
  const down = await checkServer({ server: hosted("http://127.0.0.1:1/mcp"), tenant, clientsDir: "/nonexistent", compose: "/x" });
  assert.equal(down.status, "fail");
  assert.equal(down.name, "gws-personal");
});

test("doctor names the sandbox image that runs: the override, else the release's digest (the Chrome variant when asked for)", async () => {
  const { checkSandboxImage } = await import("./lib/doctor.mjs");
  const record = { version: "1.4.0", images: { sandbox: `ghcr.io/o/vera-sandbox@sha256:${"a".repeat(64)}`, "sandbox-chrome": `ghcr.io/o/vera-sandbox-chrome@sha256:${"b".repeat(64)}` } };
  assert.match(checkSandboxImage({ sandbox: { chrome: false } }, record).reason, new RegExp(`vera-sandbox@sha256:${"a".repeat(64)} \\(release 1\\.4\\.0\\)`));
  assert.match(checkSandboxImage({ sandbox: { chrome: true } }, record).reason, /vera-sandbox-chrome@sha256:b{64}/);
  const own = checkSandboxImage({ sandbox: { image: "mine/box:1", chrome: true } }, record);
  assert.equal(own.status, "pass");
  assert.match(own.reason, /mine\/box:1.*override.*not pinned by digest/);
  const none = checkSandboxImage({ sandbox: { chrome: false } }, { version: "1.0.0", images: {} });
  assert.equal(none.status, "skipped");
  assert.match(none.reason, /names no sandbox image/);
  // An installation from `docker load`ed images has no release naming one: the loaded image is what runs, and it has no Chrome variant.
  const loaded = checkSandboxImage({ sandbox: { chrome: false } }, { images: {} }, "vera-sandbox:1.4.0");
  assert.equal(loaded.status, "pass");
  assert.match(loaded.reason, /^vera-sandbox:1\.4\.0 \(loaded/);
  assert.equal(checkSandboxImage({ sandbox: { chrome: true } }, { images: {} }, "vera-sandbox:1.4.0").status, "skipped");
});

test("doctor warns when the head refused a query that named no owner, and not for one it only reported", async () => {
  const { checkOwnerRefusals } = await import("./lib/doctor.mjs");
  const data = mkdtempSync(join(tmpdir(), "doctor-owner-"));
  try {
    mkdirSync(join(data, "logs"));
    const report = (line) => writeFileSync(join(data, "logs", "owner-report.jsonl"), `${line}\n`);
    assert.equal(checkOwnerRefusals(data).status, "skipped");
    report('{"collection":"messages","place":"a.js:1"}');
    assert.equal(checkOwnerRefusals(data).status, "pass");
    report('{"collection":"messages","place":"a.js:1","refused":true}');
    assert.equal(checkOwnerRefusals(data).status, "warn");
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("doctor warns when the workspace server gives up on a call before a run may end", async () => {
  const { checkWorkspaceRunTimeout } = await import("./lib/doctor.mjs");
  const tenant = (timeout, seconds = 300) => ({ features: { workspace: true }, workspace: { jobs: { timeoutSeconds: seconds } }, servers: [{ name: "workspace", timeout }] });
  assert.equal(checkWorkspaceRunTimeout(tenant(360000)).status, "pass");
  assert.equal(checkWorkspaceRunTimeout(tenant(330000)).status, "pass", "the limit and the margin of 30s");
  const short = checkWorkspaceRunTimeout(tenant(60000));
  assert.equal(short.status, "warn");
  assert.match(short.reason, /at least 330000/);
  assert.equal(checkWorkspaceRunTimeout(tenant(360000, 1800)).status, "warn", "an administrator who raised the limit raises the server's timeout too");
  assert.equal(checkWorkspaceRunTimeout({ features: { workspace: false }, servers: [] }).status, "skipped");
});
