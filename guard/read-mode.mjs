// The browser guard's read mode (`mcp-shim.mjs --read-only`): what a round that runs with nobody watching gets of a signed-in
// profile. It is not the shim's pass-through with a filter. Nothing the client sends is ever forwarded: this file is the whole
// MCP server the client talks to, and every call to the browser server and to the browser's debugging port is one it builds
// itself. So a tool the browser server adds later does not exist here, and neither does any argument not declared below.
//
// It opens one tab of its own, in the background, and reads only that tab. Before the first address is loaded it holds that
// tab's debugging socket: every document request, each redirect hop included, is judged (`read-rules.mjs`) before it leaves, a
// request that is not a GET is not made, and every page it loads is put under a CSP `sandbox` of the guard's own, which the
// browser itself enforces: no popup, no dialog, no form submission, no download. The page's own scripts still run. Nothing a
// frame shows is ever part of what is read.
//
// Before and after every call, and every two seconds while the tab is open, the escalation service is asked whether a person
// holds the profile or is being asked for a password on it. Anything but a clear "no" closes the tab and ends the session.
//
// Self-contained: this directory is copied alone into the head's image, so it imports `node:` modules and siblings only.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { detectChallenge } from "./challenge-detect.mjs";
import { hasSnapshotLines, rootAddress } from "./gate-rules.mjs";
import { WORKSPACE_ENV } from "./workspace-tools.mjs";
import { childEnv } from "./handoff-tools.mjs";
import { onLines } from "./lines.mjs";
import { openCdp, webPages } from "./page-capture.mjs";
import { closeTab } from "./page-state.mjs";
import { refusedAddress } from "./read-rules.mjs";
import { reading, requestOf, PARTS_HELP, READING_PROPERTIES } from "./long-reading.mjs";

const SELF = fileURLToPath(import.meta.url);
const NAV_TIMEOUT_MS = 15_000;
// After a load an app is often still empty: it is left until its text holds still and it asks for nothing more, at most this
// long (`BROWSER_READ_SETTLE_MS`). The same wait lets a page that sends itself elsewhere do so before it is looked at.
const SETTLE_CAP_MS = 12_000;
const SETTLE_STEP_MS = 500;
const SETTLE_STILL = 3;
// The most of a tree one answer carries; what is over it is counted and said to be left out.
const MAX_TREE = 40_000;
const MAX_WAIT_MS = 10_000;
const CHILD_TIMEOUT_MS = 20_000;
const SANDBOX_HEADER = { name: "Content-Security-Policy", value: "sandbox allow-same-origin allow-scripts" };
// The body is handed back decoded and whole.
const DROPPED_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding"]);
const MARKER = "## Latest page snapshot\n";
const PAGE_TYPE = /^\s*(text\/html|application\/xhtml\+xml|text\/plain)\b/i;
// The roles under which a tree shows another document: what is nested in them is never handed on.
const FRAME_ROLE = /^(?: {2})*uid=\d+_\d+ (?:iframe|iframepresentational|embeddedobject|pluginobject|fencedframe)\b/i;
const UID_INDENT = /^((?: {2})*)uid=\d+_\d+ /;

/** The tree without anything under a frame: its own line stays, so the model knows one is there. */
export function withoutFrames(tree) {
  const out = [];
  let inside = null; // the indent of the frame whose lines are being left out
  for (const line of tree.split("\n")) {
    const indent = UID_INDENT.exec(line)?.[1].length;
    // A line of a name that runs over lines carries no uid and stays with what it belongs to.
    if (inside !== null && (indent === undefined || indent > inside)) continue;
    inside = FRAME_ROLE.test(line) ? indent : null;
    out.push(line);
  }
  return out.join("\n");
}

