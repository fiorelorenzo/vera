// A reading that cannot be had is given up in time, the answer says why, and the call after it works (`mcp-shim.mjs`,
// `page-recovery.mjs`). A real shim in front of a fake browser server that holds one call at a time, as the real one does,
// and a fake debugging port whose pages are stuck the ways Chrome's are.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { onLines } from "./lines.mjs";
import { startFakeProfile } from "./fake-profile.fixture.mjs";

const SHIM = join(dirname(fileURLToPath(import.meta.url)), "mcp-shim.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LIMIT_MS = 1200;
const TREE = 'uid=7_0 RootWebArea "Shop"\n  uid=7_1 button "Paga ora"';

// One call at a time. `until` names a file: the call is held until it exists, and then answered with the tree; `taken`
// names one written when the call arrives.
const FAKE_BROWSER = `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
let tail = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method !== "tools/call") return;
  const a = m.params.arguments ?? {};
  if (a.taken) writeFileSync(a.taken, "");
  tail = tail.then(async () => {
    while (a.until && !existsSync(a.until)) await new Promise((r) => setTimeout(r, 20));
    const text = a.until ? ${JSON.stringify(TREE)} : "answer to " + m.params.name;
    console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { isError: false, content: [{ type: "text", text }] } }));
  });
});
`;

async function boot(t, { stuck = {}, front = null, held = false, brokerMs = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "shim-unread-"));
  const until = join(dir, "freed");
  const profile = await startFakeProfile({ pages: [{ id: "PAGE0001", url: "https://shop.example.test/" }], stuck, front, onFree: () => writeFileSync(until, "") });
  const posts = [];
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      if (req.url.endsWith("/policy")) return void res.writeHead(404).end();
      posts.push({ url: req.url, body: body ? JSON.parse(body) : null });
      if (req.url === "/ensure") await sleep(brokerMs);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url.endsWith("/control") ? { allowed: !held, code: "handoff_open", reason: "held" } : { ok: true, approved: true }));
    });
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  const fake = join(dir, "fake-browser.mjs");
  writeFileSync(fake, FAKE_BROWSER);
  const base = `http://127.0.0.1:${service.address().port}`;
  const shim = spawn(process.execPath, [SHIM, "--", process.execPath, fake, "--browserUrl", profile.url], {
    env: { ...process.env, BROWSER_GATE_URL: `${base}/browser-gate`, BROWSER_BROKER_URL: `${base}/ensure`, BROWSER_READ_LIMIT_MS: String(LIMIT_MS), ...(front ? { BROWSER_TOKEN: front.token } : {}) },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = [];
  onLines(shim.stdout, (line) => replies.push({ msg: JSON.parse(line), at: Date.now() }));
  t.after(async () => {
    shim.kill();
    service.closeAllConnections();
    service.close();
    await profile.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let seq = 0;
  /** Sends a call; `answer()` waits for its reply. */
  const send = (name, args = {}) => {
    const id = ++seq;
    const sent = Date.now();
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
    return {
      id,
      async answer(waitMs = 15_000) {
        const found = () => replies.find((r) => r.msg.id === id);
        for (const end = Date.now() + waitMs; !found(); await sleep(10)) if (Date.now() > end) throw new Error(`no reply to ${name}`);
        const { msg, at } = found();
        return { isError: msg.result.isError === true, text: msg.result.content.map((c) => c.text).join("\n"), ms: at - sent };
      },
    };
  };
  return { send, profile, posts, replies, until, dir };
}

for (const [state, said, closes] of [["busy", /script never lets go.*new_page/s, true], ["dialog", /dialog.*reloaded/s, false], ["crashed", /had crashed/, false]]) {
  test(`a reading of a ${state} page is given up, says why, and the next call works`, { timeout: 60_000 }, async (t) => {
    const s = await boot(t, { stuck: { PAGE0001: state } });
    const read = await s.send("take_snapshot", { until: s.until }).answer();
    assert.equal(read.isError, true);
    assert.match(read.text, /`take_snapshot` was given up/);
    assert.match(read.text, said);
    assert.ok(read.ms >= LIMIT_MS && read.ms < 20_000, `answered after ${read.ms} ms`);
    assert.deepEqual(s.profile.closed, closes ? ["PAGE0001"] : []);
    const next = await s.send("list_pages").answer();
    assert.deepEqual({ isError: next.isError, text: next.text }, { isError: false, text: "answer to list_pages" });
  });
}

test("a tab behind a container's front is closed through its raw door, with the bearer", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { stuck: { PAGE0001: "busy" }, front: { token: `front-token-${"x".repeat(24)}` } });
  await s.send("take_snapshot", { until: s.until }).answer();
  assert.deepEqual(s.profile.closed, ["PAGE0001"]);
});

test("a late answer to a reading given up reaches nobody, and its labels still reach the gate", { timeout: 60_000 }, async (t) => {
  const s = await boot(t);
  const call = s.send("take_snapshot", { until: s.until });
  const read = await call.answer();
  assert.match(read.text, /every page does, so nothing was changed/);
  writeFileSync(s.until, "");
  const next = await s.send("list_pages").answer();
  assert.equal(next.text, "answer to list_pages");
  assert.equal(s.replies.filter((r) => r.msg.id === call.id).length, 1);
  assert.ok(!s.replies.some((r) => JSON.stringify(r.msg).includes("Paga ora")), "the late tree went to nobody");
  for (const end = Date.now() + 5000; !s.posts.some((p) => p.url.endsWith("/snapshot") && JSON.stringify(p.body).includes("Paga ora")); await sleep(10)) assert.ok(Date.now() < end, "the late labels were not posted");
});

test("a reading behind an action that is still running is given up, and the action is left alone", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { stuck: { PAGE0001: "busy" } });
  const taken = join(s.dir, "taken");
  const click = s.send("click", { uid: "1", until: s.until, taken });
  for (const end = Date.now() + 10_000; !existsSync(taken); await sleep(10)) assert.ok(Date.now() < end, "the click never reached the browser server");
  const read = await s.send("take_snapshot").answer();
  assert.match(read.text, /still busy with an earlier `click`/);
  assert.deepEqual(s.profile.closed, []);
  assert.equal(s.replies.filter((r) => r.msg.id === click.id).length, 0, "the action was not given up");
  writeFileSync(s.until, "");
  assert.equal((await click.answer()).isError, false);
});

