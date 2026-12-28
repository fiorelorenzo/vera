// The guard's read mode (`mcp-shim.mjs --read-only`) against a real headless Chrome and the real chrome-devtools-mcp: a
// signed-in page is read from a tab of its own, and nothing else can be done. The sites are invented names that the test's
// Chrome resolves to this machine, so they are public addresses to the guard. Skipped, with the reason, where a developer's
// machine has no Chrome or no chrome-devtools-mcp (`CHROME_BIN`, `CHROME_DEVTOOLS_MCP`); it fails in CI.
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
const until = async (check, what, ms = 15_000) => {
  for (const end = Date.now() + ms; !(await check()); await sleep(50)) if (Date.now() > end) throw new Error(`never: ${what}`);
};

// A page that tries everything a page can do by itself.
const HOSTILE = `<title>Offers</title><h1>Offers</h1>
<form id="f" method="post" action="/order"><input name="q" value="1"></form>
<script>
  window.open("/popup", "a", "noopener");
  window.open("/popup-two");
  alert("stay");
  document.getElementById("f").submit();
  setTimeout(() => { location.href = "/logout"; }, 100);
  setTimeout(() => { location.href = "/account/password"; }, 200);
</script>`;
const PAGES = {
  "/inbox": (signedIn) => `<title>Inbox</title><main><h1>${signedIn ? "Signed in as Sample Person" : "Nobody"}</h1><a href="/thread/12?utm_source=list">Invoice 12</a> <a href="#older">Older</a> <a href="/unsubscribe?u=1">Unsubscribe</a></main>`,
  // Another site's page in a frame (the person is signed in there too), one of this site, and one written into the page.
  "/framing": (signedIn, port) => `<title>A "quoted" url="http://x.test/" title</title><h1>Around the frames</h1>
<iframe src="http://other.test:${port}/private"></iframe><iframe src="/inner"></iframe><iframe srcdoc="<p>written-into-the-frame</p>"></iframe>`,
  "/late": () => '<title>App</title><main id="m"></main><script>setTimeout(() => { document.getElementById("m").textContent = "the list arrived late"; }, 4000)</script>',
  "/private": () => "<title>Elsewhere</title><p>other-site-secret</p>",
  "/inner": () => "<title>Inner</title><p>same-site-frame-text</p><p>over\ntwo lines</p>",
  "/thread/12": () => "<title>Thread</title><h1>Invoice 12 is due on Friday</h1>",
  "/stores": () => `<title>Stores</title><main><h1>Stores</h1>${["Attic", "Barn", "Cellar", "Depot", "Eaves", "Forge"].map((name) => `<section aria-label="${name}"><h2>${name}</h2>${Array.from({ length: 220 }, (_, i) => `<p>${name} line ${i}: keep the shelf dry and the labels turned outwards.</p>`).join("")}</section>`).join("")}<p>The spare key is under the green pot.</p></main>`,
  "/long": () => `<title>Long</title><h1>Top</h1>${"<p>row</p>".repeat(200)}<div id="end"></div><script>addEventListener("scroll", () => { document.getElementById("end").textContent = "scrolled down"; })</script>`,
  "/offers": () => HOSTILE,
  "/signin-here": () => '<title>Welcome</title><form><input type="password" name="p"></form>',
  "/login": () => "<title>Log in</title><h1>Log in</h1>",
  "/elsewhere": () => "<title>Elsewhere</title><h1>Elsewhere</h1>",
  "/note": () => "<title>A private note</title><h1>The person's own note</h1>",
};

