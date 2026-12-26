// The guard against a real headless Chrome and the real chrome-devtools-mcp: which page a bot wall is read on, what a
// script may do, an element looked up before it is judged, the tabs a turn opens, and a page that cannot be read. The
// escalation service and the broker are fakes that record what they are told. Skipped, with the reason, where a developer's machine has no Chrome or
// no chrome-devtools-mcp (`CHROME_BIN`, `CHROME_DEVTOOLS_MCP`); it fails in CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { onLines } from "./lines.mjs";
import { browserPolicy } from "../src/services/escalation/browser-gate.mjs";
import { needs } from "../deploy/test-sandbox/prerequisites.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM = join(HERE, "mcp-shim.mjs");
const which = (bin) => {
  try {
    return execFileSync("which", [bin], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
};
const CHROME = process.env.CHROME_BIN || which("google-chrome") || which("chromium") || which("chromium-browser");
const BUNDLED = join(HERE, "../deploy/browser-container/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js");
const DEVTOOLS = process.env.CHROME_DEVTOOLS_MCP || (existsSync(BUNDLED) ? BUNDLED : null);
const SKIP = needs("a Chrome (CHROME_BIN, or google-chrome or chromium on PATH)", Boolean(CHROME)) || needs("chrome-devtools-mcp (CHROME_DEVTOOLS_MCP, or `npm ci` in deploy/browser-container)", Boolean(DEVTOOLS));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGES = {
  "/shop": '<title>Shop</title><main><h1>Catalogue</h1><p>Three shoes, two bags.</p><button id="m" onclick="document.body.dataset.menu=1">Open menu</button></main>',
  "/wall": "<title>Just a moment...</title><h1>Verify you are human</h1><p>Checking your browser before you continue.</p>",
  "/checkout": '<title>Checkout</title><form action="/paid" method="post"><p>Total 12,00 EUR</p><button>Paga ora</button></form>',
  "/comment": '<title>Comment</title><textarea></textarea><script>document.querySelector("textarea").value = "half a message";</script>',
  // What only the page shows: an account, a mail editor in a frame, and a form that is neither.
  "/area": "<title>Area clienti</title><h1>Il tuo conto</h1><p>Saldo disponibile</p><p>€ 1.234,56</p>",
  "/iban": "<title>Profile</title><p>IBAN: IT60 X054 2811 1010 0000 0123 456</p>",
  "/webmail": '<title>Inbox</title><iframe src="/editor"></iframe>',
  "/editor": '<title>Editor</title><input name="subject"><div contenteditable="true"></div>',
  "/signup": '<title>Join</title><input name="email"><textarea name="about"></textarea><textarea readonly>Terms, a long balance of 12 clauses.</textarea>',
  // Its main thread is taken for good a moment after it loads.
  "/spin": "<title>Spin</title><h1>Spin</h1><script>setTimeout(() => { for (;;) {} }, 800)</script>",
};

async function boot(t) {
  const site = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGES[req.url.split("?")[0]] ?? "<title>Other</title>");
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const seen = [];
  const host = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.endsWith("/policy")) return res.end(JSON.stringify(browserPolicy()));
      const parsed = body ? JSON.parse(body) : {};
      seen.push({ url: req.url, body: parsed });
      if (req.url.endsWith("/challenge")) return res.end(JSON.stringify({ raised: true, message: "A handoff was raised." }));
      if (req.url.endsWith("/control")) return res.end(JSON.stringify({ allowed: true }));
      if (req.url === "/browser-gate") return res.end(JSON.stringify({ gated: true, approved: false, askInChat: true, class: "purchase", reason: "asked" }));
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => host.listen(0, "127.0.0.1", r));
  const profile = mkdtempSync(join(tmpdir(), "vera-shim-chrome-"));
  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-sandbox", "--disable-gpu", "about:blank"], { stdio: "ignore" });
  let port;
  for (const until = Date.now() + 20_000; !port; await sleep(100)) {
    try {
      port = Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
    } catch {
      if (Date.now() > until) throw new Error("Chrome did not name its debugging port");
    }
  }
  const base = `http://127.0.0.1:${host.address().port}`;
  const shim = spawn(process.execPath, [SHIM, "--turn-tabs", "--", process.execPath, DEVTOOLS, "--browserUrl", `http://127.0.0.1:${port}`, "--no-usage-statistics"], {
    env: { ...process.env, BROWSER_GATE_URL: `${base}/browser-gate`, BROWSER_BROKER_URL: `${base}/ensure`, BROWSER_INITIATOR: "person" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = new Map();
  onLines(shim.stdout, (line) => {
    const m = JSON.parse(line);
    replies.set(m.id, m);
  });
  t.after(async () => {
    shim.kill();
    chrome.kill("SIGKILL");
    await new Promise((r) => (chrome.exitCode !== null || chrome.signalCode ? r() : chrome.once("exit", r)));
    host.close();
    site.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  let seq = 0;
  const rpc = async (method, params) => {
    const id = ++seq;
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    for (const until = Date.now() + 30_000; !replies.has(id); await sleep(10)) if (Date.now() > until) throw new Error(`no reply to ${method} ${JSON.stringify(params)}`);
    return replies.get(id).result;
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  await rpc("tools/list", {});
  const call = async (name, args = {}) => {
    const result = await rpc("tools/call", { name, arguments: args, _meta: { "librechat/conversationId": "conv-1" } });
    return { isError: result.isError === true, text: result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") };
  };
  const pageOf = (text, path) => Number(new RegExp(`^(\\d+): .*${path.replace("/", "\\/")}`, "m").exec(text)?.[1]);
  return { call, seen, pageOf, origin: `http://127.0.0.1:${site.address().port}`, posted: (path) => seen.filter((s) => s.url === path).map((s) => s.body) };
}

test("a wall on another tab raises nothing, a wall on the page opened is caught, and a turn's tabs are reported", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const s = await boot(t);
  const wall = await s.call("new_page", { url: `${s.origin}/wall` });
  assert.match(wall.text, /A handoff was raised/);
  const reported = s.posted("/challenge").length;
  const shop = await s.call("new_page", { url: `${s.origin}/shop` });
  assert.doesNotMatch(shop.text, /handoff/);
  const page = s.pageOf(shop.text, "/shop");
  await s.call("list_pages");
  await s.call("select_page", { pageId: page });
  await s.call("take_snapshot", { pageId: page });
  await s.call("evaluate_script", { pageId: page, function: "() => document.querySelector('main').innerText" });
  await s.call("navigate_page", { pageId: page, type: "reload" });
  assert.equal(s.posted("/challenge").length, reported, "nothing more was raised with the wall open beside");
  assert.equal(s.posted("/tabs").filter((b) => b.opened).length, 2, "both tabs the calls opened");
  const shopTab = s.posted("/tabs").filter((b) => b.opened)[1].opened[0];
  assert.ok(s.posted("/ensure").some((b) => b.used?.[0] === shopTab), "a later call on a tab says so with its profile request");
});

test("a reading of a page that never yields is given up within 20 s, and the browser goes on working", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const s = await boot(t);
  const shop = s.pageOf((await s.call("new_page", { url: `${s.origin}/shop` })).text, "/shop");
  const stuck = s.pageOf((await s.call("new_page", { url: `${s.origin}/spin` })).text, "/spin");
  await sleep(1500);
  const at = Date.now();
  const read = await s.call("take_snapshot", { pageId: stuck });
  assert.ok(Date.now() - at < 20_000, `answered after ${Date.now() - at} ms`);
  assert.equal(read.isError, true);
  assert.match(read.text, /its script never lets go/);
  assert.match((await s.call("take_snapshot", { pageId: shop })).text, /Catalogue/);
  const again = await s.call("new_page", { url: `${s.origin}/shop` });
  assert.equal(again.isError, false, again.text);
});

test("a script reads an ordinary page and cannot act on it, none runs on a money page or over a draft; an unread element is looked up and judged", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const s = await boot(t);
  const opened = await s.call("new_page", { url: `${s.origin}/shop` });
  const page = s.pageOf(opened.text, "/shop");
  const read = await s.call("evaluate_script", { pageId: page, function: `async () => ({ text: document.body.innerText, again: (await (await fetch('/shop')).text()).length })` });
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /Three shoes/);
  for (const source of ["() => document.querySelector('button').click()", "() => { document.body.dataset.menu = 2 }", "() => fetch('/paid', {method: 'POST'})"]) {
    const refused = await s.call("evaluate_script", { pageId: page, function: source });
    assert.equal(refused.isError, true, source);
    assert.match(refused.text, /Not run/);
  }
  for (const path of ["/comment", "/checkout", "/area", "/iban", "/webmail"]) {
    await s.call("navigate_page", { pageId: page, type: "url", url: `${s.origin}${path}` });
    const off = await s.call("evaluate_script", { pageId: page, function: "() => document.title" });
    assert.match(off.text, /scripts are off/, path);
  }
  await s.call("navigate_page", { pageId: page, type: "url", url: `${s.origin}/signup` });
  assert.equal((await s.call("evaluate_script", { pageId: page, function: "() => document.title" })).isError, false, "a form with nothing in it");
  assert.equal(s.posted("/browser-gate").length, 0, "no script was put to the gate");

  await s.call("navigate_page", { pageId: page, type: "url", url: `${s.origin}/checkout` });
  // The shim is restarted in its head: it holds no label, the browser server has none either until a snapshot.
  const tree = await s.call("take_snapshot", { pageId: page });
  const uid = /uid=(\S+) button "Paga ora"/.exec(tree.text)[1];
  const paid = await s.call("click", { pageId: page, uid });
  assert.equal(paid.isError, true);
  assert.deepEqual(s.posted("/browser-gate").map((b) => b.target.elements[0].name), ["Paga ora"], "judged by its label");
  const gone = await s.call("click", { pageId: page, uid: "99_99" });
  assert.match(gone.text, /not on the page now/);
  assert.equal(s.posted("/browser-gate").length, 1, "and nothing was asked about an element that is not there");
});
