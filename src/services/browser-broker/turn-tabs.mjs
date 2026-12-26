// Closing the tabs a turn opened, in one browser, over the DevTools Protocol. The broker holds which tab belongs to which
// conversation (the shim tells it, `guard/mcp-shim.mjs`); this is what is done with them when the head says the turn ended.
//
// A tab of the turn closes, and so does a popup it opened, unless somebody typed in it. A tab left on a bot wall closes
// too, whoever opened it: a wall nobody is solving is what raises false alarms days later. A tab that cannot be read stays.

import { frameProbeFn, probeText } from "../../../guard/frames.mjs";
import { detectChallenge } from "../../../guard/challenge-detect.mjs";
import { openCdp } from "../browser-live/cdp-session.mjs";

const READ_TIMEOUT_MS = 3000;

// In-page: whether a field holds words somebody typed. `changed`: an input or textarea that differs from what the page
// served, or an editable block with text. `filled`: any non-empty one, which counts when the voice itself typed into the
// tab, since a framework that mirrors the value into the default hides the difference. Search boxes are not drafts.
const typedFn = `() => {
  const fields = Array.from(document.querySelectorAll("input, textarea")).filter((el) => {
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (el.tagName === "INPUT" && !["text", "email", "tel", "url", "number", "password", "date"].includes(type)) return false;
    return el.value !== "" && el.getAttribute("role") !== "searchbox" && !el.closest('[role="search"]');
  });
  const blocks = Array.from(document.querySelectorAll('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')).some((el) => el.textContent.trim() !== "");
  return { filled: blocks || fields.length > 0, changed: blocks || fields.some((el) => el.value !== el.defaultValue) };
}`;

// Only signals a wall alone has: a captcha widget also sits on ordinary login pages, which must not be closed for it.
const isWall = (signal) => signal.startsWith("phrase:") || signal === "marker:cloudflare";

async function evaluate(cdp, sessionId, fn) {
  const answer = await cdp.send("Runtime.evaluate", { expression: `(${fn})()`, returnByValue: true }, { sessionId, timeoutMs: READ_TIMEOUT_MS });
  return answer?.exceptionDetails ? null : (answer?.result?.value ?? null);
}

// `{ filled, changed, wall }` of a tab, or null when it cannot be read.
async function look(cdp, targetId) {
  let sessionId;
  try {
    ({ sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true }));
    const typed = await evaluate(cdp, sessionId, typedFn);
    const probe = probeText(await evaluate(cdp, sessionId, frameProbeFn));
    if (!typed || probe === null) return null;
    const found = detectChallenge(probe);
    return { ...typed, wall: found.challenged && isWall(found.signal) };
  } catch {
    return null;
  } finally {
    if (sessionId) await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

/**
 * @param {object} cdp `send(method, params, options)` as `cdp-session.mjs` gives it
 * @param {object} tabs
 * @param {Map<string, { typed?: boolean }>} tabs.turn the ending turn's tabs, by target id
 * @param {Set<string>} tabs.spared kept tabs and other conversations' tabs
 * @param {boolean} tabs.walls whether leftover walls are closed too
 * @returns {Promise<{ closed: string[], open: string[] }>} `open`: every page target there was, closed ones included
 */
export async function closeTurnTabs(cdp, { turn, spared, walls }) {
  const { targetInfos = [] } = await cdp.send("Target.getTargets", {});
  const pages = targetInfos.filter((t) => t.type === "page");
  const mine = new Set(pages.filter((t) => turn.has(t.targetId) && !spared.has(t.targetId)).map((t) => t.targetId));
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of pages) {
      if (t.openerId && mine.has(t.openerId) && !mine.has(t.targetId) && !spared.has(t.targetId)) {
        mine.add(t.targetId);
        grew = true;
      }
    }
  }
  const doomed = [];
  for (const t of pages) {
    const own = mine.has(t.targetId);
    if (!own && !(walls && !spared.has(t.targetId) && /^https?:\/\//i.test(t.url))) continue;
    const state = await look(cdp, t.targetId);
    if (!state) continue;
    const drafted = state.changed || (turn.get(t.targetId)?.typed === true && state.filled);
    if (drafted) continue;
    if (own || state.wall) doomed.push(t.targetId);
  }
  // The browser goes with its last window.
  if (doomed.length > 0 && doomed.length === pages.length) await cdp.send("Target.createTarget", { url: "about:blank" });
  const closed = [];
  for (const targetId of doomed) {
    const answer = await cdp.send("Target.closeTarget", { targetId }).catch(() => null);
    if (answer && answer.success !== false) closed.push(targetId);
  }
  return { closed, open: pages.map((t) => t.targetId) };
}

/**
 * The browser's own debugging socket on `cdpPort`. A container browser's front serves it under `prefix` (`/cdp-raw`) and
 * wants the profile's bearer.
 */
export async function openBrowserCdp(cdpPort, { authorization = null, prefix = "" } = {}) {
  const headers = authorization ? { authorization } : undefined;
  const res = await fetch(`http://127.0.0.1:${cdpPort}${prefix}/json/version`, { headers, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`the debugging port ${cdpPort} answered ${res.status}`);
  const { webSocketDebuggerUrl } = await res.json();
  if (typeof webSocketDebuggerUrl !== "string") throw new Error("the browser did not name its debugging socket");
  return openCdp(webSocketDebuggerUrl, { headers });
}