async function world(t) {
  // What was started is ended in reverse order, and each end is named before the next thing starts: a start that fails (no
  // Chrome, no port) would otherwise leave the servers listening, and a test file with a live handle never ends.
  const ends = [];
  t.after(async () => {
    for (const end of ends.reverse()) await end();
  });
  const requests = [];
  let port = 0;
  const site = createServer((req, res) => {
    const path = req.url.split("?")[0];
    requests.push(`${req.method} ${req.headers.host.split(":")[0]} ${path}`);
    const redirect = { "/go": `http://other.test:${port}/elsewhere`, "/bye": "/logout", "/expired": "/login?next=%2Finbox", "/idp": `http://login.other.test:${port}/elsewhere` }[path];
    if (redirect) return res.writeHead(302, { location: redirect }).end();
    if (path === "/sign-me-in") return res.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=abc; Path=/; HttpOnly; Max-Age=600" }).end("<title>ok</title>");
    if (path === "/export") return res.writeHead(200, { "content-type": "application/zip" }).end("PK");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(PAGES[path]?.(/sid=abc/.test(req.headers.cookie ?? ""), port) ?? "<title>Other</title>");
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  ends.push(() => site.close());
  port = site.address().port;
  // `holdFrom`: the question from which on a person holds the screen.
  const control = { answer: { allowed: true, passwordChecked: true }, down: false, holdFrom: Infinity, asked: [] };
  const host = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.url.endsWith("/control")) {
        control.asked.push(JSON.parse(body));
        if (control.down) return res.writeHead(500).end();
        const answer = control.asked.length >= control.holdFrom ? { allowed: false, code: "HUMAN_HAS_CONTROL" } : control.answer;
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(req.url.endsWith("/policy") ? browserPolicy() : { ok: true }));
    });
  });
  await new Promise((r) => host.listen(0, "127.0.0.1", r));
  ends.push(() => host.close());
  const profile = mkdtempSync(join(tmpdir(), "vera-read-chrome-"));
  ends.push(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  // Popups are allowed in this profile, so that what stops one is the guard and not Chrome's own blocker. The sites are on this
  // machine, which Chrome otherwise keeps a page it takes for a public one away from (local network access): off, so that
  // what a frame or a script is not allowed to load here is the guard's doing and not that.
  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-sandbox", "--disable-gpu", "--disable-popup-blocking", "--disable-features=LocalNetworkAccessChecks", "--host-resolver-rules=MAP *.test 127.0.0.1", "about:blank"], { stdio: "ignore" });
  ends.push(async () => {
    chrome.kill("SIGKILL");
    await new Promise((r) => (chrome.exitCode !== null || chrome.signalCode ? r() : chrome.once("exit", r)));
  });
  let cdp;
  await until(() => {
    try {
      cdp = Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
    } catch {
      return false;
    }
    return cdp > 0;
  }, "Chrome named its debugging port", 20_000);
  const tabs = async () => (await (await fetch(`http://127.0.0.1:${cdp}/json/list`)).json()).filter((tab) => tab.type === "page").map((tab) => tab.url);
  const origin = `http://site.test:${port}`;
  const open = (url) => fetch(`http://127.0.0.1:${cdp}/json/new?${encodeURI(url)}`, { method: "PUT" });
  await open(`${origin}/sign-me-in`);
  await open(`${origin}/note`);
  await until(() => requests.includes("GET site.test /sign-me-in") && requests.includes("GET site.test /note"), "the person's tabs loaded");

  /** A shim in read mode whose start page is `start`. */
  async function session(start = "/inbox", env = {}, hosts = []) {
    const flags = ["--read-only", ...(start === null ? [] : ["--read-start", start.startsWith("/") ? `${origin}${start}` : start]), ...hosts.flatMap((host) => ["--read-host", host])];
    const shim = spawn(process.execPath, [SHIM, ...flags, "--", process.execPath, DEVTOOLS, "--browserUrl", `http://127.0.0.1:${cdp}`, "--no-usage-statistics"], {
      env: { ...process.env, BROWSER_GATE_URL: `http://127.0.0.1:${host.address().port}/browser-gate`, BROWSER_BROKER_URL: `http://127.0.0.1:${host.address().port}/ensure`, BROWSER_INITIATOR: "scheduled", ...env },
      stdio: ["pipe", "pipe", "ignore"],
    });
    ends.push(() => shim.kill("SIGKILL"));
    const replies = new Map();
    onLines(shim.stdout, (line) => {
      const m = JSON.parse(line);
      replies.set(m.id, m);
    });
    let seq = 0;
    const rpc = async (method, params) => {
      const id = ++seq;
      shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      await until(() => replies.has(id), `a reply to ${method} ${JSON.stringify(params)}`, 45_000);
      return replies.get(id);
    };
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const call = async (name, args = {}) => {
      const { result } = await rpc("tools/call", { name, arguments: args });
      return { isError: result.isError === true, text: result.content.map((c) => c.text).join("\n") };
    };
    return { shim, rpc, call };
  }

  const asked = (request) => requests.filter((r) => r === request).length;
  return { origin, port, session, tabs, asked, requests, control };
}

