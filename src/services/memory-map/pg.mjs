// A Postgres client of only what the map service needs: one connection, the simple query protocol, a password over the loopback, text results, one row at a time (so that the vectors of a
// whole archive are never held twice). The session is read only. No library: the product image carries none and this is the one place that speaks Postgres.
import { connect as tcp } from "node:net";

const PROTOCOL = 196608;

/** The `name\0value\0...` body of a message's strings, as a buffer. */
const strings = (...parts) => Buffer.from(parts.map((p) => `${p}\0`).join(""));

function message(type, body) {
  const head = Buffer.alloc(type ? 5 : 4);
  let at = 0;
  if (type) at = head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, at);
  return Buffer.concat([head, body]);
}

/** The text of an ErrorResponse (its `M` field). */
function errorText(body) {
  const field = body.toString("utf8").split("\0").find((f) => f.startsWith("M"));
  return field ? field.slice(1) : "unknown error";
}

/** The columns of a DataRow, each a string or null. */
function columns(body) {
  const count = body.readInt16BE(0);
  const out = new Array(count);
  let at = 2;
  for (let i = 0; i < count; i += 1) {
    const length = body.readInt32BE(at);
    at += 4;
    out[i] = length < 0 ? null : body.toString("utf8", at, at + length);
    at += Math.max(0, length);
  }
  return out;
}

/** A literal for a query (standard conforming strings, Postgres's default). */
export const literal = (value) => `'${String(value).replaceAll("\0", "").replaceAll("'", "''")}'`;

/**
 * Connects, and resolves to `{ query(sql, onRow?), close() }`. `query` resolves to the rows, or, with `onRow`, hands each to it and resolves to nothing.
 * Queries run one at a time in the order they are made.
 */
export function connectPostgres({ host = "127.0.0.1", port = 5432, user, password, database, timeoutMs = 120_000 }) {
  return new Promise((resolve, reject) => {
    const socket = tcp({ host, port });
    let buffer = Buffer.alloc(0);
    let current = null;
    let ready = false;
    let failed = null;
    let tail = Promise.resolve();

    // The silence that is a failure is one while something is waited for: between queries the connection may be quiet for as long as it likes.
    const waiting = (on) => socket.setTimeout(on ? timeoutMs : 0);

    const fail = (err) => {
      failed ??= err;
      socket.destroy();
      if (!ready) reject(failed);
      current?.reject(failed);
      current = null;
    };

    const handle = (type, body) => {
      if (type === "R") {
        const kind = body.readInt32BE(0);
        if (kind === 3) socket.write(message("p", strings(password)));
        else if (kind !== 0) fail(new Error(`postgres asks for an authentication this client does not speak (${kind})`));
      } else if (type === "E") {
        const err = new Error(`postgres: ${errorText(body)}`);
        if (current) current.error = err;
        else fail(err);
      } else if (type === "D") {
        if (!current) return;
        if (current.onRow) current.onRow(columns(body));
        else current.rows.push(columns(body));
      } else if (type === "Z") {
        waiting(false);
        if (!ready) {
          ready = true;
          resolve({ query, close });
          return;
        }
        const done = current;
        current = null;
        if (done?.error) done.reject(done.error);
        else done?.resolve(done.onRow ? undefined : done.rows);
      }
    };

    socket.on("timeout", () => fail(new Error("postgres did not answer in time")));
    waiting(true);
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("postgres closed the connection")));
    socket.on("data", (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      let at = 0;
      try {
        while (buffer.length - at >= 5) {
          const length = buffer.readInt32BE(at + 1);
          if (buffer.length - at < length + 1) break;
          handle(String.fromCharCode(buffer[at]), buffer.subarray(at + 5, at + 1 + length));
          at += length + 1;
        }
      } catch (err) {
        fail(err);
      }
      buffer = buffer.subarray(at);
    });
    socket.on("connect", () => {
      const version = Buffer.alloc(4);
      version.writeInt32BE(PROTOCOL);
      socket.write(message("", Buffer.concat([version, strings("user", user, "database", database, "default_transaction_read_only", "on"), Buffer.from([0])])));
    });

    function query(sql, onRow) {
      const run = tail.then(
        () =>
          new Promise((done, broke) => {
            if (failed) return broke(failed);
            current = { rows: [], onRow, resolve: done, reject: broke };
            waiting(true);
            socket.write(message("Q", strings(sql)));
          }),
      );
      tail = run.catch(() => {});
      return run;
    }

    function close() {
      failed ??= new Error("postgres connection closed");
      socket.end(message("X", Buffer.alloc(0)));
    }
  });
}
