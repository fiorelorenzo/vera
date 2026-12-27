// A Postgres client of only what the map service needs: one connection, the simple query protocol, a password (in clear to the bundled database over the loopback, SCRAM-SHA-256 to an
// outside one, over TLS when its URL asks or the server offers it, its certificate checked for `verify-full`), text results, one row at a time (so that the vectors of a whole archive are never held twice). The session is read
// only. No library: the product image carries none and this is the one place that speaks Postgres.
import { connect as tcp, isIP } from "node:net";
import { connect as tls } from "node:tls";
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

const PROTOCOL = 196608;
/** The code an SSLRequest carries in the place of a protocol version. */
const SSL_REQUEST = 80877103;
/** The most hashing a server may ask of a sign-in (Postgres makes 4096 by default): the count is the server's word, and the hashing blocks the process. */
const MAX_ITERATIONS = 1_000_000;

/**
 * The client's half of a SCRAM-SHA-256 exchange (RFC 5802, RFC 7677), with no channel binding. Postgres takes the user from the startup message, so its name here is empty.
 * `proves` checks the server's last message: a server that does not know the password cannot make it.
 */
export function scramClient(password, { nonce = randomBytes(18).toString("base64"), user = "" } = {}) {
  const bare = `n=${user},r=${nonce}`;
  let expected = null;
  return {
    first: `n,,${bare}`,
    final(serverFirst) {
      const fields = Object.fromEntries(serverFirst.split(",").map((field) => [field[0], field.slice(2)]));
      if (!fields.r?.startsWith(nonce) || !fields.s || !(Number(fields.i) > 0)) throw new Error("postgres: a password challenge that does not answer this client");
      if (Number(fields.i) > MAX_ITERATIONS) throw new Error(`postgres: a password challenge of ${fields.i} iterations, over ${MAX_ITERATIONS}`);
      const salted = pbkdf2Sync(password.normalize("NFKC"), Buffer.from(fields.s, "base64"), Number(fields.i), 32, "sha256");
      const keyed = (name) => createHmac("sha256", salted).update(name).digest();
      const clientKey = keyed("Client Key");
      const withoutProof = `c=biws,r=${fields.r}`;
      const exchange = `${bare},${serverFirst},${withoutProof}`;
      const sign = (key) => createHmac("sha256", key).update(exchange).digest();
      const signature = sign(createHash("sha256").update(clientKey).digest());
      expected = `v=${sign(keyed("Server Key")).toString("base64")}`;
      return `${withoutProof},p=${Buffer.from(clientKey.map((byte, i) => byte ^ signature[i])).toString("base64")}`;
    },
    proves: (serverFinal) => expected !== null && serverFinal === expected,
  };
}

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
 * Queries run one at a time in the order they are made. `sslmode` is libpq's: `disable` speaks in clear, `prefer` takes TLS when the server offers it, `require` insists (neither
 * checks the server's certificate, as libpq does not for these), `verify-full` insists and checks it, and the host's name, against the public authorities.
 * A password is sent in clear only with `cleartext` (the bundled account on the loopback); otherwise a server that was given a password proves it knows it, or is refused.
 */
export function connectPostgres({ host = "127.0.0.1", port = 5432, user, password, database, sslmode = "disable", cleartext = false, timeoutMs = 120_000 }) {
  return new Promise((resolve, reject) => {
    const plain = tcp({ host, port });
    // The stream the protocol runs on: the TCP one, or the TLS one wrapped around it.
    let socket = plain;
    let buffer = Buffer.alloc(0);
    let current = null;
    let ready = false;
    let failed = null;
    let tail = Promise.resolve();
    let scram = null;
    let proven = false;
    let signedIn = false;

    // The silence that is a failure is one while something is waited for: between queries the connection may be quiet for as long as it likes.
    const waiting = (on) => socket.setTimeout(on ? timeoutMs : 0);

    const fail = (err) => {
      failed ??= err;
      socket.destroy();
      if (!ready) reject(failed);
      current?.reject(failed);
      current = null;
    };

    /** One authentication request: the password in clear (3), or a SCRAM exchange (10 offers it, 11 challenges, 12 is the server's proof), and 0 once signed in. */
    const authenticate = (body) => {
      const kind = body.readInt32BE(0);
      const data = body.subarray(4).toString("utf8");
      if (kind === 3) {
        if (cleartext) socket.write(message("p", strings(password)));
        else fail(new Error("postgres asks for the password in clear, which only the bundled database is answered: the server needs scram-sha-256"));
      }
      else if (kind === 10) {
        if (!data.split("\0").includes("SCRAM-SHA-256")) return fail(new Error("postgres offers no SCRAM-SHA-256 sign-in"));
        scram = scramClient(password);
        const first = Buffer.from(scram.first);
        const length = Buffer.alloc(4);
        length.writeInt32BE(first.length);
        socket.write(message("p", Buffer.concat([strings("SCRAM-SHA-256"), length, first])));
      } else if (kind === 11 && scram) socket.write(message("p", Buffer.from(scram.final(data))));
      else if (kind === 12 && scram) {
        proven = scram.proves(data);
        if (!proven) fail(new Error("postgres did not prove it knows the password: this is not the server the URL names"));
      } else if (kind === 0) {
        if (!proven && (scram || (password && !cleartext))) fail(new Error("postgres ended the sign-in without proving it knows the password"));
        else signedIn = true;
      } else fail(new Error(`postgres asks for an authentication this client does not speak (${kind})`));
    };

    const handle = (type, body) => {
      if (type === "R") authenticate(body);
      else if (type === "E") {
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
          if (!signedIn) return fail(new Error("postgres says it is ready before the sign-in ended"));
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

    const watch = (stream) => {
      stream.on("timeout", () => fail(new Error("postgres did not answer in time")));
      stream.on("error", fail);
      stream.on("close", () => fail(new Error("postgres closed the connection")));
    };
    /** Speaks the protocol on `socket`: the startup message, then what comes back. */
    const start = () => {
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
      const version = Buffer.alloc(4);
      version.writeInt32BE(PROTOCOL);
      socket.write(message("", Buffer.concat([version, strings("user", user, "database", database, "default_transaction_read_only", "on"), Buffer.from([0])])));
    };

    watch(plain);
    waiting(true);
    plain.once("connect", () => {
      if (sslmode === "disable") return start();
      const request = Buffer.alloc(4);
      request.writeInt32BE(SSL_REQUEST);
      plain.once("data", (answer) => {
        // One byte, and nothing after it: bytes that came with it were not protected by the TLS that follows.
        if (answer.length !== 1) return fail(new Error("postgres answered the TLS request with more than one byte"));
        if (answer[0] !== 0x53) return sslmode === "prefer" ? start() : fail(new Error(`postgres offers no TLS, and the URL asks for sslmode=${sslmode}`));
        waiting(false);
        // `host` is what the certificate's name is checked against; an address is no `servername`.
        socket = tls({ socket: plain, host, ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: sslmode === "verify-full" });
        watch(socket);
        waiting(true);
        socket.once("secureConnect", start);
      });
      plain.write(message("", request));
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
