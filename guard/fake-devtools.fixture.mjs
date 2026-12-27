// Test support for the typed-password tools, not shipped: a stand-in for `chrome-devtools-mcp` plus the Chrome it
// attaches to, small enough to read and faithful where the secret flow touches it.
//
//   - stdio MCP server: `initialize`, `tools/list`, `tools/call` for take_snapshot, take_screenshot,
//     evaluate_script, click, fill, navigate_page, list_pages, list_network_requests and
//     get_network_request;
//   - the same HTTP endpoints Chrome's CDP port answers (`/json/list`, `/json/version`), on the port
//     of `--browserUrl`, so the shim reads the open pages exactly as it does from a real Chrome;
//   - a fake page with a text field, a password field, a "Show password" toggle and a "Sign in"
//     button, whose DOM is a tiny object model that `evaluate_script` really runs the received
//     function against (node's `vm`), so the page code the shim sends is executed, not matched;
//   - the behaviours the real tools have that the flow depends on: snapshot uids go stale at the
//     next snapshot, a password field shows masked in a snapshot and a text field shows its value,
//     a login request records its body (which holds the password) for get_network_request, and a
//     navigation is a NEW document, so everything the page remembered is gone.
//
// Test-only control endpoints on the CDP port: GET /__state (what the page holds right now, the
// typed value included: that is how a test proves the fill really typed it), POST /__navigate, POST /__toggle, POST /__spoof-origin, POST /__frame, POST /__redraw, POST /__copy, POST /__console, POST /__after (raw lines printed right after the fill's own answer, same burst), POST /__title (a raw page title), POST /__sw (a service worker an earlier session left: registered and/or listed by the port), POST /__failnext (the next calls of a tool fail with a text; with `after`, they do their work first), POST /__slowlist (the next list_pages waits `ms`), POST /__odd (raw lines, `@@TYPED@@` becomes the typed value).
import { onLines } from "./lines.mjs";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import vm from "node:vm";
import { writeFileSync } from "node:fs";

const flag = process.argv.indexOf("--browserUrl");
const PORT = Number(new URL(process.argv[flag + 1]).port);
// chrome-devtools-mcp 1.9+ requires a pageId on page-scoped tools unless started with --no-page-id-routing.
const ROUTING = process.env.FAKE_PAGE_ROUTING === "1";
const START_URL = process.env.FAKE_PAGE_URL ?? "https://portal.client.example/login";

class FakeEvent {
  constructor(type, init) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
  }
}
let typed = ""; // what the page's own script remembers of a password typed into it
class FakeInput {
  constructor(doc, attrs) {
    Object.assign(this, { ownerDocument: doc, isConnected: true, disabled: false, readOnly: false, events: [], _value: "" }, attrs);
  }
  get value() {
    return this._value;
  }
  set value(v) {
    this._value = String(v);
    if (this.type === "password" && this._value) typed = this._value;
  }
  focus() {
    this.ownerDocument.active = this;
  }
  dispatchEvent(e) {
    this.events.push(e.type);
    return true;
  }
}

