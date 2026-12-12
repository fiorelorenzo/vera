// LOR-601: a small Chrome DevTools Protocol client over one WebSocket, for the live browser panel's reader
// (`live-reader.mjs`). It only ever speaks to a loopback debugging port, sends commands and waits for their answers;
// it does not subscribe to events and it opens nothing but its own socket.
//
// `send` rejects after `timeoutMs` and forgets the command. That is the point: `Page.captureScreenshot` of a tab that
// is not the one in front is never answered (docs/servers/browser.md, LOR-599), so a caller must be able to give up on
// one without leaving its connection waiting forever.

const OPEN = 1;

/**
 * @param {string} wsUrl - a `ws://127.0.0.1:<port>/devtools/browser/<id>` address from `/json/version` (a container browser's: `/cdp-raw/devtools/browser/<id>` from its raw door)
 * @param {object} [options]
 * @param {typeof WebSocket} [options.WebSocketImpl]
 * @param {number} [options.connectTimeoutMs]
 * @param {Record<string, string>} [options.headers] - sent with the upgrade (a container browser's front wants `Authorization: Bearer ...` there)
 * @returns {Promise<{ send: (method: string, params?: object, options?: { sessionId?: string, timeoutMs?: number }) => Promise<any>, close: () => void, readonly closed: boolean }>}
 */
export function openCdp(wsUrl, { WebSocketImpl = globalThis.WebSocket, connectTimeoutMs = 2000, headers } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocketImpl !== "function") return reject(new Error("no WebSocket in this runtime"));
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
        // Not open yet.
      }
      reject(new Error("the debugging port did not accept a connection in time"));
    }, connectTimeoutMs);

    ws.addEventListener("open", () => {
      opened = true;
      clearTimeout(connectTimer);
      resolve({
        send(method, params = {}, { sessionId, timeoutMs = 5000 } = {}) {
          if (closed || ws.readyState !== OPEN) return Promise.reject(new Error("the debugging connection is closed"));
          const id = nextId++;
          return new Promise((ok, fail) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              fail(new Error(`${method} was not answered in ${timeoutMs} ms`));
            }, timeoutMs);
            pending.set(id, { ok, fail, timer });
            try {
              ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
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
            // Already gone.
          }
        },
        get closed() {
          return closed || ws.readyState !== OPEN;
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
      if (!Number.isInteger(message?.id)) return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.fail(new Error(String(message.error.message ?? "protocol error").slice(0, 200)));
      else entry.ok(message.result ?? {});
    });

    const gone = () => {
      closed = true;
      clearTimeout(connectTimer);
      failAll("the debugging connection was closed");
      if (!opened) reject(new Error("the debugging port refused the connection"));
    };
    ws.addEventListener("close", gone);
    ws.addEventListener("error", gone);
  });
}