test("a long page is read in parts by a round that can only read", { skip: SKIP, timeout: 180_000 }, async (t) => {
  const w = await world(t);
  const s = await w.session();
  await s.call("open_page", { url: `${w.origin}/stores` });
  const first = (await s.call("take_snapshot")).text;
  assert.match(first, /NOT THE WHOLE PAGE/);
  // The parts fit under the round's own cut, which would take the last of them away without naming them.
  assert.doesNotMatch(first, /were not read/);
  assert.match((await s.call("wait_for", { text: ["green pot"] })).text, /NOT THE WHOLE PAGE/);
  const within = /heading "Forge"[\s\S]*?within: "(\d+_\d+)"/.exec(first)[1];
  assert.match((await s.call("take_snapshot", { within })).text, /Forge line 219/);
  assert.match((await s.call("take_snapshot", { find: "green pot" })).text, /1 matches for "green pot"/);
  // A round is held to the limit whatever it asks: there is no `full` for it.
  assert.match((await s.call("take_snapshot", { full: true })).text, /takes no `full`/);
  assert.ok((await s.call("take_snapshot", { verbose: true })).text.length < 40_200);
  assert.equal((await s.call("take_snapshot", { within: "the barn" })).isError, true);
});

test("a signed-in page is read from a tab of its own, and nothing but reading is answered", { skip: SKIP, timeout: 180_000 }, async (t) => {
  const w = await world(t);
  const before = await w.tabs();
  const s = await w.session();
  const listed = (await s.rpc("tools/list", {})).result.tools.map((tool) => tool.name);
  assert.deepEqual(listed, ["open_page", "take_snapshot", "wait_for", "scroll_page", "close_page"]);

  const nothing = await s.call("take_snapshot");
  assert.equal(nothing.isError, true);
  const opened = await s.call("open_page");
  assert.equal(opened.isError, false, opened.text);
  const read = await s.call("take_snapshot");
  assert.match(read.text, /Signed in as Sample Person/);
  assert.doesNotMatch(read.text, /own note|sign-me-in|## Pages/);
  assert.equal((await w.tabs()).length, before.length + 1);

  for (const name of ["click", "press_key", "type_text", "fill", "fill_form", "upload_file", "handle_dialog", "evaluate_script", "take_screenshot", "list_pages", "select_page", "navigate_page", "new_page", "list_network_requests", "list_console_messages", "request_secret", "fill_secret", "request_handoff", "save_page_pdf_to_workspace"]) {
    const answer = await s.call(name, { uid: "1_1", function: "() => 1", key: "Enter" });
    assert.equal(answer.isError, true, name);
    assert.match(answer.text, /not a tool/, name);
  }
  // The person's tabs have no name here: no argument names a tab, and no file is written.
  for (const args of [{ pageId: 1 }, { pageId: 2, verbose: true }, { filePath: "/tmp/x" }]) {
    const answer = await s.call("take_snapshot", args);
    assert.match(answer.text, /takes no/, JSON.stringify(args));
  }
  assert.ok((await s.rpc("resources/list", {})).error, "no other method is served or forwarded");

  // Addresses the model asks for: judged before anything is sent.
  const refused = { "/unsubscribe?u=1": /would itself do something/, "/logout": /would itself do something/, "/%6Cogout?x=%ff": /would itself do something/, "/%73ettings?x=%ff": /never read/, "/settings": /never read/, "/login": /sign-in page/ };
  for (const [path, why] of Object.entries(refused)) assert.match((await s.call("open_page", { url: `${w.origin}${path}` })).text, why, path);
  assert.match((await s.call("open_page", { url: `http://other.test:${w.port}/elsewhere` })).text, /another site/);
  assert.match((await s.call("open_page", { url: "http://127.0.0.1:8321/browser-gate" })).text, /this machine/);
  assert.match((await s.call("open_page", { url: "file:///etc/hostname" })).text, /http or https/);
  assert.match((await s.call("open_page", { url: "javascript:alert(1)" })).text, /http or https/);
  for (const path of ["/unsubscribe", "/logout", "/%6Cogout", "/%73ettings", "/settings", "/login"]) assert.equal(w.asked(`GET site.test ${path}`), 0, path);
  // One origin: a name under it and another port are other sites.
  assert.match((await s.call("open_page", { url: `http://app.site.test:${w.port}/inbox` })).text, /another site/);
  assert.match((await s.call("open_page", { url: `http://site.test:${w.port + 1}/inbox` })).text, /another site/);
  // A link as the short snapshot writes it, from where the tab is.
  const links = (await s.call("take_snapshot")).text;
  const [, path] = /link "Invoice 12" url="([^"]*)"/.exec(links);
  const [, part] = /link "Older" url="([^"]*)"/.exec(links);
  assert.deepEqual([path, part], ["/thread/12?…", "#older"]);
  assert.match((await s.call("open_page", { url: part })).text, /\/inbox#older\./);
  assert.match((await s.call("open_page", { url: path })).text, /\/thread\/12\./);
  assert.match((await s.call("take_snapshot")).text, /Invoice 12 is due on Friday/);
  assert.equal(w.asked("GET other.test /elsewhere"), 0);

  // Redirects are judged hop by hop, before the next one leaves.
  assert.match((await s.call("open_page", { url: `${w.origin}/go` })).text, /redirected off the site/);
  assert.equal(w.asked("GET other.test /elsewhere"), 0);
  assert.match((await s.call("open_page", { url: `${w.origin}/bye` })).text, /would itself do something/);
  assert.equal(w.asked("GET site.test /logout"), 0);

  // A file is not a page, and nothing is saved.
  assert.match((await s.call("open_page", { url: `${w.origin}/export` })).text, /file to download/);
  assert.equal((await s.call("open_page", { url: `${w.origin}/thread/12` })).isError, false);
  const waited = await s.call("wait_for", { text: ["due on Friday"] });
  assert.match(waited.text, /Invoice 12 is due on Friday/);
  assert.equal((await s.call("open_page", { url: `${w.origin}/long` })).isError, false);
  const scrolled = await s.call("scroll_page", { direction: "down" });
  assert.equal(scrolled.isError, false, scrolled.text);
  assert.match((await s.call("wait_for", { text: ["scrolled down"] })).text, /scrolled down/);

  assert.equal((await s.call("close_page")).isError, false);
  await until(async () => (await w.tabs()).length === before.length, "the round's tab closed");
  assert.deepEqual((await w.tabs()).sort(), before.sort(), "the person's tabs as they were");
});

