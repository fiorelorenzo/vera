// Test support for the live browser reader, not shipped: a stand-in for one Chrome profile's debugging port, faithful where the live
// reader (`live-reader.mjs`) touches it.
//
//   - HTTP: `/json/version` (with the browser's WebSocket address) and `/json/list` (the page targets plus one
//     `browser_ui` target the reader must ignore);
//   - WebSocket (a minimal RFC 6455 server, the runtime has a client and no server): the flattened-session commands the
//     reader sends, `Target.attachToTarget`, `Runtime.evaluate` (the visibility read and the frame probe, whose answer is
//     built from the tab's fields), `Page.getNavigationHistory` and `Page.captureScreenshot`;
//   - the behaviour that decides the design: a screenshot of a tab that is not the visible one is NEVER answered,
//     and a tab can be told to hang on any screenshot;
//   - every command received, in order, so a test can prove which ones the reader sends and that it sends nothing that
//     opens, closes, focuses or navigates a tab.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
// Not a real image: the first bytes of a JPEG are all `imageKind` reads.
export const FAKE_JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fake page picture")]);

export function frame(text) {
  const payload = Buffer.from(text);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), Buffer.alloc(8)]);
  if (n >= 65536) head.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([head, payload]);
}

/** Splits the masked client frames out of `buffer`; returns the text messages and what is left. */
export function parseFrames(buffer) {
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

/**
 * @param {{ tabs: Array<object>, front?: { token: string } }} options - each tab: `{ id, title, url, faviconUrl?, visible, focused?, history?: { currentIndex, entries }, passwordFilled?, text?, extras?, hangShot?, noProbe?, shot? }` (`shot`: the bytes a screenshot answers, default `FAKE_JPEG`).
 *   `front: { token }` makes the port a container browser's front instead of a devbox Chrome: every request and every upgrade needs `Authorization: Bearer <token>`, `/json/version` names no websocket,
 *   and the socket is reachable only through `/cdp-raw`.
 */
export async function startFakeChrome({ tabs, front = null }) {
  const commands = []; // { method, sessionId, params }
  const refused = []; // front mode: { url, code } of every request the front turned away
  const upgrades = []; // front mode: { url, authorization, watch } of every socket the front admitted
  const sockets = new Set();
  const byId = (id) => tabs.find((t) => t.id === id);
  const bySession = (sessionId) => byId(String(sessionId ?? "").replace(/^S-/, ""));
  let connections = 0;
  // Read once the server listens: a poll that lands while `close()` runs would find `server.address()` null and throw inside the handler,
  // leaving its fetch unanswered, likely until undici's 300-second timeout (live-logos.test.mjs hung about that long on CI, 2026-12-02).
  let port = 0;

  const server = createServer((req, res) => {
    const send = (body) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!port) return res.writeHead(503).end();
    const tabList = () => [
      ...tabs.map((t) => ({ id: t.id, type: "page", title: t.title, url: t.url, ...(t.faviconUrl ? { faviconUrl: t.faviconUrl } : {}), webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.id}` })),
      { id: "BROWSERUI00000000000000000000000", type: "browser_ui", title: "Omnibox Popup", url: "chrome://omnibox-popup.top-chrome/" },
    ];
    if (front) {
      // The container front: every door wants the bearer, `/json/version` and `/json/list` are scrubbed of websocket addresses, and the
      // raw door (`/cdp-raw`) names the address of the socket it proxies, on the Host the caller used.
      if (req.headers.authorization !== `Bearer ${front.token}`) {
        refused.push({ url: req.url, code: 401 });
        return res.writeHead(401).end();
      }
      if (req.url === "/json/version") return send({ Browser: "Chrome/155" });
      if (req.url === "/json/list") return send(tabList().map(({ webSocketDebuggerUrl, ...t }) => t));
      if (req.url === "/cdp-raw/json/version") return send({ Browser: "Chrome/155", webSocketDebuggerUrl: `ws://${req.headers.host}/cdp-raw/devtools/browser/FAKE` });
      return res.writeHead(404).end();
    }
    if (req.url === "/json/version") return send({ Browser: "Chrome/155", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/FAKE` });
    if (req.url === "/json/list") return send(tabList());
    res.writeHead(404).end();
  });

  function answer(msg) {
    const { method, params, sessionId } = msg;
    const tab = bySession(sessionId);
    switch (method) {
      case "Target.attachToTarget":
        return byId(params.targetId) ? { sessionId: `S-${params.targetId}` } : { error: "No target with given id found" };
      case "Page.getNavigationHistory":
        return tab?.history ?? { currentIndex: 0, entries: [{ id: 1, url: tab?.url ?? "", title: tab?.title ?? "" }] };
      case "Runtime.evaluate":
        if (!tab) return { error: "Session with given id not found" };
        if (String(params.expression).includes("document.visibilityState")) return { result: { type: "object", value: { visibility: tab.visible ? "visible" : "hidden", focused: tab.focused === true } } };
        if (String(params.expression).includes("processorFrame")) {
          // The privacy read: fields a tab can be told to have, and where the tab is now (`hrefNow` moves it after the list was read).
          if (tab.noPrivacyProbe) return { result: { type: "undefined" } };
          return { result: { type: "object", value: { otp: tab.otp === true, card: tab.card === true, processorFrame: tab.processorFrame === true, href: tab.hrefNow ?? tab.url, title: tab.titleNow ?? tab.title } } };
        }
        if (String(params.expression).includes("passwordFilled")) {
          if (tab.noProbe) return { result: { type: "undefined" } };
          return { result: { type: "object", value: { title: tab.title, text: tab.text ?? "A page.", extras: tab.extras ?? "", passwordFilled: tab.passwordFilled === true, host: new URL(tab.url).host } } };
        }
        return { error: "unexpected expression" };
      case "Page.captureScreenshot":
        // The measured behaviour: a tab that is not in front is never answered. `hangShot` makes the front one hang too.
        if (!tab || !tab.visible || tab.hangShot) return null;
        return { data: (tab.shot ?? FAKE_JPEG).toString("base64") };
      default:
        return { error: `unexpected method ${method}` };
    }
  }

  server.on("upgrade", (req, socket) => {
    if (front) {
      // A container browser's front: Chrome's sockets only behind `/cdp-raw`, and only with the bearer.
      const refuse = (code) => {
        refused.push({ url: req.url, code });
        socket.end(`HTTP/1.1 ${code} Refused\r\nConnection: close\r\n\r\n`);
      };
      if (!req.url.startsWith("/cdp-raw/devtools/")) return refuse(404);
      if (req.headers.authorization !== `Bearer ${front.token}`) return refuse(401);
      upgrades.push({ url: req.url, authorization: req.headers.authorization, watch: req.headers["x-vera-watch"] === "1" });
    }
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}${GUID}`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      const parsed = parseFrames(Buffer.concat([pending, chunk]));
      pending = parsed.rest;
      for (const { opcode, text } of parsed.messages) {
        if (opcode === 8) return socket.end();
        if (opcode !== 1) continue;
        const msg = JSON.parse(text);
        commands.push({ method: msg.method, sessionId: msg.sessionId, params: msg.params });
        const result = answer(msg);
        if (result === null) continue; // never answered
        socket.write(frame(JSON.stringify(result.error ? { id: msg.id, error: { message: result.error } } : { id: msg.id, result })));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  return {
    port,
    tabs,
    commands,
    get connections() {
      return connections;
    },
    methods: () => commands.map((c) => c.method),
    refused,
    upgrades,
    async close() {
      for (const s of sockets) s.destroy();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      port = 0;
      await closed;
    },
  };
}
