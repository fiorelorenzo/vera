// Reading bytes out of the person's own Chrome profile over its debugging port, for the browser mount's file tools (`workspace-tools.mjs`):
// one URL fetched with the profile's cookies, or one page printed. Nothing here writes a file or talks to the workspace; it returns Buffers.
//
// The shim already holds this port's address and the mount's bearer (`BROWSER_TOKEN`), and drives the same Chrome through chrome-devtools-mcp, which has neither a
// "save this response" nor a "print to PDF" tool and cuts what `evaluate_script` returns. So the shim opens a page's own debugging socket for the length of one call:
//   - a devbox Chrome names it in `/json/list` (`webSocketDebuggerUrl`);
//   - a container browser's front scrubs it there and keeps the real one behind its raw door, `/cdp-raw/devtools/page/<id>`, which wants the same bearer for the upgrade.
// The bearer goes only to the host and port the mount was started with.
//
// Self-contained: this directory is copied alone into the head's image, so it imports `node:` modules and siblings only (`standalone-mount.test.mjs`).
import { jpegInfo, pdfFromJpegs } from "./image-pdf.mjs";

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const OPEN = 1;
const TARGET_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * One debugging socket: `send(method, params)` resolves with the result or rejects with the protocol's error, `close()` ends it.
 * @param {string} wsUrl
 * @param {{ WebSocketImpl?: typeof WebSocket, headers?: Record<string, string>, connectTimeoutMs?: number, onEvent?: (method: string, params: object) => void }} [options]
 */
export function openCdp(wsUrl, { WebSocketImpl = globalThis.WebSocket, headers, connectTimeoutMs = 5000, onEvent } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocketImpl !== "function") return reject(new Error("this runtime has no WebSocket client, so the browser's debugging port cannot be used (Node 22 or later)"));
    const ws = headers ? new WebSocketImpl(wsUrl, { headers }) : new WebSocketImpl(wsUrl);
    const pending = new Map();
    let nextId = 1;
    let closed = false;
    let opened = false;
    const failAll = (why) => {
      for (const { fail, timer } of pending.values()) {
        clearTimeout(timer);
        fail(new Error(why));
      }
      pending.clear();
    };
    const connectTimer = setTimeout(() => {
      closed = true;
      try {
        ws.close();
      } catch {
        /* not open yet */
      }
      reject(new Error("the browser's debugging port did not accept a connection in time"));
    }, connectTimeoutMs);
    ws.addEventListener("open", () => {
      opened = true;
      clearTimeout(connectTimer);
      resolve({
        send(method, params = {}, { timeoutMs = 30_000 } = {}) {
          if (closed || ws.readyState !== OPEN) return Promise.reject(new Error("the debugging connection is closed"));
          const id = nextId++;
          return new Promise((ok, fail) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              fail(new Error(`${method} was not answered in ${timeoutMs} ms`));
            }, timeoutMs);
            pending.set(id, { ok, fail, timer });
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch (err) {
              clearTimeout(timer);
              pending.delete(id);
              fail(err);
            }
          });
        },
        close() {
          closed = true;
          failAll("the debugging connection was closed");
          try {
            ws.close();
          } catch {
            /* already gone */
          }
        },
      });
    });
    ws.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
      } catch {
        return;
      }
      const entry = Number.isInteger(message?.id) ? pending.get(message.id) : undefined;
      if (!entry) {
        if (typeof message?.method === "string") onEvent?.(message.method, message.params ?? {});
        return;
      }
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.fail(new Error(String(message.error.message ?? "protocol error").slice(0, 200)));
      else entry.ok(message.result ?? {});
    });
    const gone = () => {
      closed = true;
      clearTimeout(connectTimer);
      failAll("the debugging connection was closed");
      if (!opened) reject(new Error("the browser's debugging port refused the connection"));
    };
    ws.addEventListener("close", gone);
    ws.addEventListener("error", gone);
  });
}

/**
 * The web pages the profile has open, each with the socket address to reach it: `{ id, url, title, ws: { url, headers? } }`. Only http(s) pages: a `chrome://` page, a worker
 * and the browser's own UI are not what a file is read through. An address Chrome names on another host is not used, and one the front does not name is built on its raw door only with a bearer.
 * @param {{ cdpUrl: string, token?: string, fetchFn?: typeof fetch, accept?: (url: string) => boolean }} opts `accept` widens which addresses are listed (`read-mode.mjs`)
 */