test("nothing a frame shows is read, and another site is not loaded into one", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const s = await w.session("/framing");
  assert.equal((await s.call("open_page")).isError, false);
  await sleep(1000);
  for (const args of [{}, { verbose: true }]) {
    const read = await s.call("take_snapshot", args);
    assert.match(read.text, /Around the frames/, "a title with quotes in it does not stop the page being read");
    assert.doesNotMatch(read.text, /other-site-secret|same-site-frame-text|written-into-the-frame|two lines/);
  }
  const waited = await s.call("wait_for", { text: ["Around the frames"] });
  assert.doesNotMatch(waited.text, /other-site-secret|same-site-frame-text/);
  assert.equal(w.asked("GET other.test /private"), 0, "the other site was never asked for its page");
  assert.ok(w.asked("GET site.test /inner") > 0, "the site's own frame loads as it did");
});

test("a page that is empty at first is waited for", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const s = await w.session("/late");
  assert.equal((await s.call("open_page")).isError, false);
  assert.match((await s.call("take_snapshot")).text, /the list arrived late/);
});

test("a further host is read only where code named it", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const url = `http://other.test:${w.port}/elsewhere`;
  const s = await w.session("/inbox", {}, ["other.test"]);
  assert.equal((await s.call("open_page")).isError, false);
  assert.equal((await s.call("open_page", { url })).isError, false);
  assert.match((await s.call("take_snapshot")).text, /Elsewhere/);
});

