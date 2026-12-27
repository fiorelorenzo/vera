// The service's end of a desktop's way in (docs/develop/servers/desktop-container.md, "The way in"): it listens on a socket in a directory the
// desktop is bound read-only, the desktop's front connects, and one call takes one of those connections. Whoever is on the other end may be a
// taken-over desktop, so what it can make this process hold is bounded: the connections open at once, those waiting for a call, how long they
// wait, and what is read of one nothing was asked on.
import { chmodSync, closeSync, openSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { DESKTOP_SOCKET } from "./desktop-shape.mjs";

/** Connections open at once, calls in progress included; past it the next is closed as it arrives. */
export const LINK_CONNECTIONS = 16;
/** Connections held for the next call. */
export const LINK_WAITING = 4;
const IDLE_MS = 60_000;

/** Nothing is due from a desktop before it is asked: whatever it says unasked ends the connection. */
function unasked() {
  this.destroy();
}

/**
 * Listens in `dir`, which this process alone writes. `close` ends every connection and every call waiting for one.
 * @returns {Promise<{ call: (options: { method?: string, path: string, headers?: object, body?: string | Buffer, signal?: AbortSignal }) => Promise<import("node:http").IncomingMessage>, close: () => void }>}
 */
export async function desktopLink(dir, { idleMs = IDLE_MS } = {}) {
  const sockets = new Set();
  const waiting = [];
  const takers = [];
  let closed = false;

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      const at = waiting.indexOf(socket);
      if (at !== -1) waiting.splice(at, 1);
    });
    const taker = takers.shift();
    if (taker) return taker.take(socket);
    if (waiting.length >= LINK_WAITING) return socket.destroy();
    socket.once("data", unasked);
    socket.setTimeout(idleMs, unasked);
    waiting.push(socket);
  });
  server.maxConnections = LINK_CONNECTIONS;

  // Bound through a descriptor of the directory: a Unix socket's path is at most 107 bytes, and the workspace's may be longer.
  const fd = openSync(dir, "r");
  const path = `/proc/self/fd/${fd}/${DESKTOP_SOCKET}`;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ path, backlog: LINK_CONNECTIONS }, resolve);
    });
    // The desktop may run as another user than this service; the directory is what keeps everyone else out.
    chmodSync(path, 0o666);
  } catch (error) {
    server.close();
    closeSync(fd);
    throw error;
  }

  /** The next connection for a call: one waiting, else the next to arrive. */
  function take(signal) {
    if (closed) return Promise.reject(new Error("the desktop is gone"));
    signal?.throwIfAborted();
    const socket = waiting.shift();
    if (socket) {
      socket.removeListener("data", unasked);
      socket.setTimeout(0);
      socket.removeListener("timeout", unasked);
      return Promise.resolve(socket);
    }
    return new Promise((resolve, reject) => {
      const abort = () => taker.give(signal.reason);
      const taker = {
        take: (socket) => (signal?.removeEventListener("abort", abort), resolve(socket)),
        give: (reason) => {
          const at = takers.indexOf(taker);
          if (at !== -1) takers.splice(at, 1);
          reject(reason);
        },
      };
      signal?.addEventListener("abort", abort, { once: true });
      takers.push(taker);
    });
  }

  return {
    async call({ method = "GET", path, headers = {}, body, signal }) {
      const socket = await take(signal);
      return new Promise((resolve, reject) => {
        // No agent, so one request to a connection, which is closed with its answer.
        const req = request({ createConnection: () => socket, method, path, headers, signal }, (answer) => {
          answer.on("close", () => socket.destroy());
          resolve(answer);
        });
        req.on("error", reject);
        // An answer that switches protocols closes the connection with neither a response nor an error.
        req.on("close", () => reject(new Error("the desktop's front did not answer")));
        req.end(body);
      });
    },
    close() {
      if (closed) return;
      closed = true;
      // The server unlinks the socket through the descriptor's path as it closes, so the descriptor goes after.
      server.close(() => closeSync(fd));
      for (const socket of sockets) socket.destroy();
      for (const taker of [...takers]) taker.give(new Error("the desktop is gone"));
    },
  };
}
