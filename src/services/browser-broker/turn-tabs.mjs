// Closing the tabs a turn opened, in one browser, over the DevTools Protocol. The broker holds which tab belongs to which
// conversation (the shim tells it, `guard/mcp-shim.mjs`); this is what is done with them when the head says the turn ended.
//
// A tab of the turn closes, and so does a popup it opened, unless it holds something a person or the voice put there. A tab left on a bot wall closes
// too, whoever opened it: a wall nobody is solving is what raises false alarms days later. A tab that cannot be read stays.

import { frameProbeFn, probeText } from "../../../guard/frames.mjs";
import { detectChallenge } from "../../../guard/challenge-detect.mjs";
import { openCdp } from "../browser-live/cdp-session.mjs";

const READ_TIMEOUT_MS = 3000;

// In-page: whether the page, or a frame of its own site in it, holds something somebody put there. `changed`: a field
// that differs from what the page served (words, a chosen file, a ticked box, a picked option) or an editable block with
// text. `filled`: any non-empty text field too, which counts when the voice itself typed into the tab, since a framework
// that mirrors the value into the default hides the difference. Search boxes are not drafts.
const typedFn = `() => {
  const docs = [document];
  for (let i = 0; i < docs.length && docs.length < 30; i++) {
    for (const frame of docs[i].querySelectorAll("iframe")) if (frame.contentDocument) docs.push(frame.contentDocument);
  }
  let filled = false;
  let changed = false;
  for (const doc of docs) {
    for (const el of doc.querySelectorAll("input, textarea")) {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "file") changed ||= el.files.length > 0;
      else if (type === "checkbox" || type === "radio") changed ||= el.checked !== el.defaultChecked;
      else if (el.tagName === "INPUT" && !["text", "email", "tel", "url", "number", "password", "date"].includes(type)) continue;
      else if (el.value !== "" && el.getAttribute("role") !== "searchbox" && !el.closest('[role="search"]')) {
        filled = true;
        changed ||= el.value !== el.defaultValue;
      }
    }
    for (const el of doc.querySelectorAll("select")) {
      const served = [...el.options].findIndex((o) => o.defaultSelected);
      changed ||= el.multiple ? [...el.options].some((o) => o.selected !== o.defaultSelected) : el.selectedIndex !== Math.max(served, 0);
    }
    const editable = doc.querySelectorAll('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
    changed ||= [...editable].some((el) => el.textContent.trim() !== "");
  }
  return { filled: filled || changed, changed };
}`;

// Only signals a wall alone has: a captcha widget also sits on ordinary login pages, which must not be closed for it.
const isWall = (signal) => signal.startsWith("phrase:") || signal === "marker:cloudflare";

async function evaluate(cdp, sessionId, fn) {
  const answer = await cdp.send("Runtime.evaluate", { expression: `(${fn})()`, returnByValue: true }, { sessionId, timeoutMs: READ_TIMEOUT_MS });
  return answer?.exceptionDetails ? null : (answer?.result?.value ?? null);
}

async function read(cdp, targetId, fn) {
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  try {
    const answer = await evaluate(cdp, sessionId, fn);
    if (answer === null) throw new Error("the page could not be read");
    return answer;
  } finally {
    await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

// `{ filled, changed, wall }` of a tab, the frames of other sites inside it (`frames`) included, or null when it cannot be read.
async function look(cdp, targetId, frames) {
  try {
    const typed = await read(cdp, targetId, typedFn);
    for (const frame of frames) {
      const inner = await read(cdp, frame, typedFn);
      typed.filled ||= inner.filled;
      typed.changed ||= inner.changed;
    }
    const probe = probeText(await read(cdp, targetId, frameProbeFn));
    if (probe === null) return null;
    const found = detectChallenge(probe);
    return { ...typed, wall: found.challenged && isWall(found.signal) };
  } catch {
    return null;
  }
}

/**
 * @param {object} cdp `send(method, params, options)` as `cdp-session.mjs` gives it
 * @param {object} tabs
 * @param {Map<string, { typed?: boolean }>} tabs.turn the ending turn's tabs, by target id
 * @param {Set<string>} tabs.spared kept tabs and other conversations' tabs
 * @param {boolean} tabs.walls whether leftover walls are closed too
 * @param {() => boolean} [tabs.current] false once a new turn of the conversation has started: nothing more is closed
 * @returns {Promise<{ closed: string[], open: string[] }>} `open`: every page target there was, closed ones included
 */
export async function closeTurnTabs(cdp, { turn, spared, walls, current = () => true }) {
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
  // A frame of another site is a target of its own, under its page or under a frame of it.
  const framesOf = (id) => targetInfos.filter((t) => t.type === "iframe" && t.parentId === id).flatMap((t) => [t.targetId, ...framesOf(t.targetId)]);
  const doomed = [];
  for (const t of pages) {
    const own = mine.has(t.targetId);
    if (!own && !(walls && !spared.has(t.targetId) && /^https?:\/\//i.test(t.url))) continue;
    const state = await look(cdp, t.targetId, framesOf(t.targetId));
    if (!state) continue;
    const drafted = state.changed || (turn.get(t.targetId)?.typed === true && state.filled);
    if (drafted) continue;
    if (own || state.wall) doomed.push(t.targetId);
  }
  const closed = [];
  // The browser goes with its last window.
  if (doomed.length > 0 && doomed.length === pages.length && current()) await cdp.send("Target.createTarget", { url: "about:blank" });
  for (const targetId of doomed) {
    if (!current()) break;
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