test("a screen taken while the tab is being made or before the page leaves stops it there", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const before = await w.tabs();
  // The questions of one open_page: on the call, before the tab is made, before the address is loaded.
  for (const nth of [2, 3]) {
    const s = await w.session("/inbox", { BROWSER_READ_WATCH_MS: "600000" });
    w.control.holdFrom = w.control.asked.length + nth;
    assert.match((await s.call("open_page")).text, /^Not read: a person/, String(nth));
    assert.equal(w.asked("GET site.test /inbox"), 0, String(nth));
    w.control.holdFrom = Infinity;
    await until(async () => (await w.tabs()).length === before.length, "no round tab is left");
  }
});

test("a page's own script cannot submit, pop up, hold a dialog or send the tab to an action address", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const before = await w.tabs();
  const s = await w.session("/offers");
  const opened = await s.call("open_page");
  assert.match(opened.text, /would itself do something|never read|Opened/);
  await sleep(500);
  assert.match((await s.call("take_snapshot")).text, /Offers/);
  assert.deepEqual(w.requests.filter((r) => /popup|\/order|\/logout|\/account/.test(r)), []);
  assert.equal((await w.tabs()).length, before.length + 1);
});

test("a redirect to a sign-in page, or a password field, is signed_out and nothing more is read", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const before = await w.tabs();
  for (const path of ["/expired", "/signin-here", "/idp"]) {
    const s = await w.session(path);
    const opened = await s.call("open_page");
    assert.match(opened.text, /^signed_out/, path);
    assert.match((await s.call("take_snapshot")).text, /^signed_out/, path);
    const again = w.requests.length;
    assert.match((await s.call("open_page", { url: `${w.origin}/inbox` })).text, /^signed_out/, path);
    assert.equal(w.requests.length, again, "nothing was retried");
  }
  assert.equal(w.asked("GET site.test /login"), 0);
  await until(async () => (await w.tabs()).length === before.length, "no round tab is left");
});

test("a person holding the screen, an asked password and a service that cannot say all stop the round", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const before = await w.tabs();
  for (const [label, break_] of [
    ["handoff", () => (w.control.answer = { allowed: false, code: "HUMAN_HAS_CONTROL" })],
    ["password", () => (w.control.answer = { allowed: false, code: "PASSWORD_ASKED" })],
    ["a service that looked at no password", () => (w.control.answer = { allowed: true })],
    ["not looked", () => (w.control.answer = { allowed: true, verified: false, passwordChecked: true })],
    ["service down", () => (w.control.down = true)],
  ]) {
    w.control.answer = { allowed: true, passwordChecked: true };
    w.control.down = false;
    // Never started.
    break_();
    const cold = await w.session();
    assert.match((await cold.call("open_page")).text, /^Not read: a person/, label);
    assert.equal((await w.tabs()).length, before.length, label);
    // Stopped in the middle: the tab goes without another call.
    w.control.answer = { allowed: true, passwordChecked: true };
    w.control.down = false;
    const warm = await w.session("/inbox", { BROWSER_READ_WATCH_MS: "200" });
    assert.equal((await warm.call("open_page")).isError, false, label);
    break_();
    await until(async () => (await w.tabs()).length === before.length, `the tab closed: ${label}`);
    w.control.answer = { allowed: true, passwordChecked: true };
    w.control.down = false;
    assert.match((await warm.call("take_snapshot")).text, /^Not read: a person/, label);
  }
  assert.ok(w.control.asked.every((body) => body.unattended === true && body.initiator === "scheduled"));
});

test("the round's tab is closed when the client goes, and when the guard is killed", { skip: SKIP, timeout: 120_000 }, async (t) => {
  const w = await world(t);
  const before = await w.tabs();
  for (const end of [(shim) => shim.stdin.end(), (shim) => shim.kill("SIGKILL")]) {
    const s = await w.session();
    assert.equal((await s.call("open_page")).isError, false);
    assert.equal((await w.tabs()).length, before.length + 1);
    end(s.shim);
    await until(async () => (await w.tabs()).length === before.length, "the round's tab closed");
  }
  const none = await w.session(null);
  assert.match((await none.call("open_page", { url: `${w.origin}/inbox` })).text, /no start address/);
});
