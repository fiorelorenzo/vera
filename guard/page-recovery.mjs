// Freeing the browser server from a page that answers nothing, after the shim gave a reading of it up (`mcp-shim.mjs`).
//
// chrome-devtools-mcp runs one call at a time and cannot be told to drop one, so a call that waits on a dead page holds
// every later call until puppeteer's own 180 s. Measured on Chrome 158 (docs/develop/servers/browser.md, "A page that cannot be read"):
// a crashed renderer and a dialog opened before the server attached are both let go by a reload from outside; an endless script
// ignores a reload, a navigation and `Page.crash`, and only closing its tab lets go of it.
//
// Self-contained: this directory is copied alone into the head's image, so it imports `node:` modules and siblings only.
import { openCdp, webPages } from "./page-capture.mjs";

const PROBE_MS = 1000;
// A reload that frees a page does so at once; one still unanswered after this is asked again before anything is closed.
const RELOAD_WAIT_MS = 1500;
const CLOSE_WAIT_MS = 1000;

/** Sends one command on the page's own socket and waits at most `PROBE_MS`; false when it was not answered. */
async function ask(page, method, params, onEvent) {
  let conn;
  try {
    conn = await openCdp(page.ws.url, { headers: page.ws.headers, connectTimeoutMs: PROBE_MS, onEvent });
    // The browser answers `Inspector.enable` itself, and says with it that a renderer is gone.
    if (onEvent) await conn.send("Inspector.enable", {}, { timeoutMs: PROBE_MS });
    await conn.send(method, params, { timeoutMs: PROBE_MS });
    return true;
  } catch {
    return false;
  } finally {
    conn?.close();
  }
}

// What a page's main thread answers when it is free: `null`, or the page with whether its renderer is gone.
async function probe(page) {
  let crashed = false;
  const answered = await ask(page, "Runtime.evaluate", { expression: "1" }, (method) => {
    if (method === "Inspector.targetCrashed") crashed = true;
  });
  return answered ? null : { page, crashed };
}

async function closeTab(page) {
  const socket = new URL(page.ws.url);
  // A container browser's front keeps Chrome's own endpoints behind its raw door.
  const door = socket.pathname.startsWith("/cdp-raw/") ? "/cdp-raw" : "";
  await fetch(`${socket.protocol === "wss:" ? "https" : "http"}://${socket.host}${door}/json/close/${page.id}`, { headers: page.ws.headers, signal: AbortSignal.timeout(PROBE_MS) }).catch(() => {});
}

/**
 * Looks for the pages that answer nothing and frees the browser server from them: each is reloaded, and one still stuck while
 * the server is still held is closed.
 * @param {{ cdpUrl: string, token?: string, released: (ms: number) => Promise<boolean> }} opts - `released` waits at most `ms` for the call the server is on to be answered
 * @returns {Promise<null | "crashed" | "reloaded" | "closed">} null when every page answers
 */
export async function unstick({ cdpUrl, token, released }) {
  const stuck = (await Promise.all((await webPages({ cdpUrl, token })).map(probe))).filter(Boolean);
  if (stuck.length === 0) return null;
  await Promise.all(stuck.map(({ page }) => ask(page, "Page.reload", {})));
  const freed = stuck.some(({ crashed }) => crashed) ? "crashed" : "reloaded";
  if (await released(RELOAD_WAIT_MS)) return freed;
  let closed = false;
  for (const { page } of stuck) {
    // One that answers again after the reload is left alone.
    if ((await probe(page)) === null) continue;
    await closeTab(page);
    closed = true;
    if (await released(CLOSE_WAIT_MS)) break;
  }
  return closed ? "closed" : freed;
}
