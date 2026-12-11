// Test support, not shipped: a stand-in for one Chrome's debugging port, faithful where `cookie-inject.mjs` touches it.
//
//   - HTTP: `/json/version` with the browser's WebSocket address, `/json/list` (the tabs of `pages`, each with its own address) and `PUT /json/new?<url>`, which opens
//     a tab (`opened` lists the addresses asked for, `pages` gets the tab) the way a real Chrome does for a client that is let in;
//   - WebSocket (a minimal RFC 6455 server: the runtime has a client and no server): `Storage.setCookies` and
//     `Storage.getCookies` over an in-memory store, with the rules of the real thing that the importer depends on:
//       * `SameSite=None` on a cookie that is not Secure is refused, and a refusal fails the WHOLE call (all or nothing);
//       * a `__Host-` cookie sent with a `domain` is accepted and silently dropped (Chrome's prefix rule); sent with a
//         `url` it is stored host-only;
//       * a name in `refuse` fails the call it is in, a name in `drop` is accepted and silently not stored;
//   - `Target.getTargets`: the tabs of `pages`, each under an id of its own that stays when another tab closes; `Target.closeTarget` closes one (it leaves `pages`; `closeCalls` lists the ids asked for)
//     and `Target.createTarget` opens one;
//   - every `Storage.setCookies` call received, every `PUT /json/new` (`opened`) and every WebSocket upgrade (`upgrades`), so a test can prove what reached the browser.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(text) {
  const payload = Buffer.from(text);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), Buffer.alloc(8)]);
  if (n >= 65536) head.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([head, payload]);
}

function parseFrames(buffer) {
  const messages = [];
  let at = 0;
  while (buffer.length - at >= 2) {
    const opcode = buffer[at] & 0x0f;
    let length = buffer[at + 1] & 0x7f;
    let offset = at + 2;
    if (length === 126) {
      if (buffer.length - offset < 2) break;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length - offset < 8) break;
      length = Number(buffer.readBigUInt64BE(offset));
      offset += 8;
    }
    if (buffer.length - offset < 4 + length) break;
    const mask = buffer.subarray(offset, offset + 4);
    const data = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    messages.push({ opcode, text: data.toString("utf8") });
    at = offset + 4 + length;
  }
  return { messages, rest: buffer.subarray(at) };
}

/** @param {{ refuse?: string[], drop?: string[], port?: number, pages?: Array<{ url: string, title: string, type?: string }> }} [options] `pages` are the open tabs `Target.getTargets` lists (mutate the array to open and close one). */
export async function startFakeChrome({ refuse = [], drop = [], port = 0, pages = [] } = {}) {
  const store = new Map(); // `${domain}|${name}|${path}` -> the cookie as Chrome lists it
  const setCalls = []; // the `cookies` array of every Storage.setCookies call
  const opened = []; // the addresses `PUT /json/new` was asked to open
  const upgrades = []; // the request target of every WebSocket upgrade it accepted
  const sockets = new Set();
  const closeCalls = []; // the target id of every Target.closeTarget call
  const ids = new Map(); // a tab -> the id it keeps for as long as it is open
  const idOf = (page) => {
    if (!ids.has(page)) ids.set(page, `T${ids.size}`);
    return ids.get(page);
  };

  // Like the real thing, the addresses it hands out are built from the Host header of the request.
  const server = createServer((req, res) => {
    const json = (value) => {
      res.writeHead(200, { "content-type": "application/json; charset=UTF-8" });
      res.end(JSON.stringify(value));
    };
    if (req.url === "/json/version") return json({ Browser: "Chrome/155", webSocketDebuggerUrl: `ws://${req.headers.host}/devtools/browser/FAKE` });
    if (req.url === "/json/list") return json(pages.map((p) => ({ id: idOf(p), type: "page", ...p, webSocketDebuggerUrl: `ws://${req.headers.host}/devtools/page/${idOf(p)}`, devtoolsFrontendUrl: `/devtools/inspector.html?ws=${req.headers.host}/devtools/page/${idOf(p)}` })));
    if (req.method === "PUT" && req.url.startsWith("/json/new?")) {
      const url = decodeURIComponent(req.url.slice("/json/new?".length));
      opened.push(url);
      pages.push({ url, title: url });
      const page = pages[pages.length - 1];
      return json({ id: idOf(page), type: "page", url, webSocketDebuggerUrl: `ws://${req.headers.host}/devtools/page/${idOf(page)}` });
    }
    res.writeHead(404).end();
  });

  function setCookies(cookies) {
    setCalls.push(cookies);
    for (const c of cookies) {
      if (refuse.includes(c.name)) return { error: { code: -32000, message: "Invalid cookie fields" } };
      if (c.sameSite === "None" && c.secure !== true) return { error: { code: -32000, message: "Invalid cookie fields" } };
      if (typeof c.name !== "string" || c.name === "" || (c.domain === undefined && c.url === undefined)) return { error: { code: -32000, message: "Invalid cookie fields" } };
    }
    for (const c of cookies) {
      if (drop.includes(c.name)) continue;
      if (c.name.startsWith("__Host-") && c.domain !== undefined) continue;
      const domain = c.domain ?? new URL(c.url).hostname;
      store.set(`${domain}|${c.name}|${c.path}`, { name: c.name, value: c.value, domain, path: c.path, secure: c.secure === true, httpOnly: c.httpOnly === true, sameSite: c.sameSite, expires: c.expires ?? -1 });
    }
    return {};
  }

  function answer({ method, params }) {
    if (method === "Storage.setCookies") return setCookies(params.cookies ?? []);
    if (method === "Storage.getCookies") return { result: { cookies: [...store.values()] } };
    if (method === "Target.getTargets") return { result: { targetInfos: pages.map((p) => ({ targetId: idOf(p), type: "page", attached: false, ...p })) } };
    if (method === "Target.closeTarget") {
      closeCalls.push(params.targetId);
      const at = pages.findIndex((p) => idOf(p) === params.targetId);
      if (at < 0) return { error: { code: -32602, message: "No target with given id found" } };
      pages.splice(at, 1);
      return { result: { success: true } };
    }
    if (method === "Target.createTarget") {
      pages.push({ url: params.url, title: params.url });
      return { result: { targetId: idOf(pages[pages.length - 1]) } };
    }
    return { error: { code: -32601, message: `'${method}' wasn't found` } };
  }

  server.on("upgrade", (req, socket) => {
    upgrades.push(req.url);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}${GUID}`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      const parsed = parseFrames(Buffer.concat([pending, chunk]));
      pending = parsed.rest;
      for (const m of parsed.messages) {
        if (m.opcode === 0x8) return socket.end();
        if (m.opcode !== 0x1) continue;
        const msg = JSON.parse(m.text);
        const out = answer(msg);
        socket.write(frame(JSON.stringify({ id: msg.id, ...(out.error ? { error: out.error } : { result: out.result ?? {} }) })));
      }
    });
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    store,
    setCalls,
    opened,
    upgrades,
    closeCalls,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
