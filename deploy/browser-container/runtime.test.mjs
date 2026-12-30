// A profile's two forms and what a handoff leaves alone, with a real Chrome, a real Xtigervnc and a real openbox. `google-chrome` (or CHROME_BIN) runs with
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
import { createScreen } from "./screen.mjs";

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

const urls = (tabs) => tabs.map((t) => t.url);
const until = async (what, check) => {
  for (let i = 0; i < 150; i++) {
    const got = await check();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`never happened: ${what}`);
};

/** A site with a form, a code dialog and a link that answers once. */
async function site() {
  const asked = new Map();
  const web = createServer((req, res) => {
    const path = req.url.split("?")[0];
    asked.set(path, (asked.get(path) ?? 0) + 1);
    res.setHeader("content-type", "text/html");
    if (path === "/once" && asked.get(path) > 1) return res.writeHead(410).end("already used");
    res.end(`<title>${path}</title><h1>${path}</h1><input id="name"><dialog id="code">six digits</dialog><div style="height:5000px"></div>`);
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${web.address().port}`, asked, close: () => (web.closeAllConnections(), web.close()) };
}

/** A runtime on a profile of its own, and what the tests ask of its browser. */
async function profile(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runtime-test-"));
  const cdpPort = await freePort();
  const displayNo = 100 + (cdpPort % 20_000);
  const seen = { fatal: null, lines: [], swaps: 0 };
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
    beforeSwap: () => seen.swaps++,
    onFatal: (code) => (seen.fatal = code),
    log: (l) => seen.lines.push(l),
    ...options,
  });
  const cdp = createCdp(`http://127.0.0.1:${cdpPort}`);
  const tabs = async () => (await cdp.get("/json/list")).filter((t) => t.type === "page");
  return {
    dir,
    runtime,
    seen,
    cdp,
    tabs,
    hasDisplay: () => existsSync(`/tmp/.X11-unix/X${displayNo}`),
    browserId: async () => (await cdp.get("/json/version")).webSocketDebuggerUrl,
    userAgent: async () => (await cdp.get("/json/version"))["User-Agent"],
    cookies: async () => (await cdp.call("Storage.getCookies")).result.cookies.map((c) => `${c.name}=${c.value}`),
    open: async (url) => {
      const { result } = await cdp.call("Target.createTarget", { url });
      await until(`${url} loads`, async () => (await tabs()).some((t) => t.id === result.targetId && t.url === url && t.title));
      return result.targetId;
    },
    evaluate: async (id, expression) => {
      const ws = new WebSocket((await tabs()).find((t) => t.id === id).webSocketDebuggerUrl);
      await new Promise((r) => (ws.onopen = r));
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
      const value = await new Promise((r) => (ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) r(m.result.result.value); }));
      ws.close();
      return value;
    },
    end: async () => {
      await runtime.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

test("tabsOf keeps the person's pages in order and drops what Chrome made itself", () => {
  const list = [
    { type: "page", url: "https://a.example/" },
    { type: "service_worker", url: "https://a.example/sw.js" },
    { type: "page", url: "devtools://devtools/bundled/inspector.html" },
    { type: "page", url: "https://b.example/x" },
    { type: "page", url: "" },
  ];
  assert.deepEqual(urls(tabsOf(list)), ["https://a.example/", "https://b.example/x"]);
});

test("tabsOf puts the tab that moved last in front, and keeps the list's order for ties", () => {
  const list = [{ id: "1", type: "page", url: "https://a/" }, { id: "2", type: "page", url: "https://b/" }, { id: "3", type: "page", url: "https://c/" }];
  assert.deepEqual(urls(tabsOf(list, new Map([["3", 5], ["2", 9]]))), ["https://b/", "https://c/", "https://a/"]);
  assert.deepEqual(urls(tabsOf(list, new Map([["1", 4], ["2", 4], ["3", 4]]))), ["https://a/", "https://b/", "https://c/"]);
});

test("a handoff opened and closed leaves the page as it was: its dialog, its field, its scroll, its history and a link that works once", { skip, timeout: 90_000 }, async () => {
  const web = await site();
  const p = await profile({ restMs: 200 });
  const screen = createScreen({ runtime: p.runtime });
  try {
    await p.runtime.start();
    const release = await p.runtime.use(); // the agent's call
    const id = await p.open(`${web.base}/first`);
    await p.evaluate(id, `location.href = "${web.base}/once?token=1#step"`);
    await until("the one-time page", async () => (await p.tabs()).some((t) => t.url.endsWith("/once?token=1#step") && t.title === "/once"));
    await p.evaluate(id, `document.querySelector("#name").value = "typed by the agent"; scrollTo(0, 1200); document.querySelector("#code").showModal()`);
    const later = await p.open(`${web.base}/other`); // in front of the page the person is wanted on
    release();
    const state = () => p.evaluate(id, `JSON.stringify([document.querySelector("#code").open, document.querySelector("#name").value, scrollY, history.length, document.title])`);
    const before = await state();
    assert.deepEqual(JSON.parse(before).slice(0, 2), [true, "typed by the agent"]);
    const browser = await p.browserId();
    const swaps = p.seen.swaps;

    // The address a voice names loses its fragment on the way, and it is the page that is open already.
    assert.deepEqual((await screen.control({ action: "open", url: `${web.base}/once?token=1` })).body, { ok: true, open: true, navigated: true });
    await until("the page is the one in front", () => p.evaluate(id, "document.visibilityState === 'visible' && document.hasFocus()"));
    assert.equal(await state(), before);
    await screen.control({ action: "close" });
    await new Promise((r) => setTimeout(r, 1000)); // five times what an idle browser with nothing open is given
    assert.equal(await state(), before);

    assert.equal(await p.browserId(), browser, "one browser throughout");
    assert.equal(p.seen.swaps, swaps);
    assert.equal(p.runtime.mode(), "headed");
    assert.equal(web.asked.get("/once"), 1, "the one-time link was asked for once");
    assert.deepEqual((await p.tabs()).map((t) => t.id).filter((t) => t === id || t === later).length, 2);
    assert.equal(p.seen.fatal, null, p.seen.lines.join("\n"));
  } finally {
    screen.close();
    await p.end();
    web.close();
  }
});

test("a handoff with no address shows the tab the agent worked on last, not the newest or the last attached to", { skip, timeout: 60_000 }, async () => {
  const web = await site();
  const p = await profile();
  try {
    await p.runtime.start();
    const release = await p.runtime.use();
    const worked = await p.open(`${web.base}/worked`);
    const newest = await p.open(`${web.base}/newest`);
    await p.evaluate(worked, `location.href = "${web.base}/worked-again"`);
    await until("the move", async () => (await p.tabs()).some((t) => t.id === worked && t.title === "/worked-again"));
    await p.evaluate(newest, "1"); // attaching is not moving
    assert.deepEqual(await p.runtime.bringForward(), {});
    await until("the tab the agent moved is in front", () => p.evaluate(worked, "document.visibilityState === 'visible' && document.hasFocus()"));
    assert.deepEqual(await p.runtime.bringForward(`${web.base}/new-page`), { navigated: true });
    await until("an address nobody has open gets a tab of its own", async () => (await p.tabs()).some((t) => t.title === "/new-page"));
    assert.ok((await p.tabs()).some((t) => t.id === worked && t.title === "/worked-again"));
    release();
  } finally {
    await p.end();
    web.close();
  }
});

test("a profile is headless until it is driven, and again once idle with nothing open, with its session cookies", { skip, timeout: 90_000 }, async () => {
  const web = await site();
  const p = await profile({ restMs: 300 });
  try {
    await p.runtime.start();
    assert.equal(p.runtime.mode(), "headless");
    assert.match(await p.userAgent(), /HeadlessChrome/);
    assert.equal(p.hasDisplay(), false, "a profile nobody drives runs no X server");
    // A cookie with no expiry lives in the browser's memory only.
    await p.cdp.call("Storage.setCookies", { cookies: [{ name: "sess", value: "in-memory", url: web.base }] });

    const [one, two] = await Promise.all([p.runtime.use(), p.runtime.use()]);
    assert.equal(p.runtime.mode(), "headed");
    assert.equal(p.seen.swaps, 1, "two calls at once make one change");
    assert.equal(p.hasDisplay(), true);
    assert.doesNotMatch(await p.userAgent(), /HeadlessChrome/);
    assert.ok((await p.cookies()).includes("sess=in-memory"));
    const id = await p.open(`${web.base}/page`);
    one();
    two();
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(p.runtime.mode(), "headed", "a page is open");

    await p.cdp.call("Target.createTarget", { url: "about:blank" });
    await p.cdp.call("Target.closeTarget", { targetId: id });
    await until("the browser rests", () => p.runtime.mode() === "headless" && !p.runtime.switching());
    assert.match(await p.userAgent(), /HeadlessChrome/);
    assert.equal(p.hasDisplay(), false);
    assert.ok((await p.cookies()).includes("sess=in-memory"));

    (await p.runtime.use())();
    assert.equal(p.runtime.mode(), "headed", "and it is driven again");
    assert.equal(p.seen.fatal, null, p.seen.lines.join("\n"));
  } finally {
    await p.end();
    web.close();
  }
});

test("a call or an open screen keeps a headed browser from resting, blank as it is", { skip, timeout: 60_000 }, async () => {
  const p = await profile({ restMs: 300 });
  const screen = createScreen({ runtime: p.runtime });
  const stays = async (why) => {
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(p.runtime.mode(), "headed", why);
    assert.equal(p.runtime.switching(), false, why);
  };
  const rests = () => until("the browser rests", () => p.runtime.mode() === "headless" && !p.runtime.switching());
  try {
    await p.runtime.start();
    const [one, two] = await Promise.all([p.runtime.use(), p.runtime.use()]);
    one();
    one(); // letting go twice is letting go once
    await stays("the second call is still running");
    two();
    await rests();
    await screen.control({ action: "open" });
    await screen.control({ action: "open" });
    await stays("a person has the screen");
    await screen.control({ action: "close" });
    await rests();
    assert.equal(p.seen.fatal, null, p.seen.lines.join("\n"));
  } finally {
    screen.close();
    await p.end();
  }
});

test("closing the last tab leaves the browser running, on a blank one", { skip, timeout: 60_000 }, async () => {
  const p = await profile();
  try {
    await p.runtime.start();
    const release = await p.runtime.use();
    const browser = await p.browserId();
    const before = (await p.tabs()).map((t) => t.id);
    for (const targetId of before) await p.cdp.call("Target.closeTarget", { targetId });
    await until("a blank tab in its place", async () => {
      const now = await p.tabs();
      return now.length === 1 && !before.includes(now[0].id) && now[0].url === "about:blank";
    });
    assert.equal(await p.browserId(), browser);
    assert.equal(p.seen.fatal, null, p.seen.lines.join("\n"));
    release();
  } finally {
    await p.end();
  }
});

test("a profile that cannot be given a window says why, stays headless and signed in, and lets go", { skip, timeout: 60_000 }, async () => {
  const p = await profile({ xvncCommand: "false" }); // a display that dies at once
  try {
    await p.runtime.start();
    await p.cdp.call("Storage.setCookies", { cookies: [{ name: "sess", value: "in-memory", url: "http://127.0.0.1/" }] });
    await assert.rejects(p.runtime.use(), /display/);
    assert.equal(p.runtime.mode(), "headless");
    assert.equal(p.runtime.switching(), false);
    assert.ok((await p.cookies()).includes("sess=in-memory"));
    assert.equal(p.seen.fatal, null);
  } finally {
    await p.end();
  }
});

test("a profile starts with no page, whatever session its last headed Chrome left", { skip, timeout: 60_000 }, async () => {
  const p = await profile();
  try {
    await p.runtime.start();
    mkdirSync(join(p.dir, "Default", "Sessions"), { recursive: true });
    writeFileSync(join(p.dir, "Default", "Sessions", "planted"), "x");
    const release = await p.runtime.use();
    assert.equal(existsSync(join(p.dir, "Default", "Sessions", "planted")), false);
    assert.deepEqual(urls(await p.tabs()), ["about:blank"]);
    release();
  } finally {
    await p.end();
  }
});

test("a profile that stays headed starts with a display and never rests", { skip, timeout: 60_000 }, async () => {
  const p = await profile({ alwaysHeaded: true, restMs: 100 });
  try {
    await p.runtime.start();
    assert.equal(p.runtime.mode(), "headed");
    assert.equal(p.hasDisplay(), true, "the display is there from the start");
    const browser = await p.browserId();
    (await p.runtime.use())();
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(p.runtime.mode(), "headed");
    assert.equal(await p.browserId(), browser);
    assert.equal(p.seen.fatal, null);
  } finally {
    await p.end();
  }
});