/** `tree` in at most `MAX_TREE` characters, ended at a line, with how much is not there. */
export function bounded(tree) {
  if (tree.length <= MAX_TREE) return tree;
  const cut = tree.lastIndexOf("\n", MAX_TREE);
  const shown = tree.slice(0, cut > 0 ? cut : MAX_TREE);
  const rest = tree.slice(shown.length);
  return `${shown}\n[left out: the last ${rest.split("\n").length - 1} lines (${rest.length} characters) of this page were not read.]`;
}

/** The address a tree says it is of, from its first line. */
const treeAddress = (tree) => {
  const first = tree.split("\n", 1)[0];
  return /^uid=\d+_\d+ RootWebArea /.test(first) ? rootAddress(first) : "";
};
const withoutHash = (url) => {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
};

const NOTHING = { type: "object", properties: {}, additionalProperties: false };
const tool = (name, description, inputSchema) => ({ name, description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false } });
export const READ_TOOLS = [
  tool("open_page", "Open an address of the site in this round's own tab, whole or as a link of the page shows it. With no url, the start page.", { type: "object", properties: { url: { type: "string" } }, additionalProperties: false }),
  tool("take_snapshot", `Read the open page as text. ${PARTS_HELP}`, { type: "object", properties: { verbose: { type: "boolean", description: "Every element and whole addresses." }, within: READING_PROPERTIES.within, find: READING_PROPERTIES.find }, additionalProperties: false }),
  tool("wait_for", "Wait until one of these texts is on the page, then read it.", {
    type: "object",
    properties: { text: { type: "array", items: { type: "string" }, minItems: 1 }, timeout: { type: "number", description: "Milliseconds." } },
    required: ["text"],
    additionalProperties: false,
  }),
  tool("scroll_page", "Scroll the open page by one screen.", { type: "object", properties: { direction: { type: "string", enum: ["down", "up"] } }, additionalProperties: false }),
  tool("close_page", "Close this round's tab.", NOTHING),
];

// The one script the guard runs in a page, in a world of its own that the page's scripts do not reach: scroll the document,
// or where it does not scroll the largest element that does, by most of a screen. `dir` is 1 or -1 and nothing else.
const scrollScript = (dir) => `(() => {
  let box = document.scrollingElement || document.documentElement;
  if (box.scrollHeight <= box.clientHeight + 4) {
    let best = 0;
    for (const el of document.querySelectorAll("*")) {
      const area = el.clientHeight * el.clientWidth;
      if (area > best && el.scrollHeight > el.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) { box = el; best = area; }
    }
  }
  box.scrollTo({ top: box.scrollTop + ${dir === -1 ? -1 : 1} * Math.round((box.clientHeight || innerHeight) * 0.9), behavior: "instant" });
  return Math.min(box.scrollHeight, Math.round(box.scrollTop + box.clientHeight)) + " of " + box.scrollHeight;
})()`;

const WORDS = {
  held: "Not read: a person holds this browser's screen or is being asked for a password on it, or that could not be known. Nothing more is read in this round.",
  signed_out: "signed_out: this profile is not signed in there (the site asked to sign in). Nothing was retried; do not try again.",
  scheme: "Not opened: only an http or https address is read.",
  local: "Not opened: that address is this machine's or its network's.",
  signin: "Not opened: a sign-in page is not opened.",
  site: "Not opened: that address is on another site than the one this round reads.",
  cut: "Not opened: that address is cut short; take_snapshot with verbose shows it whole.",
  redirected: "Not opened: the page redirected off the site.",
  action: "Not opened: opening that address would itself do something (sign out, delete, confirm, pay or the like).",
  closed: "Not opened: money, bank, password and account pages are never read.",
  post: "Not opened: the page tried to submit data.",
  download: "Not opened: that address is a file to download, not a page.",
  closedTab: "Nothing is open: open_page first.",
};

/** The id and socket of every tab of the profile, whatever its address. */
const tabs = (door) => webPages({ ...door, accept: () => true });

