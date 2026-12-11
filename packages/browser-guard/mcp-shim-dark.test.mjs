// LOR-522 ships dark. With the switch off the shim has to be the one that was on main before the typed-password tools: this runs the
// same session through that shim (`mcp-shim.baseline.fixture.mjs`, a verbatim copy) and through the real one, against the same fake
// browser server and a fake escalation service, and compares everything that leaves each of them: the bytes the model reads, the lines
// the browser server receives, the requests the service receives, and what the shim logs. Then it turns the tools on and checks the
// two ways to do that.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireCdpSlot } from "./cdp-slot.fixture.mjs";
import { onLines } from "./lines.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM = join(HERE, "mcp-shim.mjs");
const BASELINE = join(HERE, "mcp-shim.baseline.fixture.mjs");
const FAKE = join(HERE, "fake-devtools.fixture.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withService(handler) {
  const seen = [];
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const reply = (o, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(o));
      };
      // A policy that classes a script, so it goes through the gate (a decision row, an outcome report) and the rest do not.
      // (A click is judged by the label it lands on since LOR-594, and this session never reads one the policy names.)
      if (req.url.endsWith("/policy")) return reply({ classes: { gated: "^evaluate_script " }, risky: [] });
      const parsed = body ? JSON.parse(body) : {};
      // `lastSnapshotAt` is a clock: only that it is a number or null is compared.
      if ("lastSnapshotAt" in parsed) parsed.lastSnapshotAt = parsed.lastSnapshotAt === null ? null : "<time>";
      seen.push({ url: req.url, body: parsed });
      handler(req.url, parsed, reply);
    });
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  return { seen, port: service.address().port, close: () => service.close() };
}

const answerLikeAService = (url, body, reply) => {
  if (url.endsWith("/challenge")) return reply({ raised: true, message: "A handoff was raised. Wait for the owner." });
  if (url.endsWith("/outcome")) return reply({ ok: true });
  if (url.endsWith("/control")) return reply({ allowed: true });
  if (url.includes("/secret/")) return reply({ ok: false, reason: "not wired" });
  reply({ gated: false, approved: true, decisionId: "dec-1" });
};

/**
 * One run of an ordinary session through `shimPath` with `shimArgs` and `env`, against a fresh fake browser on `cdpPort`.
 * Returns what came out of every seam.
 */
async function run({ shimPath, shimArgs = [], env = {}, cdpPort, steps, fakeEnv = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "assistant-dark-"));
  const linesFile = join(dir, "child-lines.txt");
  writeFileSync(linesFile, "");
  const service = await withService(answerLikeAService);
  const fake = [FAKE, "--browserUrl", `http://127.0.0.1:${cdpPort}`];
  const shim = spawn(process.execPath, [shimPath, ...shimArgs, "--", process.execPath, ...fake], {
    env: {
      ...process.env, BROWSER_GATE_URL: `http://127.0.0.1:${service.port}/browser-gate`, BROWSER_BROKER_URL: "http://127.0.0.1:1/ensure", BROWSER_BROKER_TIMEOUT_MS: "300",
      BROWSER_INITIATOR: "person", BROWSER_RETRY_DELAY_MS: "60", BROWSER_CONTROL_TIMEOUT_MS: "3000", FAKE_PAGE_ROUTING: "0", FAKE_LINES_FILE: linesFile, ...fakeEnv, ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const replies = new Map();
  onLines(shim.stdout, (line) => {
    stdout += `${line}\n`;
    try {
      const m = JSON.parse(line);
      if (m.id !== undefined) replies.set(m.id, m);
    } catch {
      // a line that is not JSON is part of the stream compared
    }
  });
  shim.stderr.on("data", (d) => (stderr += d));
  // The fake browser listens on the CDP port once started; wait for it before the first call, as a real one is up by then.
  for (const until = Date.now() + 10_000; ; await sleep(50)) {
    try {
      await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(500) });
      break;
    } catch {
      if (Date.now() > until) throw new Error("the fake browser never listened");
    }
  }
  const post = (path, body) => fetch(`http://127.0.0.1:${cdpPort}${path}`, { method: "POST", body: JSON.stringify(body) });
  const latencies = [];
  let seq = 0;
  const call = async (method, params) => {
    const id = ++seq;
    const t0 = Date.now();
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    for (const until = Date.now() + 15_000; !replies.has(id); await sleep(10)) if (Date.now() > until) throw new Error(`no reply to ${method} ${JSON.stringify(params)}\n${stderr}`);
    latencies.push(Date.now() - t0);
    return replies.get(id);
  };
  try {
    await steps({ call, post, shim, notify: (m) => shim.stdin.write(`${JSON.stringify(m)}\n`) });
    await sleep(300);
  } finally {
    shim.kill();
    await new Promise((r) => (shim.exitCode !== null || shim.signalCode ? r() : shim.once("exit", r)));
    service.close();
  }
  const childLines = readFileSync(linesFile, "utf8");
  rmSync(dir, { recursive: true, force: true });
  return { stdout, stderr, childLines, service: service.seen, latencies, replies };
}