test("nothing is reloaded or closed while a person holds the screen", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { stuck: { PAGE0001: "busy" }, held: true });
  const read = await s.send("take_snapshot", { until: s.until }).answer();
  assert.match(read.text, /a person holds the screen/);
  assert.deepEqual(s.profile.closed, []);
  assert.ok(!s.profile.methods().includes("Page.reload"));
});

test("a reading whose profile is still starting is given up and never sent", { timeout: 60_000 }, async (t) => {
  const s = await boot(t, { brokerMs: LIMIT_MS + 1000 });
  const read = await s.send("take_snapshot", { until: s.until }).answer();
  assert.match(read.text, /still starting/);
  await sleep(1500);
  writeFileSync(s.until, "");
  // Had the call been forwarded when the profile came up, it would be answered before this one.
  await s.send("list_pages").answer();
  assert.ok(!s.posts.some((p) => p.url.endsWith("/snapshot") && JSON.stringify(p.body).includes("Paga ora")));
});

test("wait_for waits as long as it says", { timeout: 60_000 }, async (t) => {
  const s = await boot(t);
  const call = s.send("wait_for", { text: ["x"], timeout: 2000, until: s.until });
  await sleep(LIMIT_MS + 800);
  writeFileSync(s.until, "");
  const read = await call.answer();
  assert.deepEqual({ isError: read.isError, hasTree: read.text.includes("Paga ora") }, { isError: false, hasTree: true });
  assert.ok(existsSync(s.until));
});
