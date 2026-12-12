// What a running browser shows of its sign-ins, read over the DevTools Protocol, for the Settings area's account detection (LOR-775).
// Read-only: `Storage.getCookies` and `Target.getTargets`, nothing that changes the browser.
//
// A cookie leaves here as `{ domain, name, path, secure, httpOnly, expires }` and nothing else: its value is never copied out of the browser's answer,
// so no caller, log line or record downstream can hold one. A page leaves as its address and title (the one source of the account a site shows
// in its tab) and the caller keeps only what it derives from them, never the page itself; no page is read, only the tab list.
import { openCdp } from "./cookie-inject.mjs";
import { metaOf, pagesOf } from "./cookie-meta.mjs";

/** @typedef {import("./cookie-meta.mjs").SessionCookie} SessionCookie
 * @typedef {import("./cookie-meta.mjs").SessionPage} SessionPage
 * @typedef {{ up: boolean, cookies: SessionCookie[], pages: SessionPage[] }} SessionRead  up: false means the browser is not running, so there is nothing to read and the other two are empty. */

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Over any way of sending one CDP command (`send(method, params)` answers `{ result }` or `{ error }`): the container harness's `POST /cdp`.
 * The cookie list is required (an error is thrown, never a half answer); the tab list is best effort and empty when the browser will not give it.
 * @param {{ send: (method: string, params?: object) => Promise<{ result?: any, error?: any }> }} input
 * @returns {Promise<SessionRead>}
 */
export async function readSessionVia({ send }) {
  const stored = await send("Storage.getCookies");
  if (stored.error) throw new Error("the browser would not list its cookies");
  let pages = [];
  try {
    const targets = await send("Target.getTargets");
    if (!targets.error) pages = pagesOf(targets.result?.targetInfos);
  } catch {
    pages = [];
  }
  return { up: true, cookies: metaOf(stored.result?.cookies), pages };
}

/**
 * @param {{ cdpUrl: string, timeoutMs?: number, WebSocketImpl?: typeof WebSocket, fetchImpl?: typeof fetch }} input
 * @returns {Promise<SessionRead>}
 */
export async function readSession({ cdpUrl, timeoutMs = DEFAULT_TIMEOUT_MS, WebSocketImpl = globalThis.WebSocket, fetchImpl = fetch }) {
  const version = await (await fetchImpl(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
  if (typeof version?.webSocketDebuggerUrl !== "string") throw new Error("the browser did not name its debugging socket");
  const cdp = await openCdp(version.webSocketDebuggerUrl, { timeoutMs, WebSocketImpl });
  try {
    return await readSessionVia({ send: cdp.send });
  } finally {
    cdp.close();
  }
}
