// The swap between a headless profile and a handoff's screen, with a real Chrome, a real Xtigervnc and a real openbox. `google-chrome` (or CHROME_BIN) runs with
// `--headless=new` where the image runs `chrome-headless-shell` (the same engine and profile format; the shell binary is not on a dev machine). Off, with its reason, when one of the three is missing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasBinary } from "../test-sandbox/prerequisites.mjs";
import { createCdp } from "./cdp.mjs";
import { createRuntime, tabsOf } from "./runtime.mjs";

const chromeBin = process.env.CHROME_BIN || "google-chrome";
// Set to a chrome-headless-shell binary (the image's /opt/chrome-headless-shell/chrome-headless-shell) to run the idle form as the image does.
const shell = process.env.VERA_TEST_HEADLESS_SHELL;
const missing = [chromeBin.includes("/") || hasBinary(chromeBin) ? null : chromeBin, hasBinary("Xtigervnc") ? null : "Xtigervnc", hasBinary("openbox") ? null : "openbox"].filter(Boolean);
const skip = missing.length ? `needs ${missing.join(", ")} on PATH` : false;

const freePort = () => new Promise((resolve) => {
  const s = createNetServer();
  s.listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

test("tabsOf keeps the person's pages in order and drops what Chrome made itself", () => {
  const list = [
    { type: "page", url: "https://a.example/" },
    { type: "service_worker", url: "https://a.example/sw.js" },
    { type: "page", url: "devtools://devtools/bundled/inspector.html" },
    { type: "page", url: "https://b.example/x" },
    { type: "page", url: "" },
  ];
  assert.deepEqual(tabsOf(list), ["https://a.example/", "https://b.example/x"]);
});

test("tabsOf puts the tab that moved last in front, and keeps the list's order for ties", () => {
  const list = [{ id: "1", type: "page", url: "https://a/" }, { id: "2", type: "page", url: "https://b/" }, { id: "3", type: "page", url: "https://c/" }];
  assert.deepEqual(tabsOf(list, new Map([["3", 5], ["2", 9]])), ["https://b/", "https://c/", "https://a/"]);
  assert.deepEqual(tabsOf(list, new Map([["1", 4], ["2", 4], ["3", 4]])), ["https://a/", "https://b/", "https://c/"]);
});

test("an idle profile has no display, a handoff opens the same page with the cookies, and the profile is headless again after it", { skip, timeout: 90_000 }, async () => {
  const web = createServer((req, res) => {
    // One cookie that is in the profile directory and one that only lives in the browser's memory (no Max-Age, no Expires): the second is what a swap loses unless it is carried over.
    if (req.url === "/login") res.setHeader("set-cookie", ["sid=signed-in; Max-Age=3600; Path=/", "sess=in-memory; Path=/"]);
    res.setHeader("content-type", "text/html").end(`<title>${req.url}</title>${req.url}`);
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${web.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "runtime-test-"));
  const cdpPort = await freePort();
  const displayNo = 60 + (process.pid % 30);
  const lines = [];
  let fatal = null;
  const runtime = createRuntime({
    profileDir: dir,
    cdpPort,
    display: `:${displayNo}`,
    vncPort: await freePort(),
    geometry: "800x600",
    headlessCommand: shell || chromeBin,
    headlessFlags: shell ? [] : ["--headless=new"],
    headedCommand: chromeBin,
    wmConfig: new URL("./openbox-rc.xml", import.meta.url).pathname,
    onFatal: (code) => (fatal = code),
    log: (l) => lines.push(l),
  });
  const cdp = createCdp(`http://127.0.0.1:${cdpPort}`);
  const socket = `/tmp/.X11-unix/X${displayNo}`;
  const pages = async () => tabsOf(await cdp.get("/json/list"));
  const userAgent = async () => (await cdp.get("/json/version"))["User-Agent"];
  const cookies = async () => (await cdp.call("Storage.getCookies")).result.cookies.map((c) => `${c.name}=${c.value}`);
  /** Page.navigate on the tab at `from`. */
  const navigate = async (from, to) => {
    const target = (await cdp.get("/json/list")).find((t) => t.url === from);
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url: to } }));
    await new Promise((r) => (ws.onmessage = (e) => JSON.parse(e.data).id === 1 && r()));
    ws.close();
  };
  /** The page that has the window focus (headed Chrome: the one a person sees). */
  const focused = async () => {
    for (const t of (await cdp.get("/json/list")).filter((x) => x.type === "page" && x.url.startsWith("http"))) {
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((r) => (ws.onopen = r));
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "document.hasFocus()", returnByValue: true } }));
      const value = await new Promise((r) => (ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) r(m.result.result.value); }));
      ws.close();
      if (value) return t.url;
    }
    return null;
  };
  const settled = async (want) => {
    for (let i = 0; i < 100; i++) {
      const now = await pages();
      if (want.every((u) => now.includes(u))) return now;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`tabs never became ${want}`);
  };
  try {
    await runtime.start("about:blank");
    assert.equal(runtime.mode(), "headless");
    assert.match(await userAgent(), /HeadlessChrome/);
    assert.equal(existsSync(socket), false, "an idle profile runs no X server");

    await cdp.call("Target.createTarget", { url: `${base}/login` });
    await cdp.call("Target.createTarget", { url: `${base}/other` });
    await settled([`${base}/login`, `${base}/other`]);
    for (let i = 0; i < 100 && !(await cookies()).includes("sess=in-memory"); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok((await cookies()).includes("sid=signed-in"));
    assert.ok((await cookies()).includes("sess=in-memory"));
    // The agent's last move is on the first tab, not the newest one.
    await navigate(`${base}/login`, `${base}/login?again`);
    const before = await settled([`${base}/login?again`, `${base}/other`]);
    // What the MCP child does at every swap: attach to the tabs and let go. It is not the agent moving a tab.
    for (const t of (await cdp.get("/json/list")).filter((x) => x.url === `${base}/other`)) {
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((r) => (ws.onopen = r));
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1" } }));
      await new Promise((r) => (ws.onmessage = r));
      ws.close();
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(runtime.orderTabs(await cdp.get("/json/list"))[0].url, `${base}/login?again`, "the live reader is told the tab the agent moved last, not the newest or the last attached");

    await runtime.toScreen({});
    assert.equal(runtime.mode(), "headed");
    assert.equal(existsSync(socket), true, "the handoff has a display");
    assert.doesNotMatch(await userAgent(), /HeadlessChrome/);
    const during = await settled(before.filter((u) => u.startsWith(base)));
    assert.equal(await focused(), `${base}/login?again`, "the page the agent was on is the one in front");
    assert.equal(during.filter((u) => u.startsWith(base)).length, 2, "the other tab came back too");
    assert.ok((await cookies()).includes("sid=signed-in"), "the person is still signed in");
    assert.ok((await cookies()).includes("sess=in-memory"), "and so is the session that only lived in the browser's memory");
    assert.equal(runtime.orderTabs([{ id: "a" }, { id: "b" }]).length, 2);
    assert.ok(lines.some((l) => /runtime: screen took \d+ ms/.test(l)), "the time the screen took is logged");

    await runtime.toHeadless();
    assert.equal(runtime.mode(), "headless");
    assert.match(await userAgent(), /HeadlessChrome/);
    assert.equal(existsSync(socket), false, "the display is gone after the handoff");
    assert.ok((await cookies()).includes("sid=signed-in"), "still signed in after the handoff");
    assert.ok((await cookies()).includes("sess=in-memory"), "the session cookie came back too");
    assert.deepEqual((await settled(before.filter((u) => u.startsWith(base)))).filter((u) => u.startsWith(base)).sort(), before.filter((u) => u.startsWith(base)).sort());
    assert.equal(fatal, null, lines.join("\n"));
    if (process.env.VERA_TEST_VERBOSE) process.stderr.write(`${lines.filter((l) => l.includes("runtime:")).join("\n")}\n`);
  } finally {
    await runtime.stop();
    web.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a swap that fails goes back to headless on the same tabs, signed in, and says why", { skip, timeout: 60_000 }, async () => {
  const web = createServer((req, res) => {
    if (req.url === "/login") res.setHeader("set-cookie", "sess=in-memory; Path=/");
    res.setHeader("content-type", "text/html").end(req.url);
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${web.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "runtime-test-"));
  const cdpPort = await freePort();
  let fatal = null;
  const runtime = createRuntime({
    profileDir: dir,
    cdpPort,
    display: `:${90 + (process.pid % 9)}`,
    vncPort: await freePort(),
    geometry: "800x600",
    headlessCommand: shell || chromeBin,
    headlessFlags: shell ? [] : ["--headless=new"],
    headedCommand: chromeBin,
    xvncCommand: "false", // a display that dies at once
    wmConfig: new URL("./openbox-rc.xml", import.meta.url).pathname,
    onFatal: (code) => (fatal = code),
  });
  const cdp = createCdp(`http://127.0.0.1:${cdpPort}`);
  const urls = async () => tabsOf(await cdp.get("/json/list")).filter((u) => u.startsWith(base)).sort();
  try {
    await runtime.start("about:blank");
    await cdp.call("Target.createTarget", { url: `${base}/login` });
    await cdp.call("Target.createTarget", { url: `${base}/two` });
    for (let i = 0; i < 100 && !(await cdp.call("Storage.getCookies")).result.cookies.some((c) => c.name === "sess"); i++) await new Promise((r) => setTimeout(r, 50));
    await assert.rejects(runtime.toScreen({}), /display/);
    assert.equal(runtime.mode(), "headless");
    assert.equal(runtime.switching(), false);
    for (let i = 0; i < 100 && (await urls()).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await urls(), [`${base}/login`, `${base}/two`], "the tabs came back");
    assert.ok((await cdp.call("Storage.getCookies")).result.cookies.some((c) => c.name === "sess"), "and the session");
    assert.equal(fatal, null);
  } finally {
    await runtime.stop();
    web.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("handoff after handoff keeps the same tabs: a headed session is never restored on top of the reopened ones", { skip, timeout: 120_000 }, async () => {
  const web = createServer((req, res) => res.setHeader("content-type", "text/html").end(`<title>${req.url}</title>${req.url}`));
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${web.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "runtime-test-"));
  const cdpPort = await freePort();
  let fatal = null;
  const runtime = createRuntime({
    profileDir: dir,
    cdpPort,
    display: `:${70 + (process.pid % 9)}`,
    vncPort: await freePort(),
    geometry: "800x600",
    headlessCommand: shell || chromeBin,
    headlessFlags: shell ? [] : ["--headless=new"],
    headedCommand: chromeBin,
    wmConfig: new URL("./openbox-rc.xml", import.meta.url).pathname,
    onFatal: (code) => (fatal = code),
  });
  const cdp = createCdp(`http://127.0.0.1:${cdpPort}`);
  const mine = async () => (await cdp.get("/json/list")).filter((t) => t.type === "page" && t.url.startsWith(base)).map((t) => t.url).sort();
  const settled = async (n) => {
    for (let i = 0; i < 100; i++) {
      const now = await mine();
      if (now.length >= n) return now;
      await new Promise((r) => setTimeout(r, 100));
    }
    return mine();
  };
  try {
    await runtime.start("about:blank");
    for (const path of ["/one", "/two", "/three"]) await cdp.call("Target.createTarget", { url: `${base}${path}` });
    const want = await settled(3);
    assert.equal(want.length, 3);
    for (let cycle = 1; cycle <= 3; cycle++) {
      // What a closed headed Chrome leaves behind, and restores from at its next start: planted here so that the headed start has to clear it (it did not double the tabs in every environment measured, but it did in a reviewer's).
      mkdirSync(join(dir, "Default", "Sessions"), { recursive: true });
      writeFileSync(join(dir, "Default", "Sessions", "planted"), "x");
      await runtime.toScreen({});
      assert.equal(existsSync(join(dir, "Default", "Sessions", "planted")), false, `a session left by the last headed Chrome is not there for this one, cycle ${cycle}`);
      await settled(3);
      await new Promise((r) => setTimeout(r, 1500)); // a restored session would be on screen by now
      assert.deepEqual(await mine(), want, `headed, cycle ${cycle}`);
      await runtime.toHeadless();
      await settled(3);
      await new Promise((r) => setTimeout(r, 500));
      assert.deepEqual(await mine(), want, `headless, cycle ${cycle}`);
    }
    assert.equal(fatal, null);
  } finally {
    await runtime.stop();
    web.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a profile that stays headed starts with a display and a headed Chrome, and neither a handoff nor its end takes them away", { skip, timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "runtime-headed-"));
  const cdpPort = await freePort();
  const displayNo = 30 + (process.pid % 20);
  let fatal = null;
  const runtime = createRuntime({
    profileDir: dir,
    cdpPort,
    display: `:${displayNo}`,
    vncPort: await freePort(),
    geometry: "800x600",
    headlessCommand: shell || chromeBin,
    headlessFlags: shell ? [] : ["--headless=new"],
    headedCommand: chromeBin,
    alwaysHeaded: true,
    wmConfig: new URL("./openbox-rc.xml", import.meta.url).pathname,
    onFatal: (code) => (fatal = code),
  });
  const cdp = createCdp(`http://127.0.0.1:${cdpPort}`);
  const socket = `/tmp/.X11-unix/X${displayNo}`;
  try {
    await runtime.start("about:blank");
    assert.equal(runtime.mode(), "headed");
    assert.equal(existsSync(socket), true, "the display is there from the start");
    assert.doesNotMatch((await cdp.get("/json/version"))["User-Agent"], /HeadlessChrome/);
    const pid = (await cdp.get("/json/version")).webSocketDebuggerUrl;

    await runtime.toScreen({});
    assert.equal(runtime.mode(), "headed");
    await runtime.toHeadless();
    assert.equal(runtime.mode(), "headed", "ending a handoff does not send a headed profile back to the shell");
    assert.equal(existsSync(socket), true);
    assert.equal((await cdp.get("/json/version")).webSocketDebuggerUrl, pid, "the same browser, not a swap");
    assert.equal(fatal, null);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
