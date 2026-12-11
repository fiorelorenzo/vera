// A forwarder from a TCP port to a Unix socket (LOR-816): each connection to the port is piped to the socket, both ways, and closed when either side is. Nothing is
// inspected and nothing is added. It is how a program that speaks HTTP to a host and port (a coding agent, Hindsight) reaches a service that listens on a socket in a
// directory it was given: the program is told `http://127.0.0.1:<port>` (or the forwarder's address on a bridge), and a host firewall has nothing to say about a file.
//
// A socket that is not there, or that nobody listens on, is an error the caller sees at once: the connection is closed (a client reads it as a reset, not a hang) and `onError`
// is told why, so a log can name the socket. Two places run it: `packages/harness-local/agent-entry.mjs` inside an agent's container, and `packages/install/socket-forward.mjs`
// as the `hindsight-relay` service.
import { createServer, connect } from "node:net";

/**
 * @param {{ socketPath: string, onError?: (err: Error) => void }} options
 * @returns {import("node:net").Server} not listening yet.
 */
export function createSocketForward({ socketPath, onError = () => {} }) {
  // Half-open on both sides: a client that has sent all it has and ends its side still reads the whole answer (a plain `net` socket would end its own side the moment it is told).
  const live = new Set();
  const server = createServer({ allowHalfOpen: true }, (client) => {
    live.add(client);
    client.once("close", () => live.delete(client));
    const upstream = connect({ path: socketPath, allowHalfOpen: true });
    client.on("error", () => upstream.destroy());
    upstream.on("error", (err) => {
      onError(new Error(`${socketPath}: ${err.code === "ENOENT" ? "no such socket" : err.code === "ECONNREFUSED" ? "nothing listens on it" : err.message}`));
      client.destroy();
    });
    // A side that ends cleanly ends the other once what it sent is delivered (`pipe`); a side that fails or goes away takes the other with it. The service's close does not destroy the
    // client here: that would drop the last of its answer still in flight.
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("close", () => upstream.destroy());
  });
  // The same name `http.Server` has, so that `close` can end the connections that are still open instead of waiting for their clients.
  server.closeAllConnections = () => { for (const client of live) client.destroy(); };
  return server;
}

/**
 * `<port>=<socket path>,<port>=<socket path>`: one forward per entry. A path holds no comma.
 * @param {string} text
 * @returns {{ port: number, socketPath: string }[]}
 */
export function parseSocketForwards(text) {
  return String(text ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((entry) => {
    const m = /^(\d{1,5})=(\/\S+)$/.exec(entry);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > 65535) throw new Error(`socket-forward: "${entry}" is not <port>=<absolute socket path>`);
    return { port: Number(m[1]), socketPath: m[2] };
  });
}

/**
 * Starts every forward on `host` and resolves when all are listening; rejects (and closes what it had opened) when one cannot be, naming the port.
 * @param {{ port: number, socketPath: string }[]} forwards
 * @param {{ host: string, onError?: (err: Error) => void }} options

 * @returns {Promise<{ ports: number[], close: () => Promise<void> }>} `ports` are the ports bound, in order (a forward asked for port 0 is given one).
 */
export async function listenForwards(forwards, { host, onError }) {
  const servers = [];
  const close = () => Promise.all(servers.map((server) => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }))).then(() => undefined);
  try {
    for (const { port, socketPath } of forwards) {
      const server = createSocketForward({ socketPath, onError });
      servers.push(server);
      await new Promise((resolve, reject) => {
        server.once("error", (err) => reject(new Error(`socket-forward: cannot listen on ${host}:${port}: ${err.message}`)));
        server.listen(port, host, resolve);
      });
    }
  } catch (err) {
    await close();
    throw err;
  }
  return { ports: servers.map((server) => server.address().port), close };
}
