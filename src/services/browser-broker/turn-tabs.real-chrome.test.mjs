// Closing a turn's tabs against a real headless Chrome: what goes, what stays. The broker's bookkeeping around it is in
// `profile-broker.test.mjs`. Skipped, with the reason, where a developer's machine has no Chrome (it fails in CI).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeTurnTabs, openBrowserCdp } from "./turn-tabs.mjs";
import { needs } from "../../../deploy/test-sandbox/prerequisites.mjs";

const which = (bin) => {
  try {
    return execFileSync("which", [bin], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
};
const CHROME = process.env.CHROME_BIN || which("google-chrome") || which("chromium") || which("chromium-browser");
const SKIP = needs("a Chrome (CHROME_BIN, or google-chrome or chromium on PATH)", Boolean(CHROME));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGES = {
  "/plain": "<title>Plain</title><p>Nothing to keep here.</p>",
  "/older": "<title>Older</title><p>A tab of before.</p>",
  "/draft": '<title>Draft</title><textarea id="t"></textarea><script>document.getElementById("t").value = "half a message";</script>',
  "/search": '<title>Results</title><input type="search" value="shoes"><p>Results.</p>',
  // A framework that mirrors the typed value into the default: only the voice having typed tells.
  "/mirrored": '<title>Mirrored</title><input type="text" value="typed by the voice"><p>Form.</p>',
  "/opener": '<title>Opener</title><a id="a" href="/popup" target="_blank">open</a>',
  "/popup": "<title>Popup</title><p>A popup of the turn.</p>",
  "/wall": "<title>Just a moment...</title><h1>Verify you are human</h1><p>Checking your browser before you continue.</p>",
  "/login": '<title>Sign in</title><iframe title="reCAPTCHA" src="/popup?recaptcha/api2/anchor"></iframe><input type="password">',
};

async function boot(t) {
  const site = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGES[req.url.split("?")[0]] ?? "");
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const profile = mkdtempSync(join(tmpdir(), "vera-turn-tabs-"));
  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-sandbox", "--disable-gpu", "about:blank"], { stdio: "ignore" });
  t.after(async () => {
    chrome.kill("SIGKILL");
    await new Promise((r) => (chrome.exitCode !== null || chrome.signalCode ? r() : chrome.once("exit", r)));
    site.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  let port;
  for (const until = Date.now() + 20_000; !port; await sleep(100)) {
    try {
      port = Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
    } catch {
      if (Date.now() > until) throw new Error("Chrome did not name its debugging port");
    }
  }
  const cdp = await openBrowserCdp(port);
  t.after(() => cdp.close());
  const origin = `http://127.0.0.1:${site.address().port}`;
  const pages = async () => (await cdp.send("Target.getTargets", {})).targetInfos.filter((x) => x.type === "page");
  const open = async (path) => {
    const { targetId } = await cdp.send("Target.createTarget", { url: `${origin}${path}` });
    for (const until = Date.now() + 10_000; (await pages()).find((x) => x.targetId === targetId)?.title === ""; await sleep(50)) if (Date.now() > until) break;
    return targetId;
  };
  // What is left, by path.
  // A closed target can be listed for a moment after its close was answered.
  const left = async () => (await sleep(500), await pages()).map((x) => (x.url.startsWith(origin) ? x.url.slice(origin.length) : x.url)).sort();
  return { cdp, origin, open, pages, left };
}

const tabs = (...ids) => new Map(ids.map((id) => [id, {}]));

test("a turn's tabs close, with their popups and the walls left behind; a draft, a kept tab and other people's tabs stay", { skip: SKIP, timeout: 90_000 }, async (t) => {
  const s = await boot(t);
  await s.open("/older");
  await s.open("/login");
  await s.open("/wall"); // left by an earlier day
  const [plain, draft, search, opener, kept, mirrored] = [await s.open("/plain"), await s.open("/draft"), await s.open("/search"), await s.open("/opener"), await s.open("/plain?kept"), await s.open("/mirrored")];
  const { sessionId } = await s.cdp.send("Target.attachToTarget", { targetId: opener, flatten: true });
  await s.cdp.send("Runtime.evaluate", { expression: "document.getElementById('a').click()", userGesture: true }, { sessionId });
  for (const until = Date.now() + 10_000; !(await s.pages()).some((x) => x.url.endsWith("/popup")); await sleep(50)) assert.ok(Date.now() < until, "the popup opened");
  await sleep(300);

  const turn = tabs(plain, draft, search, opener, mirrored);
  turn.set(mirrored, { typed: true });
  const done = await closeTurnTabs(s.cdp, { turn, spared: new Set([kept]), walls: true });
  assert.equal(done.closed.length, 5, "plain, search, opener, its popup and the wall");
  assert.deepEqual(await s.left(), ["/draft", "/login", "/mirrored", "/older", "/plain?kept", "about:blank"]);
});

test("without walls only the turn's own tabs go, and the browser keeps a window when they were all it had", { skip: SKIP, timeout: 90_000 }, async (t) => {
  const s = await boot(t);
  await s.open("/wall");
  const plain = await s.open("/plain");
  const all = (await s.pages()).map((x) => x.targetId);
  await closeTurnTabs(s.cdp, { turn: tabs(plain), spared: new Set(), walls: false });
  assert.deepEqual(await s.left(), ["/wall", "about:blank"]);
  await closeTurnTabs(s.cdp, { turn: tabs(...all), spared: new Set(), walls: false });
  assert.deepEqual(await s.left(), ["about:blank"], "a blank window is opened before the last tabs close");
});
