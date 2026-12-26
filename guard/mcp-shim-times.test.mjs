// How long each phase of a call took (`call-times.mjs`): a real shim in front of a fake browser server that takes a known time
// and runs one call at a time, as the real one does, and a fake service whose answers take a known time. What is asserted
// is what reaches the service once a call is answered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { onLines } from "./lines.mjs";
import { toolName } from "./call-times.mjs";

const SHIM = join(dirname(fileURLToPath(import.meta.url)), "mcp-shim.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The fake service's delays, by route: the broker's profile start, the handoff check, the gate, the labels.
const DELAY = { "/ensure": 200, "/browser-gate/control": 150, "/browser-gate": 250, "/browser-gate/snapshot": 120 };
const TREE = 'uid=1_0 RootWebArea "Shop"\n  uid=1_1 button "Open menu"\n  uid=1_2 textbox "Search"';

// Answers a `tools/call` after `delayMs` (its own argument; `SHIM_DELAY_MS` for the shim's own calls), one call at a time.
const FAKE_BROWSER = `
import { createInterface } from "node:readline";
let tail = Promise.resolve();
const refused = new Set();
createInterface({ input: process.stdin }).on("close", () => process.exit(0)).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method !== "tools/call") return;
  const a = m.params.arguments ?? {};
  const own = String(m.id).startsWith("vera-secret-");
  tail = tail.then(async () => {
    await new Promise((r) => setTimeout(r, own ? 100 : a.delayMs ?? 0));
    const unreachable = a.unreachableOnce && !refused.has(m.id) && refused.add(m.id);
    const text = unreachable ? "Could not connect to Chrome" : m.params.name === "take_snapshot" ? ${JSON.stringify(TREE)} : "ok";
    console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { isError: Boolean(unreachable) || a.fail === true, content: [{ type: "text", text }] } }));
  });
});
`;

async function boot(t, { approved = true, env = {} } = {}) {
  const records = [];
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      if (req.url.endsWith("/policy")) return void res.writeHead(404).end();
      if (req.url.endsWith("/times")) records.push(JSON.parse(body));
      await sleep(DELAY[req.url] ?? 0);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/browser-gate" ? { approved, gated: !approved, class: "purchase", reason: "asked" } : { ok: true, allowed: true }));
    });
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  const cdp = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  await new Promise((r) => cdp.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "shim-times-"));
  const fake = join(dir, "fake-browser.mjs");
  writeFileSync(fake, FAKE_BROWSER);
  const base = `http://127.0.0.1:${service.address().port}`;
  const shim = spawn(process.execPath, [SHIM, "--", process.execPath, fake, "--browserUrl", `http://127.0.0.1:${cdp.address().port}`], {
    env: { ...process.env, BROWSER_GATE_URL: `${base}/browser-gate`, BROWSER_BROKER_URL: `${base}/ensure`, BROWSER_INITIATOR: "person", ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = new Map();
  onLines(shim.stdout, (line) => {
    const msg = JSON.parse(line);
    replies.set(msg.id, { msg, at: performance.now() });
  });
  t.after(() => {
    shim.kill();
    service.closeAllConnections();
    service.close();
    cdp.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const send = (message) => shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let seq = 0;
  /** Sends a call and answers, when its reply is in, with the milliseconds it took here and the record the shim posted for it. */
  const call = async (name, args = {}) => {
    const id = ++seq;
    const before = records.length;
    const sent = performance.now();
    send({ id, method: "tools/call", params: { name, arguments: args, _meta: { "librechat/conversationId": "conv-secret" } } });
    for (const until = Date.now() + 15_000; !replies.has(id); await sleep(5)) if (Date.now() > until) throw new Error(`no reply to ${name}`);
    const clientMs = replies.get(id).at - sent;
    const posted = () => records.slice(before).find((r) => r.tool === toolName(name));
    for (const until = Date.now() + 5000; !posted(); await sleep(5)) if (Date.now() > until) throw new Error(`no time posted for ${name}`);
    return { clientMs, record: posted(), result: replies.get(id).msg.result };
  };
  // The first call waits for the shim's own start, which is no part of any phase.
  await call("list_pages");
  records.length = 0;
  return { call, send, records, replies };
}

const sum = (phases) => Object.values(phases).reduce((a, b) => a + b, 0);
/** A phase took the delay it was given: never less, and not so much more that another's time leaked into it. */
const took = (record, phase, delay) => {
  const ms = record.phases[phase] ?? 0;
  assert.ok(ms >= delay - 5 && ms < delay + 200, `${record.tool} ${phase} took ${ms} ms of a ${delay} ms delay: ${JSON.stringify(record)}`);
};

test("the phases of a call add up to the whole, within 5%, and each holds the time that was spent in it", async (t) => {
  const s = await boot(t);
  const read = await s.call("take_snapshot", { delayMs: 300 });
  const click = await s.call("click", { uid: "1_1", delayMs: 400 });
  for (const { clientMs, record } of [click, read]) {
    assert.ok(Math.abs(sum(record.phases) - record.ms) <= record.ms * 0.05, JSON.stringify(record));
    assert.ok(Math.abs(record.ms - clientMs) <= clientMs * 0.05, `recorded ${record.ms} ms of ${Math.round(clientMs)} ms`);
    assert.equal(record.result, "ok");
  }
  took(click.record, "wait", DELAY["/ensure"] + DELAY["/browser-gate/control"]);
  took(click.record, "gate", DELAY["/browser-gate"]);
  took(click.record, "browser", 400);
  took(read.record, "wait", DELAY["/ensure"]);
  took(read.record, "browser", 300);
  took(read.record, "labels", DELAY["/browser-gate/snapshot"]);
  assert.equal(read.record.phases.gate, undefined);
});

test("a call behind another in the browser server has that wait apart from its own time", async (t) => {
  const s = await boot(t);
  const slow = s.call("list_pages", { delayMs: 600 });
  await sleep(50);
  const quick = await s.call("list_console_messages", { delayMs: 100 });
  await slow;
  const record = s.records.find((r) => r.tool === "list_console_messages");
  assert.ok(record.phases.queue > 400, JSON.stringify(record));
  took(record, "browser", 100);
  assert.equal(quick.result.isError, false);
});

test("the wait before a retry is not the browser server's time", async (t) => {
  const s = await boot(t, { env: { BROWSER_RETRY_DELAY_MS: "400" } });
  const { record } = await s.call("list_pages", { unreachableOnce: true, delayMs: 50 });
  assert.equal(record.result, "ok");
  took(record, "wait", DELAY["/ensure"] + 400);
  took(record, "browser", 100);
});

test("a call of the shim's own that waits behind another is queue, not the phase that asked for it", async (t) => {
  const s = await boot(t);
  await s.call("take_snapshot");
  const slow = s.call("list_console_messages", { delayMs: 800 });
  await sleep(100);
  // The element was never seen, so the gate takes a snapshot of its own (100 ms), which waits behind the slow call.
  const { record } = await s.call("click", { uid: "9_9" });
  await slow;
  assert.equal(record.result, "refused");
  assert.ok(record.phases.queue > 300, JSON.stringify(record));
  assert.ok(record.phases.gate < 500, JSON.stringify(record));
});

test("a record holds no address, text, uid, conversation or argument, and says how the call ended", async (t) => {
  const s = await boot(t, { approved: false });
  await s.call("navigate_page", { url: "https://example.test/reset/TOKEN-4242?q=private", delayMs: 10 });
  // Nothing was read yet, so the gate has no label for the element and asks about it as it is.
  const refused = await s.call("fill", { uid: "1_2", value: "typed by hand" });
  assert.equal(refused.result.isError, true);
  assert.equal(refused.record.result, "refused");
  assert.equal(refused.record.phases.browser, undefined, "a refused call never reached the browser server");
  assert.equal((await s.call("list_pages", { fail: true })).record.result, "failed");
  assert.equal((await s.call("typed by hand", {})).record.tool, "other");
  for (const record of s.records) {
    assert.deepEqual(Object.keys(record).sort(), ["ms", "phases", "result", "tool"]);
    assert.doesNotMatch(JSON.stringify(record), /example|TOKEN|private|typed|1_2|conv-secret/);
  }
});

test("a call the client gives up on has its time written then, and once", async (t) => {
  const s = await boot(t);
  s.send({ id: 99, method: "tools/call", params: { name: "list_pages", arguments: { delayMs: 900 } } });
  await sleep(500);
  s.send({ method: "notifications/cancelled", params: { requestId: 99 } });
  for (const until = Date.now() + 5000; s.records.length === 0; await sleep(10)) assert.ok(Date.now() < until, "no time posted");
  assert.equal(s.records[0].result, "failed");
  assert.ok(s.records[0].ms < 900);
  await sleep(700);
  assert.equal(s.records.length, 1);
});
