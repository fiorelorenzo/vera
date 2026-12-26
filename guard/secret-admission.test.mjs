// admission is decided at the moment a call is forwarded, not when it arrives. A call can wait a long
// time between the two: the gate answers a mutating call only after the classification and, for a gated one,
// after the person. This runs a real shim against a fake browser server and a fake escalation service whose gate
// answers `evaluate_script` slowly, so the order is deterministic: the script arrives first and is forwarded last.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./free-port.fixture.mjs";

const SHIM = join(dirname(fileURLToPath(import.meta.url)), "mcp-shim.mjs");
const ORIGIN = "https://portal.client.example";
const REQUEST_ID = "11111111-2222-3333-4444-555555555555";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One tab. new_page replaces it under a new id; evaluate_script answers the shim's own page code and counts
// every script that is not the shim's (those are what the model sent).
const FAKE_BROWSER = `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
let id = 1;
// The debugging port the shim reads for which tabs exist: one tab, under the id the last new_page gave it.
createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(req.url === "/json/list" ? [{ type: "page", id: "P" + id, url: "${ORIGIN}/login", title: "T" }] : {}));
}).listen(Number(process.env.CDP_PORT), "127.0.0.1");
let modelScripts = 0;
const text = (t) => ({ content: [{ type: "text", text: t }] });
// The shim is this process's parent: when its pipe closes, so does the fake and its port.
createInterface({ input: process.stdin }).on("close", () => process.exit(0));
createInterface({ input: process.stdin }).on("line", async (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  const a = m.params?.arguments ?? {};
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "tools/list") return reply({ tools: [{ name: "evaluate_script", inputSchema: { type: "object", properties: {} } }] });
  if (m.params?.name === "new_page") { id += 1; return reply(text("## Pages\\n" + id + ": T (${ORIGIN}/login) [selected]")); }
  if (m.params?.name === "list_pages") return reply(text("## Pages\\n" + id + ": T (${ORIGIN}/login) [selected]"));
  if (m.params?.name === "evaluate_script") {
    const f = String(a.function);
    // The shim's look for a message being written, before it lets a script run; slow when a test needs a script to wait.
    if (f.includes("aria-readonly")) {
      await new Promise((r) => setTimeout(r, Number(process.env.PROBE_DELAY_MS)));
      return reply(text('\`\`\`json\\nfalse\\n\`\`\`'));
    }
    if (f.includes("HTMLInputElement") && f.includes("window.opener")) return reply(text('\`\`\`json\\n{"ok":true,"origin":"${ORIGIN}","title":"T","type":"password","connected":true,"editable":true}\\n\`\`\`'));
    if (f.includes("getRegistrations")) return reply(text('\`\`\`json\\n{"ok":true,"registered":0,"controlled":false}\\n\`\`\`'));
    if (f.includes("getOwnPropertySymbols")) return reply(text('\`\`\`json\\n{"found":0,"cleared":0}\\n\`\`\`'));
    // The shim's look at the page a call acted on, for a bot wall.
    if (f.includes("cf-turnstile")) return reply(text('\`\`\`json\\n{"title":"T","text":"","extras":""}\\n\`\`\`'));
    modelScripts += 1;
    writeFileSync(process.env.SCRIPT_COUNT_FILE, String(modelScripts));
    return reply(text('\`\`\`json\\n1\\n\`\`\`'));
  }
  if (m.params?.name === "navigate_page" && a.initScript) {
    modelScripts += 1;
    writeFileSync(process.env.SCRIPT_COUNT_FILE, String(modelScripts));
  }
  return reply(text("ok"));
});
`;