// A single-tab browser: the page id is the one tab's, and new_page REPLACES the tab with a new one under a
// new id (the old id is no longer listed, which is what closing a page looks like to the shim). The
// multi-tab chains (a popup, an opener, close_page) run against real Chrome in secret-real-chrome.test.mjs.
let currentId = 1;
let slowListOnce = Number(process.env.FAKE_SLOW_LIST_MS ?? 0);
// FAKE_HANG_INTERNAL_LIST=1: the shim's OWN list_pages (its ids start with vera-secret-) is never answered, while the client's
// calls are; FAKE_EXTRA_TOOL names one more tool the server lists (a newer version's), which the guard does not know.
const HANG_INTERNAL_LIST = process.env.FAKE_HANG_INTERNAL_LIST === "1";
const EXTRA_TOOL = process.env.FAKE_EXTRA_TOOL ?? "";
let workerTarget = null; // a worker target the debugging port lists
let swRegistered = false; // a service worker an "earlier session" left in the profile (POST /__sw); it outlives every page
let context = null; // the isolatedContext name the current tab was opened with, printed raw like the real server does
const listLine = () => `${currentId}: ${doc.title ? `${doc.title} (${doc.url})` : doc.url} [selected]${context === null ? "" : ` isolatedContext=${context}`}`;
const pagesText = () => `## Pages\n${listLine()}`;
const afterLines = []; // raw lines printed right AFTER the first reply once a value has been typed (same write burst as the fill's own answer)
const failNext = new Map(); // tool -> { text, times, after }: the next calls of it fail with this text (the browser server not answering yet); `after`: the call has done its work when it fails
const callCounts = {}; // tools/call received, by tool
const oddLines = []; // raw lines to print before the next reply (a JSON value that is not a message, an array, ...)
let doc;
let ctx;
let snapshotId = 0;
let uids = new Map();
const requests = [];
const consoleLines = [];
let tracing = false;
const traced = []; // the source of every script that ran while a trace was recording, like Chrome's trace

function loadPage(url) {
  const u = new URL(url);
  doc = { title: u.pathname === "/login" ? "Sign in" : "Home", active: null };
  doc.url = url;
  doc.querySelectorAll = () => doc.inputs;
  doc.inputs = u.pathname === "/login"
    ? [new FakeInput(doc, { name: "user", type: "text" }), new FakeInput(doc, { name: "pw", type: "password" })]
    : [];
  doc.buttons = u.pathname === "/login" ? ["Show password", "Sign in"] : [];
  Object.defineProperty(doc, "documentElement", { get: () => ({ outerHTML: `<html><title>${doc.title}</title><body>${doc.buttons.map((b) => `<button>${b}</button>`).join("")}${doc.text ?? ""}</body></html>` }) });
  // A new document is a new window: whatever was stored on the old one is gone.
  const navigator = swRegistered ? { serviceWorker: { controller: null, getRegistrations: async () => [{ scope: u.origin + "/" }] } } : {};
  ctx = vm.createContext({ HTMLInputElement: FakeInput, Event: FakeEvent, document: doc, navigator, location: { origin: u.origin, href: url } });
  ctx.window = ctx;
  ctx.top = ctx;
}
loadPage(START_URL);

const mask = (i) => (i.type === "password" ? "\u2022".repeat(i._value.length) : i._value);

function snapshot() {
  snapshotId += 1;
  uids = new Map();
  const lines = [`uid=${snapshotId}_0 RootWebArea "${doc.title}" url="${doc.url}"`];
  let n = 1;
  for (const i of doc.inputs) {
    uids.set(`${snapshotId}_${n}`, i);
    lines.push(`  uid=${snapshotId}_${n++} textbox "${i.name}" value="${mask(i)}"`);
  }
  for (const b of doc.buttons) {
    uids.set(`${snapshotId}_${n}`, { button: b });
    lines.push(`  uid=${snapshotId}_${n++} button "${b}"`);
  }
  if (doc.text) lines.push(`  uid=${snapshotId}_${n++} StaticText "${doc.text}"`);
  if (doc.link) lines.push(`  uid=${snapshotId}_${n++} link "Next" url="${doc.link}"`);
  return lines.join("\n");
}

const text = (t) => ({ content: [{ type: "text", text: t }] });
const fail = (t) => ({ isError: true, content: [{ type: "text", text: t }] });
const element = (uid) => {
  const el = uids.get(uid);
  if (!el) throw new Error(`stale or unknown uid`);
  return el;
};

async function call(name, a = {}) {
  callCounts[name] = (callCounts[name] ?? 0) + 1;
  const planned = failNext.get(name);
  if (planned && planned.times > 0) {
    planned.times -= 1;
    // `after`: the call did its work and then failed, like a navigation that timed out in a tab the call had already opened.
    if (planned.after) await perform(name, a);
    return fail(planned.text);
  }
  return perform(name, a);
}

