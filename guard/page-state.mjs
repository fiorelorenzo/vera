// What the pages a reading was given up on say of themselves, and closing one of them when the model asks (`mcp-shim.mjs`).
// Nothing here reloads or changes a page: whether a page that answers nothing is closed is the model's call, never the guard's.
//
// Self-contained: this directory is copied alone into the head's image, so it imports `node:` modules and siblings only.
import { openCdp, webPages } from "./page-capture.mjs";

const WAIT_MS = 1000;
const GONE_MS = 2000;

/**
 * Asks a page for a trivial result on its own debugging socket. `silent` is a main thread that is taken (a script) or
 * paused (a dialog); `crashed` is a renderer that is gone, which the browser itself says when the inspector is enabled.
 * @returns {Promise<"answers" | "silent" | "crashed">}
 */
export async function pageState(page) {
  let conn;
  let crashed = false;
  try {
    conn = await openCdp(page.ws.url, { headers: page.ws.headers, connectTimeoutMs: WAIT_MS, onEvent: (method) => { crashed ||= method === "Inspector.targetCrashed"; } });
    await conn.send("Inspector.enable", {}, { timeoutMs: WAIT_MS });
    await conn.send("Runtime.evaluate", { expression: "1" }, { timeoutMs: WAIT_MS });
    return "answers";
  } catch {
    return crashed ? "crashed" : "silent";
  } finally {
    conn?.close();
  }
}

/**
 * Closes one tab through the browser's own endpoint, which needs nothing of the page.
 * @param {{ id: string, ws: { url: string, headers?: Record<string, string> } }} page - one of `webPages`
 * @param {{ cdpUrl: string, token?: string }} opts
 * @returns {Promise<boolean>} true only when the endpoint answered 2xx and the tab is no longer listed
 */
export async function closeTab(page, { cdpUrl, token }) {
  // A container browser's front keeps Chrome's own endpoints behind its raw door.
  const door = new URL(page.ws.url).pathname.startsWith("/cdp-raw/") ? "/cdp-raw" : "";
  try {
    const res = await fetch(`${new URL(cdpUrl).origin}${door}/json/close/${page.id}`, { headers: page.ws.headers, signal: AbortSignal.timeout(WAIT_MS) });
    if (!res.ok) return false;
    for (const until = Date.now() + GONE_MS; Date.now() < until; await new Promise((r) => setTimeout(r, 100))) {
      if (!(await webPages({ cdpUrl, token })).some((other) => other.id === page.id)) return true;
    }
  } catch {
    // Not known to be closed.
  }
  return false;
}
