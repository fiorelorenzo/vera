// Test support for the browser mount's file tools, not shipped: one Chrome profile's debugging port with real WebSocket page sockets, faithful where
// `page-capture.mjs` touches it.
//
//   - HTTP `/json/list`: the open pages. A devbox Chrome names each page's websocket there; with `front: { token }` the port is a container browser's front instead: every request and every upgrade
//     needs `Authorization: Bearer <token>`, the list names no websocket, and a page socket is only reachable at `/cdp-raw/devtools/page/<id>`.
//   - the commands the tools send: `Page.getFrameTree`, `Network.loadNetworkResource`, `IO.read` and `IO.close` (streams are read in 64 KiB parts, as Chrome's are), `Page.printToPDF`,
//     `Page.getLayoutMetrics`, `Page.bringToFront` and `Page.captureScreenshot`.
//   - what decides the design: the profile's cookie jar. `resources` maps an address to `{ body, status?, headers?, cookie? }`; a resource with `cookie: "sid=abc"` answers 403 unless the jar holds that
//     cookie, so a byte-identical file proves the browser fetched it with the profile's session and not the shim.
//   - `probes`: what the page's own read answers each time it is asked (`Runtime.evaluate`), over a clean page; `{ passwordFilled: true }` or a challenge's text changes one answer.
//   - `printable: false` makes `Page.printToPDF` answer "PrintToPDF is not implemented", which is what an older headed Chrome does.
//   - `stuck`: pages whose main thread answers nothing, by id (`"busy"`, `"dialog"` or `"crashed"`), as measured on Chrome: `Runtime.evaluate` is never answered and `Inspector.enable` says of a crashed
//     one that it crashed. `/json/close/<id>` (on a front, `/cdp-raw/json/close/<id>`) closes a tab whatever its state and `onClose(id)` is told; `close: "refused"` answers 500 and `close: "ignored"`
//     answers 200 and leaves the tab listed.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { frame, parseFrames } from "../src/services/browser-live/fake-cdp.fixture.mjs";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PART = 64 * 1024;

/** The smallest buffer `jpegInfo` reads as a JPEG of this size (start of image, one baseline frame header, end of image). */
export const fakeJpeg = (width, height) => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]);

/**
 * @param {{ pages: Array<{ id: string, url: string, title?: string }>, resources?: Record<string, { body: Buffer, status?: number, headers?: Record<string, string>, cookie?: string }>, cookies?: string[], printable?: boolean, printed?: Buffer, content?: { width: number, height: number }, probes?: object[], front?: { token: string } | null }} options
 */
export async function startFakeProfile({ pages, resources = {}, cookies = [], printable = true, printed = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(2048, 1)]), content = { width: 800, height: 2000 }, probes = [], front = null, stuck = {}, close = "works", onClose = () => {} }) {
  const closed = [];
  const commands = [];
  const upgrades = [];
  const sockets = new Set();
  const streams = new Map();
  let nextStream = 1;
  let reads = 0;
  let port = 0;
  const pageById = (id) => pages.find((p) => p.id === id);

  const server = createServer((req, res) => {
    if (!port) return res.writeHead(503).end();
    if (front && req.headers.authorization !== `Bearer ${front.token}`) return res.writeHead(401).end();
    const closing = (front ? /^\/cdp-raw\/json\/close\/([A-Za-z0-9_-]+)$/ : /^\/json\/close\/([A-Za-z0-9_-]+)$/).exec(req.url);
    if (closing && pageById(closing[1])) {
      if (close === "refused") return res.writeHead(500).end();
      if (close === "works") {
        pages.splice(pages.indexOf(pageById(closing[1])), 1);
        closed.push(closing[1]);
        delete stuck[closing[1]];
        onClose(closing[1]);
      }
      return res.writeHead(200).end("Target is closing");
    }
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify([
        ...pages.map((p) => ({ id: p.id, type: "page", title: p.title ?? "", url: p.url, ...(front ? {} : { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${p.id}` }) })),
        { id: "WORKER00000000000000000000000000", type: "service_worker", title: "", url: "https://example.com/sw.js" },
        { id: "CHROMEUI0000000000000000000000000", type: "page", title: "Settings", url: "chrome://settings/" },
      ]));
    }
    res.writeHead(404).end();
  });

  function open(data, base64 = true) {
    const handle = String(nextStream++);
    streams.set(handle, { data, at: 0, base64 });
    return handle;
  }

  function answer(msg, pageId, send) {
    const { method, params } = msg;
    switch (method) {
      case "Inspector.enable":
        if (stuck[pageId] === "crashed") send({ method: "Inspector.targetCrashed", params: {} });
        return {};
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "FRAME1" } } };
      case "Network.loadNetworkResource": {
        const wanted = resources[params.url];
        if (!wanted) return { resource: { success: false, netError: -105, netErrorName: "net::ERR_NAME_NOT_RESOLVED" } };
        const blocked = wanted.cookie && !cookies.includes(wanted.cookie);
        const status = blocked ? 403 : (wanted.status ?? 200);
        return { resource: { success: true, httpStatusCode: status, headers: { "content-type": "application/pdf", ...wanted.headers }, stream: open(blocked ? Buffer.from("forbidden") : wanted.body) } };
      }
      case "IO.read": {
        const s = streams.get(params.handle);
        if (!s) return { error: "Invalid stream handle" };
        const part = s.data.subarray(s.at, s.at + PART);
        s.at += part.length;
        return { data: part.toString("base64"), base64Encoded: true, eof: s.at >= s.data.length };
      }
      case "IO.close":
        streams.delete(params.handle);
        return {};
      case "Page.printToPDF":
        return printable ? { data: "", stream: open(printed) } : { error: "PrintToPDF is not implemented" };
      case "Runtime.evaluate": {
        if (stuck[pageId]) return null;
        // The page read a frame is taken under: the n-th answer is `probes[n]` over a clean page.
        const n = reads++;
        return { result: { type: "object", value: { title: "Receipt", text: "Total 10 EUR", extras: "", passwordFilled: false, host: "billing.example.com", ...probes[n] } } };
      }
      case "Page.getLayoutMetrics":
        return { cssContentSize: content };
      case "Page.bringToFront":
        return {};
      case "Page.captureScreenshot": {
        const clip = params.clip ?? { width: content.width, height: content.height };
        return { data: fakeJpeg(clip.width, clip.height).toString("base64") };
      }
      default:
        return { error: `unexpected method ${method}` };
    }
  }

  server.on("upgrade", (req, socket) => {
    const refuse = (code) => socket.end(`HTTP/1.1 ${code} Refused\r\nConnection: close\r\n\r\n`);
    const match = front ? /^\/cdp-raw\/devtools\/page\/([A-Za-z0-9_-]+)$/.exec(req.url) : /^\/devtools\/page\/([A-Za-z0-9_-]+)$/.exec(req.url);
    if (!match || !pageById(match[1])) return refuse(404);
    if (front && req.headers.authorization !== `Bearer ${front.token}`) return refuse(401);
    upgrades.push({ url: req.url, authorization: req.headers.authorization });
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
        commands.push({ method: msg.method, params: msg.params });
        const send = (message) => socket.write(frame(JSON.stringify(message)));
        const result = answer(msg, match[1], send);
        if (result) send(result.error ? { id: msg.id, error: { message: result.error } } : { id: msg.id, result });
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    commands,
    closed,
    upgrades,
    methods: () => commands.map((c) => c.method),
    openStreams: () => streams.size,
    async close() {
      for (const s of sockets) s.destroy();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      port = 0;
      await closed;
    },
  };
}
