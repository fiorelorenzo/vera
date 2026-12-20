// The screen of a container browser, for the person who takes it over.
//
// While a handoff is open the container runs its Chrome on an X display served by Xtigervnc (runtime.mjs starts both when it opens and removes them
// when it closes; until then the profile is a headless shell with no display at all). The VNC server takes no password and
// listens on the container's own loopback; this file is the only way out of it, and it is shut until a handoff opens it:
//
//   escalation service -> 127.0.0.1:<published front port> -> egress sidecar's pipe -> front.mjs -> `GET /websockify`
//                                                                                    -> this file's WebSocket-to-TCP bridge
//                                                                                    -> Xtigervnc on 127.0.0.1:5900
//
// What it refuses, and why:
//   - a socket while no handoff is open (`POST /screen {"action":"open"}` opens it, `close` and the deadline shut it), so the
//     display is not reachable at all in between;
//   - a connection that arrives from this container's own loopback: Chrome, and anything a page makes it do, lives there;
//     the only legitimate peer is the egress sidecar, which is on the internal network, never on loopback;
//   - more than MAX_SOCKETS at once.
// Closing cuts every socket at once. A handoff that is never closed shuts itself after MAX_OPEN_MS.
//
// Nothing here is a general proxy: the RFB stream is carried as binary WebSocket messages, which is what websockify does for
// noVNC, and the screen route of the escalation service (`src/services/escalation/screen-route.mjs`) is written against that.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { connect } from "node:net";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_SOCKETS = 3;
/** Longer than any handoff's own window (20 minutes by default), so the service's deadline is always the one that fires. */
export const MAX_OPEN_MS = 60 * 60 * 1000;
const MAX_MESSAGE = 16 * 1024 * 1024;

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

// What `screen-fit.mjs` asks of the display, and nothing else: a listing, a custom mode, and the switch to it and back.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NUM = /^\d{1,5}$/;
const XRANDR = [
  (a) => a.length === 0,
  (a) => a.length === 11 && a[0] === "--newmode" && NAME.test(a[1]) && NUM.test(a[2]) && a.slice(3).every((n) => NUM.test(n)),
  (a) => a.length === 3 && a[0] === "--addmode" && NAME.test(a[1]) && NAME.test(a[2]),
  (a) => a.length === 3 && a[0] === "--delmode" && NAME.test(a[1]) && NAME.test(a[2]),
  (a) => a.length === 2 && a[0] === "--rmmode" && NAME.test(a[1]),
  (a) => a.length === 4 && a[0] === "--output" && NAME.test(a[1]) && a[2] === "--mode" && NAME.test(a[3]),
];

/** Whether `args` is one of the six xrandr invocations the window fit makes. */
export const xrandrAllowed = (args) => Array.isArray(args) && args.every((a) => typeof a === "string") && XRANDR.some((ok) => ok(args));

/** One server-to-client WebSocket frame (unmasked). */
export function frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff]) : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
  return Buffer.concat([head, payload]);
}

/**
 * Incremental decoder of client-to-server frames. `push(chunk)` returns the messages it completed: `{ opcode, payload }` for a data
 * message (fragments joined), a ping or a close. A frame that is not masked, is over the size limit or has a reserved bit set is a protocol
 * error: `push` throws and the connection is dropped.
 */
