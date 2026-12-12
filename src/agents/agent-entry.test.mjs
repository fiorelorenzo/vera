import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_CHANNELS } from "../shared/agent-sockets.mjs";
import { agentForwards, egressEnv, runAgentEntry } from "./agent-entry.mjs";

const dir = mkdtempSync(join(tmpdir(), "agent-entry-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("the forwards of an agent's container are the three channels, each its fixed loopback port to its socket in the directory it was given", () => {
  assert.deepEqual(agentForwards("/run/assistant/agent-sockets"), [
    { port: 8319, socketPath: "/run/assistant/agent-sockets/run.sock" },
    { port: 8333, socketPath: "/run/assistant/agent-sockets/memory.sock" },
    { port: 8335, socketPath: "/run/assistant/agent-sockets/relay.sock" },
  ]);
  assert.deepEqual(Object.keys(AGENT_CHANNELS), ["run", "memory", "relay"]);
});

test("the agent is started once its channels listen, reaches a service through its loopback port, and its exit code is the container's", async () => {
  const socket = join(dir, "run.sock");
  const service = createServer((req, res) => res.end(`the run channel saw ${req.method} ${req.url}`));
  await new Promise((resolve) => service.listen(socket, resolve));
  const out = join(dir, "agent-out.txt");
  // The "agent": asks its own loopback for the run channel and writes what it was told, then ends with a code of its own.
  // The forward listens on port 0 and the agent is told the port it got (LOR-966): a port probed first could be taken before it is used.
  const script = (port) => `fetch("http://127.0.0.1:${port}/worker/x").then((r) => r.text()).then((t) => { require("node:fs").writeFileSync(${JSON.stringify(out)}, t); process.exit(7); }, (e) => { require("node:fs").writeFileSync(${JSON.stringify(out)}, "ERR " + e.cause?.code); process.exit(8); });`;
  try {
    const code = await runAgentEntry({ command: process.execPath, args: ([port]) => ["-e", script(port)], forwards: [{ port: 0, socketPath: socket }] });
    assert.equal(code, 7);
    assert.equal(readFileSync(out, "utf8"), "the run channel saw GET /worker/x");
  } finally {
    service.close();
    service.closeAllConnections();
  }
});

test("a channel whose socket is not there is a refused connection for the agent, at once, not a wait; and a command that cannot start ends the run with 127", async () => {
  const out = join(dir, "missing-out.txt");
  const script = (port) => `const t = Date.now(); fetch("http://127.0.0.1:${port}/").then(() => process.exit(1), (e) => { require("node:fs").writeFileSync(${JSON.stringify(out)}, String(Date.now() - t < 2000)); process.exit(0); });`;
  const said = [];
  const code = await runAgentEntry({ command: process.execPath, args: ([port]) => ["-e", script(port)], forwards: [{ port: 0, socketPath: join(dir, "absent.sock") }], stderr: { write: (s) => said.push(s) } });
  assert.equal(code, 0);
  assert.equal(readFileSync(out, "utf8"), "true");
  assert.match(said.join(""), /absent\.sock: no such socket/);
  const errors = [];
  assert.equal(await runAgentEntry({ command: join(dir, "no-such-agent"), args: [], forwards: [], stderr: { write: (s) => errors.push(s) } }), 127);
  assert.match(errors.join(""), /could not start/);
});

// LOR-1170: what an agent is told when the run has an egress proxy.

test("without an egress proxy the agent is given nothing more", async () => {
  assert.deepEqual(await egressEnv({ env: {} }), {});
});

test("with one, the agent is told the proxy under both spellings, to keep the loopback for itself, and which certificate to trust besides the system's", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "egress-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const system = join(dir, "system.pem");
  writeFileSync(system, "SYSTEM-CERTS\n");
  const proxy = `http://run:${"a".repeat(48)}@assistant-agent-t--lor-1-abc123--egress:3128`;
  const asked = [];
  const extra = await egressEnv({ env: { ASSISTANT_EGRESS_PROXY: proxy }, dir: join(dir, "egress"), system, get: async (url) => (asked.push(url), { status: 200, body: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n" }) });
  assert.deepEqual(asked, ["http://assistant-agent-t--lor-1-abc123--egress:3128/ca.pem"], "the certificate is asked of the proxy directly, with no token and not through the proxy");
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) assert.equal(extra[name], proxy);
  assert.equal(extra.NO_PROXY, "127.0.0.1,localhost,::1", "the run's own forwards are on the loopback");
  const ca = join(dir, "egress", "ca.pem");
  const bundle = join(dir, "egress", "bundle.pem");
  assert.equal(extra.NODE_EXTRA_CA_CERTS, ca);
  for (const name of ["SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "GIT_SSL_CAINFO", "AWS_CA_BUNDLE"]) assert.equal(extra[name], bundle);
  assert.match(readFileSync(bundle, "utf8"), /^SYSTEM-CERTS\n-----BEGIN CERTIFICATE-----/, "the bundle is the system's certificates and the run's authority, so a host that is only tunnelled still verifies");
  assert.match(readFileSync(ca, "utf8"), /^-----BEGIN CERTIFICATE-----/);
});

test("a proxy with no authority (the run holds no injected key) gives the proxy and no certificate; one that never answers is an error, not an agent with no way out", async () => {
  const proxy = `http://run:${"b".repeat(48)}@x--egress:3128`;
  const none = await egressEnv({ env: { ASSISTANT_EGRESS_PROXY: proxy }, get: async () => ({ status: 404, body: "" }) });
  assert.equal(none.HTTPS_PROXY, proxy);
  assert.equal(none.NODE_EXTRA_CA_CERTS, undefined);
  await assert.rejects(egressEnv({ env: { ASSISTANT_EGRESS_PROXY: proxy }, waitMs: 60, pollMs: 10, get: async () => { throw new Error("ECONNREFUSED"); } }), /did not answer/);
  await assert.rejects(egressEnv({ env: { ASSISTANT_EGRESS_PROXY: proxy }, get: async () => ({ status: 200, body: "<html>" }) }), /answered 200 for its certificate/);
});

test("the entry starts the agent with those variables and its own forwards, and does not start it when the proxy never answers", async () => {
  const started = [];
  const spawnFn = (command, args, options) => { started.push({ command, options }); const child = new EventEmitter(); setImmediate(() => child.emit("exit", 0, null)); child.kill = () => {}; return child; };
  const code = await runAgentEntry({ command: "agent", args: [], forwards: [], env: { ASSISTANT_EGRESS_PROXY: "http://run:x@p--egress:3128", KEEP: "1" }, egress: async () => ({ HTTPS_PROXY: "http://p" }), spawnFn, stderr: { write() {} } });
  assert.equal(code, 0);
  assert.equal(started[0].options.env.HTTPS_PROXY, "http://p");
  assert.equal(started[0].options.env.KEEP, "1");
  const never = await runAgentEntry({ command: "agent", args: [], forwards: [], env: {}, egress: async () => { throw new Error("the run's egress proxy at p did not answer (x)"); }, spawnFn, stderr: { write() {} } });
  assert.equal(never, 125);
  assert.equal(started.length, 1, "no agent was started without its way out");
});