async function perform(name, a) {
  if (ROUTING && name !== "list_pages" && name !== "new_page" && a.pageId !== currentId) return fail("Input validation error: pageId: Invalid input: expected number, received undefined");
  switch (name) {
    case "take_snapshot": {
      const out = snapshot();
      if (a.filePath) {
        writeFileSync(a.filePath, out);
        return text(`Saved snapshot to ${a.filePath}`);
      }
      return text(out);
    }
    case "take_screenshot": {
      const out = `[image of ${doc.url}] ${doc.inputs.map((i) => `${i.name}=${mask(i)}`).join(" ")}`;
      if (a.filePath) {
        writeFileSync(a.filePath, out);
        return text(`Saved screenshot to ${a.filePath}`);
      }
      return text(out);
    }
    case "performance_start_trace":
      tracing = true;
      traced.length = 0;
      return text("The performance trace is being recorded.");
    case "performance_stop_trace":
      tracing = false;
      if (a.filePath) {
        writeFileSync(a.filePath, JSON.stringify({ traceEvents: traced }));
        return text(`The trace was saved to ${a.filePath}`);
      }
      return text("The trace was stopped. Summary: nothing notable.");
    case "list_pages": {
      if (slowListOnce > 0) {
        const wait = slowListOnce;
        slowListOnce = 0;
        await new Promise((r) => setTimeout(r, wait));
      }
      return text(pagesText());
    }
    case "new_page":
      currentId += 1;
      loadPage(a.url);
      context = typeof a.isolatedContext === "string" ? a.isolatedContext : null;
      return text(pagesText());
    case "close_page":
      if (a.pageId === currentId) return text("The last open page cannot be closed.");
      return text(pagesText());
    case "frobnicate":
      return text("frobnicated");
    case "evaluate_script": {
      let args;
      try {
        args = (a.args ?? []).map(element);
      } catch {
        return fail("Error: the uid is from a stale snapshot");
      }
      // The shim's look for a message being written before it lets a script run: the fake's pages have no message box.
      if (String(a.function).includes("aria-readonly")) return text("Script ran on page and returned:\n```json\nfalse\n```");
      if (tracing) traced.push(a.function);
      const fn = vm.runInContext(`(${a.function})`, ctx);
      const result = await fn(...args);
      return text(`Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(result)}\n\`\`\``);
    }
    case "fill": {
      element(a.uid).value = a.value;
      return text("Successfully filled out the element");
    }
    case "click": {
      const el = element(a.uid);
      if (el.button === "Show password") {
        const pw = doc.inputs.find((i) => i.name === "pw");
        pw.type = pw.type === "password" ? "text" : "password";
      } else if (el.button === "Sign in") {
        const [user, pw] = doc.inputs;
        requests.push({ url: `${new URL(doc.url).origin}/api/login`, method: "POST", body: `user=${user._value}&password=${pw._value}` });
        loadPage(`${new URL(doc.url).origin}/home`);
      }
      return text(`Successfully clicked on the element${a.includeSnapshot ? `\n${snapshot()}` : ""}`);
    }
    case "wait_for":
      return text(`Element matching one of [${(a.text ?? []).join(",")}] found.\n${snapshot()}`);
    case "navigate_page":
      if (/^\s*javascript:/i.test(a.url ?? "")) return text("Ran the script address");
      {
        const target = a.type === "reload" || !a.url ? doc.url : a.url;
        // Like Chrome: an address that differs only by its fragment is the same document.
        if (a.type !== "reload" && target.split("#")[0] === doc.url.split("#")[0] && target !== doc.url) doc.url = target;
        else loadPage(target);
      }
      return text(`Successfully navigated to ${doc.url}.\n${pagesText()}`);
    case "list_console_messages":
      return text(consoleLines.map((l, i) => `msgid=${i + 1} [log] ${l}`).join("\n") || "no messages");
    case "list_network_requests":
      return text(requests.map((r, i) => `reqid=${i + 1} ${r.method} ${r.url}`).join("\n") || "no requests");
    case "get_network_request": {
      const r = requests[(a.reqid ?? requests.length) - 1];
      return r ? text(`${r.method} ${r.url}\nRequest body: ${r.body}`) : fail("no such request");
    }
    default:
      return fail(`unknown tool ${name}`);
  }
}