export function createDecoder() {
  let buf = Buffer.alloc(0);
  let fragments = [];
  let fragmentOpcode = 0;
  let fragmentBytes = 0;
  return {
    push(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const out = [];
      for (;;) {
        if (buf.length < 2) break;
        const fin = (buf[0] & 0x80) !== 0;
        if ((buf[0] & 0x70) !== 0) throw new Error("reserved bits set");
        const opcode = buf[0] & 0x0f;
        if ((buf[1] & 0x80) === 0) throw new Error("client frame not masked");
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          const big = buf.readBigUInt64BE(2);
          if (big > BigInt(MAX_MESSAGE)) throw new Error("frame too large");
          len = Number(big);
          offset = 10;
        }
        if (len > MAX_MESSAGE) throw new Error("frame too large");
        if (buf.length < offset + 4 + len) break;
        const mask = buf.subarray(offset, offset + 4);
        const payload = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        buf = buf.subarray(offset + 4 + len);
        if (opcode >= 0x8) {
          if (!fin || len > 125) throw new Error("bad control frame");
          out.push({ opcode, payload });
          continue;
        }
        if (opcode !== 0) {
          fragmentOpcode = opcode;
          fragments = [];
          fragmentBytes = 0;
        } else if (!fragmentOpcode) throw new Error("continuation with nothing to continue");
        fragments.push(payload);
        fragmentBytes += payload.length;
        if (fragmentBytes > MAX_MESSAGE) throw new Error("message too large");
        if (fin) {
          out.push({ opcode: fragmentOpcode, payload: Buffer.concat(fragments) });
          fragmentOpcode = 0;
          fragments = [];
          fragmentBytes = 0;
        }
      }
      return out;
    },
  };
}

/**
 * @param {object} opts
 * @param {number} [opts.vncPort] - where Xtigervnc listens, on the container's loopback
 * @param {string} [opts.display] - the X display `xrandr` talks to
 * @param {(display: string, args: string[]) => Promise<string>} [opts.xrandr]
 * @param {(host: string, port: number) => import("node:net").Socket} [opts.dial]
 * @param {number} [opts.maxOpenMs]
 * @param {{ toScreen: (o: { url?: string }) => Promise<{ navigated?: boolean }>, toHeadless: () => Promise<void>, mode: () => string, switching: () => boolean }} [opts.runtime] - the browser's two forms
 *   (runtime.mjs): opening a handoff gives the profile a display, closing it takes it away. Without one the display is always there.
 * @param {boolean} [opts.refuseLoopback] - a test seam: a test's peer is on loopback
 * @param {(line: string) => void} [opts.log]
 */