/** Closes the round's tab `id`; the profile's only tab is left blank instead, since closing it would close the browser. */
export async function dropTab(id, door) {
  const listed = await tabs(door);
  const page = listed.find((other) => other.id === id);
  if (!page) return;
  if (listed.length > 1) {
    await closeTab(page, door);
    return;
  }
  const conn = await openCdp(page.ws.url, { headers: page.ws.headers });
  try {
    await conn.send("Page.navigate", { url: "about:blank" }, { timeoutMs: 5000 });
  } finally {
    conn.close();
  }
}

/** Closes every tab still at the blank address a round's tab is born with: one that was made and never told apart. */
async function dropMarked(mark, door) {
  for (const page of await tabs(door)) if (page.url === mark) await dropTab(page.id, door);
}

// The one who closes the tab when this process cannot (killed, crashed): a child of its own session that is told the blank
// address a tab is about to be made with, then the tab's id, and acts when the pipe to its parent closes, however that happens.
function reap(cdpUrl) {
  const told = [];
  onLines(process.stdin, (line) => told.push(line));
  process.stdin.on("end", async () => {
    const door = { cdpUrl, token: process.env.BROWSER_TOKEN };
    // The parent closes its own tab first on every orderly end.
    await new Promise((r) => setTimeout(r, 500));
    for (const line of told) await (line.startsWith("about:") ? dropMarked(line, door) : dropTab(line, door)).catch(() => {});
    process.exit(0);
  });
}