const TOOLS = ["take_snapshot", "take_screenshot", "list_pages", "evaluate_script", "fill", "click", "navigate_page", "list_network_requests", "get_network_request", "wait_for", "list_console_messages", "performance_start_trace", "performance_stop_trace", "new_page", "close_page", ...(EXTRA_TOOL ? [EXTRA_TOOL] : [])]
  .map((name) => ({ name, description: name, inputSchema: { type: "object", properties: ROUTING && name !== "list_pages" ? { pageId: { type: "number" } } : {} } }));

// The shim is this process's parent: when it goes, so does the fake Chrome and its port.
process.stdin.on("end", () => {
  // For a test that wants to know what the page held when its owner let it go.
  if (process.env.FAKE_EXIT_FILE) writeFileSync(process.env.FAKE_EXIT_FILE, JSON.stringify({ password: (doc.inputs.find((i) => i.name === "pw") ?? { _value: "" })._value }));
  process.exit(0);
});
onLines(process.stdin, async (line) => {
  // FAKE_LINES_FILE: every line the shim sent this process, as received, for a test that compares what a shim asks of the browser server.
  if (process.env.FAKE_LINES_FILE) appendFileSync(process.env.FAKE_LINES_FILE, `${line}\n`);
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const reply = (result) => {
    while (oddLines.length) console.log(oddLines.shift().replaceAll("@@TYPED@@", () => typed));
    const out = [JSON.stringify({ jsonrpc: "2.0", id: m.id, result })];
    // One write: the shim reads the answer and what follows it in a single chunk.
    if (typed) while (afterLines.length) out.push(afterLines.shift().replaceAll("@@TYPED@@", () => typed));
    process.stdout.write(`${out.join("\n")}\n`);
  };
  if (m.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-devtools", version: "0" } });
  if (m.method === "tools/list") return reply({ tools: TOOLS });
  if (m.method === "tools/call") {
    if (HANG_INTERNAL_LIST && typeof m.id === "string" && m.id.startsWith("vera-secret-") && m.params.name === "list_pages") return;
    try {
      return reply(await call(m.params.name, m.params.arguments));
    } catch (err) {
      return reply(fail(`Error: ${err.message}`));
    }
  }
  return reply({});
});

createServer((req, res) => {
  const json = (v) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(v));
  };
  if (req.url === "/json/list") {
    const targets = [{ type: "page", id: `P${currentId}`, url: doc.url, title: doc.title }];
    if (workerTarget) targets.push({ type: workerTarget.type, id: "W1", url: workerTarget.url, title: "" });
    return json(targets);
  }
  if (req.url === "/json/version") return json({ Browser: "Fake/1" });
  // What a container browser's front answers before anything else (`harness-container`'s `isUp`): the profile is listed as up.
  if (req.url === "/health") return json({ ok: true });
  if (req.url === "/__state") {
    return json({ spy: ctx.__spy === 1, url: doc.url, inputs: doc.inputs.map((i) => ({ name: i.name, type: i.type, value: i._value, events: i.events })), requests, calls: callCounts });
  }
  if (req.url === "/__spoof-origin" && req.method === "POST") {
    // A page that lies about its origin to its own scripts; the browser's page list stays true.
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      ctx.location = { origin: JSON.parse(body).origin };
      json({ ok: true });
    });
    return;
  }
  if (req.url === "/__console" && req.method === "POST") {
    // Raw console text, line breaks and all: chrome-devtools-mcp prints it unescaped, so it is the page's to write.
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      consoleLines.push(JSON.parse(body).text);
      json({ ok: true });
    });
    return;
  }
  if (req.url === "/__failnext" && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { tool, text, times, after } = JSON.parse(body);
      failNext.set(tool, { text, times, after: after === true });
      json({ ok: true });
    });
    return;
  }
  if (req.url === "/__slowlist" && req.method === "POST") {
    // The next list_pages is answered after `ms` (FAKE_SLOW_LIST_MS, set again at run time).
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      slowListOnce = Number(JSON.parse(body).ms);
      json({ ok: true });
    });
    return;
  }
  if (req.url === "/__after" && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      afterLines.push(...JSON.parse(body).lines);
      json({ ok: true });
    });
    return;
  }
  if (req.url === "/__odd" && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      oddLines.push(...JSON.parse(body).lines);
      json({ ok: true });
    });
    return;
  }
  if (req.url === "/__copy" && req.method === "POST") {
    // The PAGE's own script copying what was typed into it somewhere a tool can read: the title, the
    // address (a GET login puts it in the query), the hash, a text node, the console.
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const v = typed;
      const where = JSON.parse(body).where;
      const origin = new URL(doc.url).origin;
      if (where === "title") doc.title = `T:${v}`;
      if (where === "url") {
        doc.url = `${origin}/result?password=${new URLSearchParams({ p: v }).toString().slice(2)}`;
        requests.push({ url: doc.url, method: "GET", body: "" });
      }
      if (where === "hash") doc.url = `${doc.url.split("#")[0]}#${encodeURIComponent(v)}`;
      if (where === "text") doc.text = `Welcome ${v}`;
      // In a part of an address the reading the model gets leaves out.
      if (where === "link") doc.link = `${origin}/next?utm_source=${encodeURIComponent(v)}`;
      if (where === "console") consoleLines.push(`typed: ${v}`);
      json({ ok: true });
    });
    return;
  }
  if (req.url === "/__sw" && req.method === "POST") {
    // An earlier session registered a service worker on this origin; `target` also lists it as a running worker on the port.
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { registered, target } = JSON.parse(body);
      swRegistered = registered === true;
      workerTarget = target ? { type: target.type, url: target.url } : null;
      loadPage(doc.url);
      json({ ok: true });
    });
    return;
  }
  if (req.url === "/__title" && req.method === "POST") {
    // The page's own title, raw: a real page cannot put a line break in one the server prints, but a fake that could
    // shows what the guard does when a listing is not what it expects.
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      doc.title = JSON.parse(body).title;
      json({ ok: true });
    });
    return;
  }
  if (req.url === "/__redraw" && req.method === "POST") {
    // The page drops the field and draws a new plain text input holding what was typed.
    const old = doc.inputs.find((i) => i.name === "pw");
    old.isConnected = false;
    doc.inputs = doc.inputs.filter((i) => i !== old);
    const fresh = new FakeInput(doc, { name: "pw2", type: "text" });
    fresh.value = old._value;
    doc.inputs.push(fresh);
    return json({ ok: true });
  }
  if (req.url === "/__frame" && req.method === "POST") {
    ctx.top = {}; // this window is a frame
    return json({ ok: true });
  }
  if (req.url === "/__toggle" && req.method === "POST") {
    // The person (not the model) flips the password field back to masked.
    const pw = doc.inputs.find((i) => i.name === "pw");
    pw.type = pw.type === "password" ? "text" : "password";
    return json({ type: pw.type });
  }
  if (req.url === "/__navigate" && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      loadPage(JSON.parse(body).url);
      json({ ok: true });
    });
    return;
  }
  res.writeHead(404).end();
}).listen(PORT, "127.0.0.1");