export function createScreen({
  vncPort = 5900,
  display = ":1",
  xrandr = (d, args) => new Promise((resolve, reject) => execFile("xrandr", args, { env: { PATH: process.env.PATH, DISPLAY: d }, timeout: 5000 }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout)))),
  dial = (host, port) => connect({ host, port }),
  maxOpenMs = MAX_OPEN_MS,
  runtime = null,
  refuseLoopback = true,
  log = () => {},
} = {}) {
  let open = false;
  let closes = 0; // counts closes: an open that was overtaken by one must not open the screen when its swap ends
  let opening = false; // a screen is being started: a person is about to be in the profile, so it counts as open for the idle sweep
  let timer = null;
  const pairs = new Set(); // { client, upstream }

  function cut() {
    for (const { client, upstream } of pairs) {
      upstream.destroy();
      client.destroy();
    }
    pairs.clear();
  }

  function close() {
    closes++;
    open = false;
    clearTimeout(timer);
    timer = null;
    cut();
  }

  function openScreen() {
    open = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      log("screen: the handoff was never closed; shut by its deadline");
      close();
      runtime?.toHeadless().catch((err) => log(`screen: ${err.message}`));
    }, maxOpenMs);
    timer.unref();
  }

  /** The `Upgrade` of `GET /websockify`; every refusal is plain HTTP before the upgrade. */
  function upgrade(req, socket, head) {
    socket.on("error", () => socket.destroy());
    const reject = (code, text) => socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (!open) return reject(403, "Forbidden");
    if (refuseLoopback && LOOPBACK.has(req.socket.remoteAddress ?? "")) return reject(403, "Forbidden");
    if (String(req.url).split("?")[0] !== "/websockify") return reject(404, "Not Found");
    const key = req.headers["sec-websocket-key"];
    if (String(req.headers.upgrade).toLowerCase() !== "websocket" || typeof key !== "string" || req.headers["sec-websocket-version"] !== "13") return reject(400, "Bad Request");
    if (pairs.size >= MAX_SOCKETS) return reject(429, "Too Many Requests");

    const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    const chosen = offered.includes("binary") ? "binary" : offered[0];
    const upstream = dial("127.0.0.1", vncPort);
    // RFB is small messages that each wait for an answer (a dozen bytes of version, the security types, the server's init, then pointer events): Nagle's algorithm holds a small
    // segment back until the last one is acknowledged, and the peer's delayed acknowledgement makes that tens of milliseconds a hop.
    socket.setNoDelay?.(true);
    upstream.setNoDelay?.(true);
    const pair = { client: socket, upstream };
    pairs.add(pair);
    const drop = () => {
      pairs.delete(pair);
      upstream.destroy();
      socket.destroy();
    };
    upstream.on("error", drop);
    socket.on("close", drop);
    socket.on("end", drop);
    socket.pause();
    upstream.once("connect", () => {
      const accept = createHash("sha1").update(key + GUID).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${chosen ? `Sec-WebSocket-Protocol: ${chosen}\r\n` : ""}\r\n`);
      const decoder = createDecoder();
      const onData = (chunk) => {
        let messages;
        try {
          messages = decoder.push(chunk);
        } catch (err) {
          log(`screen: dropped a socket: ${err.message}`);
          return drop();
        }
        for (const { opcode, payload } of messages) {
          if (opcode === 0x8) {
            socket.end(frame(0x8, payload.subarray(0, 2)));
            return drop();
          }
          if (opcode === 0x9) socket.write(frame(0xa, payload));
          else if (opcode === 0x1 || opcode === 0x2) upstream.write(payload);
        }
      };
      if (head?.length) onData(head);
      socket.on("data", onData);
      socket.resume();
      upstream.on("data", (chunk) => {
        for (let i = 0; i < chunk.length; i += 65536) socket.write(frame(0x2, chunk.subarray(i, i + 65536)));
      });
      upstream.on("close", () => {
        if (!socket.destroyed) socket.end(frame(0x8, Buffer.from([0x03, 0xe8])));
        drop();
      });
    });
  }

  /**
   * The `POST /screen` actions (the caller has passed the bearer check).
   * @returns {Promise<{ status: number, body: object }>}
   */
  async function control(payload) {
    const action = payload?.action;
    if (action === "open") {
      let navigated;
      const generation = closes;
      if (runtime) {
        opening = true;
        try {
          ({ navigated } = await runtime.toScreen({ url: payload.url }));
        } catch (err) {
          return { status: 502, body: { error: `the browser could not be given a screen: ${err.message}` } };
        } finally {
          opening = false;
        }
      }
      // A close that came while the swap was running (the caller's door timed out and the handoff was ended) has queued the way back to headless behind this swap: no screen opens.
      if (generation !== closes) return { status: 409, body: { error: "the handoff was closed while its screen was starting" } };
      openScreen();
      return { status: 200, body: { ok: true, open: true, ...(navigated === undefined ? {} : { navigated }) } };
    }
    if (action === "close") {
      close(); // the sockets are cut at once; the browser goes back to headless after
      if (runtime) {
        try {
          await runtime.toHeadless();
        } catch (err) {
          return { status: 502, body: { error: `the browser could not go back to headless: ${err.message}` } };
        }
      }
      return { status: 200, body: { ok: true, open: false } };
    }
    if (action === "status") return { status: 200, body: { ok: true, open: open || opening, clients: pairs.size, ...(runtime ? { mode: runtime.mode() } : {}) } };
    if (action === "xrandr") {
      if (!xrandrAllowed(payload.args)) return { status: 403, body: { error: "this door carries the window fit's six xrandr calls only" } };
      try {
        return { status: 200, body: { ok: true, stdout: await xrandr(display, payload.args) } };
      } catch (err) {
        return { status: 502, body: { error: String(err.stderr || err.message).trim().slice(0, 300) } };
      }
    }
    return { status: 400, body: { error: "unknown action" } };
  }

  return { upgrade, control, close, isOpen: () => open, clients: () => pairs.size, switching: () => runtime?.switching() ?? false, orderTabs: (list) => runtime?.orderTabs?.(list) ?? list };
}