/** Never returns: serves the read mode until the client closes the pipe. */
export function runReadMode({ flags, childArgv, env = process.env }) {
  const urlFlag = childArgv.indexOf("--browserUrl");
  const cdpUrl = (urlFlag >= 0 ? childArgv[urlFlag + 1] : env.BROWSER_CDP_URL) || "http://127.0.0.1:9391";
  const door = { cdpUrl, token: env.BROWSER_TOKEN };
  const cdpPort = Number(new URL(cdpUrl).port);
  const gateUrl = env.BROWSER_GATE_URL || "http://127.0.0.1:8321/browser-gate";
  const brokerUrl = env.BROWSER_BROKER_URL || "http://127.0.0.1:8322/ensure";
  const initiator = env.BROWSER_INITIATOR || "scheduled";
  const runId = env.BROWSER_RUN_ID || null;
  const watchMs = Number(env.BROWSER_READ_WATCH_MS ?? 2000);
  const headers = env.BROWSER_TOKEN ? { authorization: `Bearer ${env.BROWSER_TOKEN}` } : {};
  const gateKey = env.BROWSER_GATE_KEY ? { "x-browser-gate-key": env.BROWSER_GATE_KEY } : {};
  // The start address is this process's own argument: set by whoever launched it, fixed for its life.
  const startFlag = flags.indexOf("--read-start");
  const start = startFlag >= 0 ? flags[startFlag + 1] : undefined;
  // Further hosts of the same service, one `--read-host` each, named by the same code that named the start.
  const hosts = flags.flatMap((flag, i) => (flag === "--read-host" && flags[i + 1] ? [flags[i + 1]] : []));
  const log = (text) => console.error(`[browser-guard] read mode: ${text}`);
  const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

  /** Set once the session is over (a person, a sign-in): every later call gets this answer. */
  let over = null;
  let browser = null; // the browser server, started on the first open
  let tab = null; // { pageId, id, cdp, frame, popups, nav, loaded, signIn, dialog, watch }
  let reaper = null;
  let money = [];

  // ---- the escalation service --------------------------------------------------------------------------------------------
  /** Whether nobody holds the profile and nobody is being asked for a password on it. Anything else, silence included, is no. */
  async function free() {
    try {
      const r = await fetch(`${gateUrl}/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "browser_read", cdpPort, lastSnapshotAt: null, mutating: false, unattended: true, initiator, runId }),
        signal: AbortSignal.timeout(3000),
      });
      const answer = await r.json();
      return r.ok && answer?.allowed === true && answer?.verified !== false && answer?.passwordChecked === true;
    } catch {
      return false;
    }
  }

  async function loadMoney() {
    const r = await fetch(`${gateUrl}/policy`, { signal: AbortSignal.timeout(3000) });
    const policy = await r.json();
    if (!r.ok || !Array.isArray(policy?.risky)) throw new Error("no policy");
    money = policy.risky.map((source) => new RegExp(source, "i"));
  }

  async function ensureProfile() {
    try {
      const r = await fetch(brokerUrl, {
        method: "POST",
        headers: { "content-type": "application/json", ...gateKey },
        body: JSON.stringify({ cdpPort }),
        signal: AbortSignal.timeout(Number(env.BROWSER_BROKER_TIMEOUT_MS ?? 90_000)),
      });
      const answer = await r.json().catch(() => ({}));
      return r.ok && answer?.ok === true;
    } catch {
      // As in the pass-through shim: a broker that is down does not stop a browser that is up.
      return true;
    }
  }

  // ---- the browser server ------------------------------------------------------------------------------------------------
  function startBrowser() {
    const child = spawn(childArgv[0], childArgv.slice(1), { stdio: ["pipe", "pipe", "inherit"], env: childEnv(env, WORKSPACE_ENV) });
    const waiting = new Map();
    let seq = 0;
    const gone = () => {
      for (const done of waiting.values()) done(null);
      waiting.clear();
    };
    child.on("exit", gone);
    child.on("error", gone);
    child.stdin.on("error", () => {});
    const write = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    onLines(child.stdout, (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg?.method === "string") {
        // Whatever the server asks of its client, this one has nothing to give.
        if (msg.id !== undefined) write({ id: msg.id, error: { code: -32601, message: "not supported" } });
        return;
      }
      waiting.get(msg?.id)?.(msg);
    });
    const request = (method, params, timeoutMs = CHILD_TIMEOUT_MS) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => done(null), timeoutMs);
        const done = (msg) => {
          clearTimeout(timer);
          waiting.delete(id);
          if (!msg || msg.error) reject(new Error("the browser server did not answer"));
          else resolve(msg.result);
        };
        waiting.set(id, done);
        write({ id, method, params });
      });
    const call = (name, args, timeoutMs) => request("tools/call", { name, arguments: args }, timeoutMs);
    const ready = (async () => {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vera-browser-read", version: "1" } });
      write({ method: "notifications/initialized" });
      const { tools } = await request("tools/list", {});
      // Without page ids a call lands on whatever tab is selected, which may be the person's.
      if (!tools.some((t) => t.name === "take_snapshot" && t.inputSchema?.properties?.pageId)) throw new Error("the browser server takes no page id");
    })();
    return { ready, call, kill: () => child.kill() };
  }

  // ---- the round's tab ---------------------------------------------------------------------------------------------------
  const textOf = (result) => (Array.isArray(result?.content) ? result.content : []).filter((c) => c?.type === "text").map((c) => c.text).join("\n");

  function judged(url, title) {
    return refusedAddress(url, { start, hosts, money, title });
  }

  /** Thrown where a person turns out to hold the profile just before something would be done in it. */
  const HELD = new Error("a person holds the profile");
  async function stillFree() {
    if (!(await free())) throw HELD;
  }

  async function onPaused(t, event) {
    const { requestId, request, frameId, resourceType } = event;
    const main = frameId === t.frame;
    const fail = () => t.cdp.send("Fetch.failRequest", { requestId, errorReason: "Aborted" });
    const go = () => t.cdp.send("Fetch.continueRequest", { requestId });
    const refuse = (code) => {
      t.nav.refused ??= code;
      if (code === "signed_out") t.signIn = true;
      t.loaded?.();
      return fail();
    };
    if (event.responseStatusCode === undefined && event.responseErrorReason === undefined) {
      const why = judged(request.url);
      if (!main) return why ? fail() : go();
      // Every document but the one asked for is one the page sent itself to.
      const moved = t.nav.asked !== request.url.split("#")[0] || event.redirectedRequestId !== undefined;
      if (why === "signin" && moved) return refuse("signed_out");
      if (why === "site" && moved) return refuse("redirected");
      if (why) return refuse(why);
      if (request.method !== "GET") return refuse("post");
      return go();
    }
    const status = event.responseStatusCode;
    if (!main || resourceType !== "Document" || status === undefined || (status >= 300 && status < 400)) return go();
    if (status === 401) return refuse("signed_out");
    const own = event.responseHeaders ?? [];
    // Only a page to be shown: anything else (a file, whatever it says of itself) could be saved into the person's downloads.
    const header = (name) => own.find((h) => h.name.toLowerCase() === name)?.value ?? "";
    if (/^\s*attachment/i.test(header("content-disposition")) || !PAGE_TYPE.test(header("content-type"))) return refuse("download");
    try {
      const body = await t.cdp.send("Fetch.getResponseBody", { requestId });
      await t.cdp.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: status,
        responseHeaders: [...own.filter((h) => !DROPPED_HEADERS.has(h.name.toLowerCase())), SANDBOX_HEADER],
        body: body.base64Encoded ? body.body : Buffer.from(body.body, "utf8").toString("base64"),
      });
    } catch {
      // A page that cannot be put under the sandbox is not loaded.
      await fail().catch(() => {});
    }
    return undefined;
  }

  function onEvent(t, method, params) {
    if (method === "Fetch.requestPaused") {
      onPaused(t, params).catch((err) => log(`a request could not be judged: ${err.message}`));
    } else if (method === "Network.requestWillBeSent") {
      if (params.type === "XHR" || params.type === "Fetch" || params.type === "Script") t.asking.add(params.requestId);
    } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      t.asking.delete(params.requestId);
    } else if (method === "Page.loadEventFired") {
      t.loaded?.();
    } else if (method === "Page.javascriptDialogOpening") {
      t.dialog = true;
      t.cdp.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    } else if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
      const info = params.targetInfo;
      if (info?.type === "page" && (info.openerId === t.id || t.popups.has(info.openerId))) {
        t.popups.add(info.targetId);
        t.cdp.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
      }
    }
  }

  async function openTab() {
    if (!browser) browser = startBrowser();
    await browser.ready;
    const mark = `about:blank#vera-read-${randomBytes(12).toString("hex")}`;
    if (!reaper) {
      reaper = spawn(process.execPath, [SELF, "--reap", cdpUrl], { detached: true, stdio: ["pipe", "ignore", "ignore"], env: env.BROWSER_TOKEN ? { BROWSER_TOKEN: env.BROWSER_TOKEN } : {} });
      reaper.stdin.on("error", () => {});
      reaper.unref();
    }
    // Told before the tab exists: from here on it is closed whatever happens to this process.
    reaper.stdin.write(`${mark}\n`);
    await stillFree();
    let pageId;
    let page;
    try {
      const opened = await browser.call("new_page", { url: mark, background: true });
      pageId = Number(textOf(opened).split("\n").find((line) => line.includes(mark))?.match(/^(\d+):/)?.[1]);
      page = (await tabs(door)).find((other) => other.url === mark);
      if (!page || !Number.isInteger(pageId)) throw new Error("the round's tab could not be told from the others");
    } catch (err) {
      await dropMarked(mark, door).catch(() => {});
      throw err;
    }
    reaper.stdin.write(`${page.id}\n`);
    const t = { pageId, id: page.id, popups: new Set(), nav: { asked: null, refused: null }, loaded: null, signIn: false, dialog: false, asking: new Set() };
    try {
      t.cdp = await openCdp(page.ws.url, { headers: page.ws.headers, onEvent: (method, params) => onEvent(t, method, params) });
      await t.cdp.send("Page.enable");
      t.frame = (await t.cdp.send("Page.getFrameTree")).frameTree.frame.id;
      await t.cdp.send("Network.enable");
      await t.cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
      // A service worker's answer would be a document that never passed the request above.
      await t.cdp.send("Network.setBypassServiceWorker", { bypass: true });
      await t.cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }, { resourceType: "Document", requestStage: "Response" }] });
      await t.cdp.send("Target.setDiscoverTargets", { discover: true });
    } catch (err) {
      t.cdp?.close();
      await dropTab(t.id, door).catch(() => {});
      throw err;
    }
    t.watch = setInterval(async () => {
      if (tab === t && !(await free()) && tab === t) await end("held");
    }, watchMs);
    t.watch.unref();
    tab = t;
  }

  /** Waits for the page to hold still: its text the same for a while and nothing of its own still being fetched. */
  async function settle(t) {
    let last = -1;
    let still = 0;
    for (const until = Date.now() + Number(env.BROWSER_READ_SETTLE_MS ?? SETTLE_CAP_MS); Date.now() < until && tab === t && !t.nav.refused; ) {
      await new Promise((r) => setTimeout(r, SETTLE_STEP_MS));
      let length = -1;
      try {
        const { executionContextId } = await t.cdp.send("Page.createIsolatedWorld", { frameId: t.frame, worldName: "vera-read" });
        const answer = await t.cdp.send("Runtime.evaluate", { expression: "document.body ? document.body.innerText.trim().length : 0", contextId: executionContextId, returnByValue: true }, { timeoutMs: 3000 });
        length = answer.result?.value ?? -1;
      } catch {
        // The page is between documents: looked at again.
      }
      still = length > 0 && length === last && t.asking.size === 0 ? still + 1 : 0;
      last = length;
      if (still >= SETTLE_STILL) return;
    }
  }

  async function dropOwnTab() {
    const t = tab;
    if (!t) return;
    tab = null;
    clearInterval(t.watch);
    for (const targetId of t.popups) await t.cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    t.cdp.close();
    await dropTab(t.id, door).catch((err) => log(`the tab could not be closed: ${err.message}`));
  }

  /** Ends the session: the tab goes, the browser server with it, and every later call hears why. */
  async function end(code) {
    over ??= code;
    await dropOwnTab();
    browser?.kill();
    browser = null;
  }

  /** Whether a password field is drawn on the page, read through the debugger, which the page's scripts cannot answer for it. */
  async function asksPassword(t) {
    await t.cdp.send("DOM.getDocument", { depth: 0 });
    const found = await t.cdp.send("DOM.performSearch", { query: 'input[type="password" i]' });
    if (!found.resultCount) return false;
    const { nodeIds } = await t.cdp.send("DOM.getSearchResults", { searchId: found.searchId, fromIndex: 0, toIndex: Math.min(found.resultCount, 20) });
    for (const nodeId of nodeIds) {
      // A field that is not drawn has no box.
      if (await t.cdp.send("DOM.getBoxModel", { nodeId }).then(() => true, () => false)) return true;
    }
    return false;
  }

  /** Where the tab is, judged: `{ url }`, or `{ code }` when what it shows may not be read. */
  async function look() {
    const t = tab;
    if (!t) return { code: "closedTab" };
    if (t.signIn) return { code: "signed_out" };
    const { frame } = (await t.cdp.send("Page.getFrameTree")).frameTree;
    const url = `${frame.url}${frame.urlFragment ?? ""}`;
    if (!/^https?:/i.test(url)) return { code: "closedTab" };
    const title = (await tabs(door)).find((other) => other.id === t.id)?.title ?? "";
    const why = judged(url, title);
    // The address a page is at without having asked for it (its own history) is judged like a redirect.
    if (why) return { code: why === "signin" ? "signed_out" : why === "site" ? "redirected" : why };
    if (await asksPassword(t)) return { code: "signed_out" };
    return { url };
  }

  const no = (code) => ({ isError: true, text: WORDS[code] });
  /** A refusal of what the tab shows; a sign-in page ends the session, since nothing is retried. */
  async function refusal(code) {
    if (code === "signed_out") await end(code);
    return no(code);
  }

  /** The whole address of what was asked: a link written from the page's own site (`/path`, `#part`) is read from where the tab is. */
  async function addressOf(asked) {
    // What a short link leaves out of its query (the tracking words) is not needed to open it.
    const url = asked.replace(/[?&]…(?=#|$)/, "");
    if (url.includes("…")) return { code: "cut" };
    const here = tab ? (await tab.cdp.send("Page.getFrameTree")).frameTree.frame : null;
    const base = here && /^https?:/i.test(here.url) ? `${here.url}${here.urlFragment ?? ""}` : start;
    try {
      return { url: new URL(url, base).href };
    } catch {
      return { code: "scheme" };
    }
  }

  async function openPage(args) {
    if (!start) return { isError: true, text: "Not opened: this session was given no start address." };
    try {
      await loadMoney();
    } catch {
      return { isError: true, text: "Not opened: the list of pages never to be read could not be had." };
    }
    const { url: address, code } = await addressOf(args.url ?? start);
    const why = code ?? judged(address);
    if (why) return no(why);
    if (!tab) {
      if (!(await ensureProfile())) return { isError: true, text: "Not opened: the browser profile could not be started." };
      await openTab();
    }
    const t = tab;
    t.nav = { asked: address.split("#")[0], refused: null };
    t.asking.clear();
    // Asked again here: starting the profile and the tab can take a while, long enough for a person to take the screen.
    await stillFree();
    let timer;
    const loaded = new Promise((resolve) => {
      timer = setTimeout(resolve, NAV_TIMEOUT_MS);
      t.loaded = resolve;
    });
    const went = await t.cdp.send("Page.navigate", { url: address }, { timeoutMs: NAV_TIMEOUT_MS });
    // A move inside the same document loads nothing.
    if (went.loaderId && !went.errorText) await loaded;
    clearTimeout(timer);
    t.loaded = null;
    await settle(t);
    if (t.nav.refused) return refusal(t.nav.refused);
    if (went.errorText) return { isError: true, text: `The page could not be loaded (${went.errorText}).` };
    const seen = await look();
    return seen.code ? refusal(seen.code) : { text: `Opened ${seen.url}. Read it with take_snapshot.` };
  }

  /** The tree of the round's own tab, from a browser server call: judged before and after, shortened last. */
  async function read(name, args, timeoutMs, request = {}) {
    const before = await look();
    if (before.code) return refusal(before.code);
    const t = tab;
    if (t.dialog) {
      // The browser server remembers a dialog until it is told of the answer.
      await browser.call("handle_dialog", { pageId: t.pageId, action: "dismiss" }).catch(() => {});
      t.dialog = false;
    }
    const result = await browser.call(name, { pageId: t.pageId, ...args }, timeoutMs);
    const after = await look();
    if (after.code) return refusal(after.code);
    const all = textOf(result);
    const at = all.indexOf(MARKER);
    if (result?.isError === true || at < 0 || !hasSnapshotLines(all.slice(at))) {
      return { isError: true, text: name === "wait_for" ? "None of those texts appeared in time." : "The page could not be read." };
    }
    const whole = all.slice(at + MARKER.length);
    // The tree says whose it is, and only this tab's own page is handed on: a tree that does not say is nobody's.
    const shown = withoutHash(treeAddress(whole));
    if (!shown || shown !== withoutHash(after.url)) return { isError: true, text: "The page could not be read." };
    const tree = withoutFrames(whole);
    if (detectChallenge(tree.slice(0, 200_000)).challenged) {
      return { isError: true, text: "Not read: the page is a bot challenge. Do not try to pass it." };
    }
    // Whatever was asked, no more of a tree than a round is handed: there is no `full` here.
    return { text: bounded(args.verbose === true && !request.within && !request.find ? tree : reading(tree, request, { offersFull: false })) };
  }

  async function snapshot(args) {
    const request = requestOf(args);
    if (request.error) return { isError: true, text: request.error };
    return read("take_snapshot", args.verbose === true ? { verbose: true } : {}, undefined, request);
  }

  const run = {
    open_page: openPage,
    take_snapshot: snapshot,
    wait_for: (args) => {
      const timeout = Math.min(Math.max(Number(args.timeout) || MAX_WAIT_MS, 100), MAX_WAIT_MS);
      return read("wait_for", { text: args.text, timeout }, timeout + 5000);
    },
    scroll_page: async (args) => {
      const seen = await look();
      if (seen.code) return refusal(seen.code);
      const t = tab;
      const { executionContextId } = await t.cdp.send("Page.createIsolatedWorld", { frameId: t.frame, worldName: "vera-read" });
      const answer = await t.cdp.send("Runtime.evaluate", { expression: scrollScript(args.direction === "up" ? -1 : 1), contextId: executionContextId, returnByValue: true }, { timeoutMs: 5000 });
      return { text: `Scrolled: ${answer.result?.value ?? "done"}. Read the page with take_snapshot.` };
    },
    close_page: async () => {
      await dropOwnTab();
      return { text: "Closed." };
    },
  };

  /** Why a call is not one this mode answers, or null. */
  function badCall(name, args) {
    const found = READ_TOOLS.find((t) => t.name === name);
    if (!found) return `\`${name}\` is not a tool of this browser's read mode, so it was not run.`;
    if (args === null || typeof args !== "object" || Array.isArray(args)) return "The arguments must be an object.";
    const { properties, required = [] } = found.inputSchema;
    const stray = Object.keys(args).find((key) => !(key in properties));
    if (stray) return `\`${name}\` takes no \`${stray}\`, so it was not run.`;
    for (const key of required) if (!(key in args)) return `\`${name}\` needs \`${key}\`.`;
    for (const [key, value] of Object.entries(args)) {
      const { type } = properties[key];
      const fits = type === "array" ? Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string") : typeof value === type;
      if (!fits) return `\`${key}\` must be of type ${type}.`;
    }
    return null;
  }

  async function answer(name, args) {
    const bad = badCall(name, args);
    if (bad) return { isError: true, text: bad };
    if (over) return no(over);
    if (name === "close_page") return run.close_page();
    if (!(await free())) {
      await end("held");
      return no("held");
    }
    let result;
    try {
      result = await run[name](args);
    } catch (err) {
      if (err === HELD) await end("held");
      else log(`${name} failed: ${err.message}`);
      result = { isError: true, text: `\`${name}\` could not be done.` };
    }
    // Asked again: what was read while a person took the screen is not handed on.
    if (!over && !(await free())) await end("held");
    return over === "held" ? no("held") : result;
  }

  // One call at a time: there is one tab.
  let tail = Promise.resolve();
  onLines(process.stdin, (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = msg ?? {};
    if (id === undefined || typeof method !== "string") return;
    if (method === "initialize") {
      reply(id, { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "vera-browser-read", version: "1" } });
    } else if (method === "ping") {
      reply(id, {});
    } else if (method === "tools/list") {
      reply(id, { tools: READ_TOOLS });
    } else if (method === "tools/call") {
      tail = tail.then(async () => {
        const result = await answer(params?.name, params?.arguments ?? {});
        reply(id, { isError: result.isError === true, content: [{ type: "text", text: result.text }] });
      }).catch((err) => log(err.message));
    } else {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "not supported in read mode" } })}\n`);
    }
  });
  let ending = null;
  const shutdown = () => {
    ending ??= end("held").catch(() => {}).finally(() => process.exit(0));
  };
  process.stdin.on("end", shutdown);
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, shutdown);
  return new Promise(() => {});
}

if (process.argv[2] === "--reap" && import.meta.url === pathToFileURL(process.argv[1]).href) reap(process.argv[3]);