export async function webPages({ cdpUrl, token, fetchFn = fetch, accept = (url) => /^https?:\/\//i.test(url) }) {
  const base = new URL(cdpUrl);
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = await fetchFn(`${base.origin}/json/list`, { headers, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`the browser's page list answered ${res.status}`);
  const list = await res.json();
  const out = [];
  for (const tab of Array.isArray(list) ? list : []) {
    if (tab?.type !== "page" || typeof tab.id !== "string" || !TARGET_ID.test(tab.id) || typeof tab.url !== "string" || !accept(tab.url)) continue;
    let ws = null;
    if (typeof tab.webSocketDebuggerUrl === "string") {
      try {
        const named = new URL(tab.webSocketDebuggerUrl);
        if ((named.protocol === "ws:" || named.protocol === "wss:") && named.host === base.host) ws = { url: named.href, ...(token ? { headers } : {}) };
      } catch {
        /* not an address */
      }
    } else if (token) {
      ws = { url: `${base.protocol === "https:" ? "wss" : "ws"}://${base.host}/cdp-raw/devtools/page/${tab.id}`, headers };
    }
    if (ws) out.push({ id: tab.id, url: tab.url, title: typeof tab.title === "string" ? tab.title : "", ws });
  }
  return out;
}

/** The header `name` of a response's headers, whatever its case. */
export const headerOf = (headers, name) => {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) if (key.toLowerCase() === wanted && typeof value === "string") return value;
  return undefined;
};

/** The whole of a debugging stream (`IO.read` until `eof`), closed afterwards, refused as soon as it passes `max` bytes. */
async function readStream(conn, handle, max, budgetMs = 120_000) {
  const chunks = [];
  let total = 0;
  const until = Date.now() + budgetMs;
  try {
    for (;;) {
      if (Date.now() > until) throw new Error("reading the file took too long");
      const part = await conn.send("IO.read", { handle, size: 1024 * 1024 }, { timeoutMs: 30_000 });
      const buffer = part.base64Encoded ? Buffer.from(part.data ?? "", "base64") : Buffer.from(part.data ?? "", "utf8");
      total += buffer.length;
      if (total > max) throw new Error(`the file is over the ${max} byte cap`);
      chunks.push(buffer);
      if (part.eof) break;
    }
  } finally {
    await conn.send("IO.close", { handle }, { timeoutMs: 5000 }).catch(() => {});
  }
  return Buffer.concat(chunks, total);
}

/**
 * `url` fetched by the browser with the cookies of the page's own profile (`Network.loadNetworkResource` with credentials, which is not subject to CORS and returns the body as a stream, so
 * a response of any size reaches here whole instead of cut like the text of an `evaluate_script`). Refuses a response with an error status.
 * @returns {Promise<{ status: number, headers: Record<string, string>, bytes: Buffer }>}
 */
export async function fetchWithSession(conn, url, max = MAX_FILE_BYTES) {
  const tree = await conn.send("Page.getFrameTree");
  const frameId = tree?.frameTree?.frame?.id;
  if (typeof frameId !== "string") throw new Error("the page has no frame to load the address in");
  const { resource } = await conn.send("Network.loadNetworkResource", { frameId, url, options: { disableCache: true, includeCredentials: true } }, { timeoutMs: 90_000 });
  const stream = typeof resource?.stream === "string" ? resource.stream : null;
  if (!resource?.success) {
    if (stream) await conn.send("IO.close", { handle: stream }, { timeoutMs: 5000 }).catch(() => {});
    throw new Error(`the browser could not load that address (${resource?.netErrorName ?? resource?.netError ?? "no answer"}${resource?.httpStatusCode ? `, HTTP ${resource.httpStatusCode}` : ""})`);
  }
  const status = Number(resource.httpStatusCode);
  if (!(status >= 200 && status < 300)) {
    if (stream) await conn.send("IO.close", { handle: stream }, { timeoutMs: 5000 }).catch(() => {});
    throw new Error(`that address answered HTTP ${status}: the profile may not be signed in there, or the link is not the file`);
  }
  const bytes = stream ? await readStream(conn, stream, max) : Buffer.alloc(0);
  return { status, headers: resource.headers ?? {}, bytes };
}

/** The page printed by Chrome (`Page.printToPDF`); rejects where Chrome cannot (an older headed one). */
export async function printToPdf(conn, max = MAX_FILE_BYTES) {
  const out = await conn.send("Page.printToPDF", { transferMode: "ReturnAsStream", printBackground: true, preferCSSPageSize: true }, { timeoutMs: 60_000 });
  if (typeof out.stream === "string") return readStream(conn, out.stream, max);
  const bytes = Buffer.from(out.data ?? "", "base64");
  if (bytes.length > max) throw new Error(`the file is over the ${max} byte cap`);
  return bytes;
}

const MAX_PICTURE_PAGES = 30;
const A4_RATIO = 297 / 210;

/**
 * The page as pictures cut to A4 proportions and put in a PDF: `Page.printToPDF` answers "not implemented" in an older headed Chrome, and this is the copy that can still be made there. The tab is
 * brought to the front first (a tab that is not in front never answers a screenshot, docs/develop/servers/browser.md). The caller has already checked that nobody holds the screen.
 */
export async function pictureToPdf(conn, max = MAX_FILE_BYTES) {
  const metrics = await conn.send("Page.getLayoutMetrics");
  const size = metrics.cssContentSize ?? metrics.contentSize;
  const width = Math.min(1600, Math.max(320, Math.ceil(Number(size?.width) || 0)));
  const height = Math.ceil(Number(size?.height) || 0);
  if (!(height > 0)) throw new Error("the page has no size to print");
  const slice = Math.ceil(width * A4_RATIO);
  const pages = Math.ceil(height / slice);
  if (pages > MAX_PICTURE_PAGES) throw new Error(`the page is ${pages} pages long as a picture, over the ${MAX_PICTURE_PAGES} the copy can hold`);
  await conn.send("Page.bringToFront", {}, { timeoutMs: 5000 });
  const jpegs = [];
  for (let i = 0; i < pages; i++) {
    const clip = { x: 0, y: i * slice, width, height: Math.min(slice, height - i * slice), scale: 1 };
    let shot;
    try {
      shot = await conn.send("Page.captureScreenshot", { format: "jpeg", quality: 85, captureBeyondViewport: true, fromSurface: true, clip }, { timeoutMs: 15_000 });
    } catch (err) {
      throw new Error(`the page's picture could not be taken (${err.message})`);
    }
    const jpeg = Buffer.from(shot.data ?? "", "base64");
    if (!jpegInfo(jpeg)) throw new Error("the browser did not return a picture of the page");
    jpegs.push(jpeg);
  }
  const pdf = pdfFromJpegs(jpegs);
  if (pdf.length > max) throw new Error(`the file is over the ${max} byte cap`);
  return pdf;
}