async function withStack(t, { probeDelayMs = 0 }, fn) {
  const cdpPort = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "vera-admission-"));
  const child = join(dir, "fake-browser.mjs");
  const counter = join(dir, "scripts.txt");
  writeFileSync(child, FAKE_BROWSER);
  writeFileSync(counter, "0");
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const send = (o) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(o));
      };
      if (req.url.endsWith("/policy")) return send({ classes: {}, risky: [] });
      if (req.url.endsWith("/secret/request")) return send({ ok: true, requestId: REQUEST_ID, status: "pending", profile: "acme" });
      if (req.url.endsWith("/secret/status")) return send({ ok: true, status: "pending", nonce: "0".repeat(32) });
      if (req.url.endsWith("/control")) return send({ allowed: true });
      if (req.url.endsWith("/outcome")) return send({ ok: true });
      if (req.url.endsWith("/browser-gate")) {
        return send({ gated: false, approved: true, decisionId: "dec-1" });
      }
      send({});
    });
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  const port = service.address().port;
  const shim = spawn(process.execPath, [SHIM, "--", process.execPath, child, "--browserUrl", `http://127.0.0.1:${cdpPort}`], {
    env: { ...process.env, BROWSER_GATE_URL: `http://127.0.0.1:${port}/browser-gate`, BROWSER_BROKER_URL: "http://127.0.0.1:1/ensure", BROWSER_BROKER_TIMEOUT_MS: "300", BROWSER_INITIATOR: "person", BROWSER_SECRET: "1", SCRIPT_COUNT_FILE: counter, CDP_PORT: String(cdpPort), PROBE_DELAY_MS: String(probeDelayMs) },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = new Map();
  let buf = "";
  shim.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      replies.set(msg.id, msg);
    }
  });
  t.after(() => {
    shim.kill();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let seq = 0;
  const start = (name, args) => {
    const id = ++seq;
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
    return (async () => {
      const until = Date.now() + 10_000;
      while (!replies.has(id)) {
        if (Date.now() > until) throw new Error(`no reply to ${name}`);
        await sleep(15);
      }
      return replies.get(id).result;
    })();
  };
  const text = (r) => r.content.map((c) => c.text).join("\n");
  const scriptsRun = () => Number(readFileSync(counter));
  for (const until = Date.now() + 10_000; ; await sleep(50)) {
    try {
      await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(500) });
      break;
    } catch {
      if (Date.now() > until) throw new Error("the fake browser never listened");
    }
  }
  await start("new_page", { url: `${ORIGIN}/login` }); // a tab this session opened
  return fn({ start, text, scriptsRun, send: (m) => shim.stdin.write(`${JSON.stringify(m)}\n`) });
}
import { readFileSync } from "node:fs";

test("a script still being checked when a request is made is refused when it would run, and never reaches the page", async (t) => {
  await withStack(t, { probeDelayMs: 700 }, async ({ start, text, scriptsRun }) => {
    // The script arrives first, passes every check there is at that moment, and waits for the look at its page.
    const script = start("evaluate_script", { function: "() => 1" });
    await sleep(150);
    const ask = await start("request_secret", { uid: "1_1", label: "Portal login", reason: "log in" });
    assert.equal(ask.isError, false, text(ask));
    assert.match(text(ask), new RegExp(`Request id: ${REQUEST_ID}`));
    const result = await script;
    assert.equal(result.isError, true, "the script, when it was let go, found a password request open");
    assert.match(text(result), /on every page/);
    assert.equal(scriptsRun(), 0, "no model script ran in the page");
  });
});

test("a script that reached the page before the request taints the session and the request is refused", async (t) => {
  await withStack(t, {}, async ({ start, text, scriptsRun }) => {
    const script = await start("evaluate_script", { function: "() => 1" });
    assert.ok(!script.isError);
    assert.equal(scriptsRun(), 1);
    const ask = await start("request_secret", { uid: "1_1", label: "Portal login", reason: "log in" });
    assert.equal(ask.isError, true);
    assert.match(text(ask), /script was run in this browser session/);
  });
});

test("a request that is refused leaves nothing open: a script runs afterwards, and the session is clean", async (t) => {
  await withStack(t, {}, async ({ start, text, scriptsRun }) => {
    const refused = await start("request_secret", { uid: "", label: "", reason: "" });
    assert.equal(refused.isError, true);
    const ran = await start("evaluate_script", { function: "() => 1" });
    assert.ok(!ran.isError, text(ran));
    assert.equal(scriptsRun(), 1);
  });
});