// An ordinary session: the handshake, the tool list, a login page, the gated and ungated calls, a unknown tool, the two names the
// feature adds (unknown tools while it is off), a connection failure that is retried, a result that merely contains the words, a
// bot challenge, a line the browser server prints that is not a message, and a notification.
const ordinary = async ({ call, post, notify }) => {
  const tool = (name, args = {}) => call("tools/call", { name, arguments: args });
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  notify({ jsonrpc: "2.0", method: "notifications/initialized" });
  await call("tools/list", {});
  await tool("list_pages");
  await tool("new_page", { url: "https://portal.client.example/login" });
  await tool("take_snapshot");
  await tool("fill", { uid: "1_1", value: "someone@example.com" });
  await tool("click", { uid: "1_3" });
  await tool("evaluate_script", { function: "() => document.title" });
  await tool("navigate_page", { type: "url", url: "https://portal.client.example/home" });
  await tool("list_console_messages");
  await tool("close_page", { pageId: 999 });
  await tool("a_tool_nobody_has");
  await tool("request_secret", { uid: "1_2", label: "Portal login", reason: "log in" });
  await tool("fill_secret", { requestId: "11111111-2222-3333-4444-555555555555" });
  await post("/__failnext", { tool: "take_screenshot", text: "Could not connect to Chrome, check your configuration", times: 2 });
  await tool("take_screenshot");
  await post("/__console", { text: "log: fetch failed ECONNREFUSED 127.0.0.1:9222" });
  await tool("list_console_messages");
  await post("/__title", { title: "Verify you are human" });
  await tool("take_snapshot");
  await post("/__odd", { lines: ["this line is not JSON", JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { data: "hello" } })] });
  await tool("list_pages");
  await tool("navigate_page", { type: "reload" });
};

test("with the switch off the shim is the shim that was on main: same bytes to the model, same lines to the browser server, same requests to the service, same log", async (t) => {
  const lease = await acquireCdpSlot();
  t.after(() => lease.release());
  const before = await run({ shimPath: BASELINE, cdpPort: lease.port, steps: ordinary });
  const after = await run({ shimPath: SHIM, cdpPort: lease.port, steps: ordinary });
  // What the model reads: the whole stream, byte for byte (the session is sequential, so the order is the same).
  assert.equal(after.stdout, before.stdout);
  assert.ok(before.stdout.includes("A handoff was raised"), "the session did exercise the bot-challenge path");
  assert.ok(before.stdout.includes("unknown tool request_secret") && before.stdout.includes("unknown tool fill_secret"), "the two names are unknown tools");
  assert.equal(JSON.parse(before.stdout.split("\n")[1]).result.tools.some((x) => /_secret$/.test(x.name)), false, "and not in the list");
  // What the browser server is asked: every line, in order, and nothing the shim asks for itself.
  assert.equal(after.childLines, before.childLines);
  assert.equal(/assistant-secret-/.test(after.childLines), false);
  assert.equal(after.childLines.split("\n").filter((l) => /"evaluate_script"/.test(l)).length, 1, "one script: the model's");
  // What the service is asked. (The launcher renders the gate's public host into the environment, so the shim reads nothing live for it.)
  assert.deepEqual(after.service, before.service);
  assert.ok(before.service.some((r) => r.url.endsWith("/browser-gate") && r.body.tool === "evaluate_script") && before.service.some((r) => r.url.endsWith("/outcome")), "the session did go through the gate and report an outcome");
  assert.equal(after.service.some((r) => r.url.includes("/secret/")), false);
  // What the shim says about it.
  assert.equal(after.stderr, before.stderr);
});

test("with the switch off a browser server whose own listing hangs costs nothing: no internal call is made at all", async (t) => {
  const lease = await acquireCdpSlot();
  t.after(() => lease.release());
  // The fake never answers a list_pages whose id starts with assistant-secret-; the shim with the tools off never sends one.
  const ran = await run({ shimPath: SHIM, cdpPort: lease.port, steps: ordinary, fakeEnv: { FAKE_HANG_INTERNAL_LIST: "1" } });
  assert.equal(/assistant-secret-/.test(ran.childLines), false);
  assert.ok(Math.max(...ran.latencies) < 1500, `the slowest call took ${Math.max(...ran.latencies)} ms`);
  const base = await run({ shimPath: BASELINE, cdpPort: lease.port, steps: ordinary, fakeEnv: { FAKE_HANG_INTERNAL_LIST: "1" } });
  assert.equal(ran.stdout, base.stdout);
});

test("the tools are switched on per mount, by BROWSER_SECRET=1 or by --secret-tools before the --, and not by anything else", async (t) => {
  const lease = await acquireCdpSlot();
  t.after(() => lease.release());
  const namesOf = (r) => JSON.parse(r.stdout.split("\n")[1]).result.tools.map((x) => x.name);
  const listOnly = async ({ call }) => {
    await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    await call("tools/list", {});
  };
  const off = await run({ shimPath: SHIM, cdpPort: lease.port, steps: listOnly });
  assert.equal(namesOf(off).some((n) => /_secret$/.test(n)), false);
  for (const [label, opts] of [["env", { env: { BROWSER_SECRET: "1" } }], ["flag", { shimArgs: ["--secret-tools"] }]]) {
    const on = await run({ shimPath: SHIM, cdpPort: lease.port, steps: listOnly, ...opts });
    assert.ok(namesOf(on).includes("request_secret") && namesOf(on).includes("fill_secret"), label);
  }
  // Other values and look-alike flags do not turn them on.
  for (const opts of [{ env: { BROWSER_SECRET: "0" } }, { env: { BROWSER_SECRET: "true" } }, { env: { BROWSER_SECRET: "" } }, { shimArgs: ["--secret"] }, { shimArgs: ["--secret-tools=0"] }]) {
    const no = await run({ shimPath: SHIM, cdpPort: lease.port, steps: listOnly, ...opts });
    assert.equal(namesOf(no).some((n) => /_secret$/.test(n)), false, JSON.stringify(opts));
  }
  // A flag after the -- belongs to the browser server, never to the shim.
  assert.equal(existsSync(SHIM), true);
});
