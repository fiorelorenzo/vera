// The container's own talk to its Chrome: the HTTP endpoints and one command over the browser's websocket. Used by front.mjs (the doors) and runtime.mjs (the change
// between a headless shell and a headed Chrome). Chrome listens on the container's own loopback only.

/** @param {string} cdpUrl e.g. `http://127.0.0.1:9222` */
export function createCdp(cdpUrl, { callMs = 20_000 } = {}) {
  async function get(path, timeoutMs = 3000) {
    const res = await fetch(`${cdpUrl}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`CDP ${path} answered ${res.status}`);
    return res.json();
  }

  /** One command to the browser over its own websocket: `{ result }` or `{ error }` for what Chrome said; throws when it could not be asked. */
  async function call(method, params = {}) {
    const { webSocketDebuggerUrl } = await get("/json/version");
    const ws = new WebSocket(webSocketDebuggerUrl);
    try {
      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error("could not open the browser's debugging socket"));
      });
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${method} timed out`)), callMs);
        ws.onclose = () => reject(new Error("the browser closed the socket"));
        ws.onmessage = (event) => {
          let msg;
          try {
            msg = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (msg.id !== 1) return;
          clearTimeout(timer);
          resolve(msg.error ? { error: { message: String(msg.error.message ?? "refused") } } : { result: msg.result ?? {} });
        };
        ws.send(JSON.stringify({ id: 1, method, params }));
      });
    } finally {
      ws.close();
    }
  }

  return { get, call };
}
