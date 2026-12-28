import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, pbkdf2Sync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { connectPostgres, scramClient } from "./pg.mjs";
import { accountOf } from "./database.mjs";

// The exchange of RFC 7677, section 3 (user "user", password "pencil").
const NONCE = "rOprNGfwEbeRWgbNEkqO";
const SERVER_FIRST = "r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096";
const SERVER_FINAL = "v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=";

test("SCRAM-SHA-256 answers the RFC's exchange with its proof, and only the server's own signature proves the server", () => {
  const client = scramClient("pencil", { nonce: NONCE, user: "user" });
  assert.equal(client.first, `n,,n=user,r=${NONCE}`);
  assert.equal(client.proves(SERVER_FINAL), false, "nothing is proven before the challenge");
  assert.equal(client.final(SERVER_FIRST), "c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=");
  assert.equal(client.proves(SERVER_FINAL), true);
  assert.equal(client.proves("v=AAAA"), false);
  assert.throws(() => scramClient("pencil", { nonce: "another" }).final(SERVER_FIRST), /does not answer this client/);
});

/** A server that reads the SSLRequest and answers with `answer`, then records whether anything else was sent. */
async function refusingTls(answer) {
  const seen = [];
  const server = createServer((socket) => {
    socket.on("data", (chunk) => {
      seen.push(chunk);
      if (seen.length === 1) socket.write(answer);
      else socket.end();
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { seen, port: server.address().port, close: () => server.close() };
}

const int32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const packet = (type, body = Buffer.alloc(0)) => Buffer.concat([Buffer.from(type, "latin1"), int32(body.length + 4), body]);
const auth = (kind, data = "") => packet("R", Buffer.concat([int32(kind), Buffer.from(data)]));
const READY = packet("Z", Buffer.from("I"));
const PASSWORD = ["s3", "cret"].join("");

/**
 * A server of the protocol as far as a sign-in and one query. `lie` changes one step of an honest SCRAM exchange. `tls` holds a key and certificate it upgrades with. What the client
 * sent after its startup is kept in `sent`.
 */
async function fakePostgres({ lie = null, tls = null } = {}) {
  const sent = [];
  const talk = (socket) => {
    let started = false;
    let first = null;
    let buffer = Buffer.alloc(0);
    let serverFirst = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!started) {
        if (buffer.length < 4 || buffer.length < buffer.readInt32BE(0)) return;
        started = true;
        buffer = Buffer.alloc(0);
        if (lie === "early ready") return socket.write(READY);
        if (lie === "cleartext") return socket.write(auth(3));
        if (lie === "no password asked") return socket.write(Buffer.concat([auth(0), READY]));
        return socket.write(auth(10, "SCRAM-SHA-256\0\0"));
      }
      while (buffer.length >= 5 && buffer.length >= buffer.readInt32BE(1) + 1) {
        const length = buffer.readInt32BE(1);
        const type = String.fromCharCode(buffer[0]);
        const body = buffer.subarray(5, length + 1);
        buffer = buffer.subarray(length + 1);
        sent.push({ type, body: body.toString("latin1") });
        if (type === "Q") socket.write(Buffer.concat([packet("D", Buffer.concat([Buffer.from([0, 1]), int32(2), Buffer.from("42")])), packet("C", Buffer.from("SELECT 1\0")), READY]));
        if (type !== "p") continue;
        if (first === null) {
          first = body.subarray(body.indexOf(0) + 5).toString().slice("n,,".length);
          serverFirst = `r=${first.split(",r=")[1]}srv,s=${Buffer.from("salt").toString("base64")},i=${lie === "iterations" ? 2_000_000 : 4096}`;
          socket.write(auth(11, serverFirst));
          continue;
        }
        const salted = pbkdf2Sync(PASSWORD, "salt", 4096, 32, "sha256");
        const serverKey = createHmac("sha256", salted).update("Server Key").digest();
        const clientFinal = body.toString();
        const exchange = `${first},${serverFirst},${clientFinal.slice(0, clientFinal.indexOf(",p="))}`;
        const proof = `v=${createHmac("sha256", serverKey).update(exchange).digest("base64")}`;
        if (lie === "no proof") socket.write(Buffer.concat([auth(0), READY]));
        else socket.write(Buffer.concat([auth(12, lie === "wrong proof" ? "v=AAAA" : proof), auth(0), READY]));
      }
    });
  };
  const server = createServer((socket) => {
    if (!tls) return talk(socket);
    socket.once("data", () => {
      socket.write("S");
      talk(new TLSSocket(socket, { isServer: true, ...tls }));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { sent, account: { host: "127.0.0.1", port: server.address().port, user: "app", password: PASSWORD, database: "memory", timeoutMs: 5000 }, close: () => server.close() };
}

test("a server that proves it knows the password is signed in to and queried, in clear and over TLS; verify-full refuses a certificate no authority vouches for", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pg-tls-"));
  try {
    execFileSync("openssl", ["req", "-new", "-x509", "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(dir, "key"), "-out", join(dir, "crt")], { stdio: "ignore" });
    const tls = { key: readFileSync(join(dir, "key")), cert: readFileSync(join(dir, "crt")) };
    for (const [options, sslmode] of [[{}, "disable"], [{ tls }, "require"], [{ tls }, "prefer"]]) {
      const server = await fakePostgres(options);
      try {
        const session = await connectPostgres({ ...server.account, sslmode });
        assert.deepEqual(await session.query("select 42"), [["42"]], sslmode);
        session.close();
      } finally {
        server.close();
      }
    }
    const server = await fakePostgres({ tls });
    try {
      await assert.rejects(connectPostgres({ ...server.account, sslmode: "verify-full" }), /self.signed certificate/);
      assert.deepEqual(server.sent, [], "nothing of the sign-in reaches a server that is not the one named");
    } finally {
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server that lies is refused: no proof, a wrong one, ready before the sign-in ends, no sign-in at all, an endless hashing; the password never goes out in clear", async () => {
  for (const [lie, why] of [
    ["no proof", /without proving/], ["wrong proof", /did not prove/], ["early ready", /ready before the sign-in ended/], ["no password asked", /without proving/],
    ["iterations", /2000000 iterations/], ["cleartext", /password in clear/],
  ]) {
    const server = await fakePostgres({ lie });
    try {
      await assert.rejects(connectPostgres(server.account), why, lie);
      assert.ok(!server.sent.some((m) => m.body.includes(PASSWORD)), lie);
    } finally {
      server.close();
    }
  }
  // The bundled account, on the loopback, is asked for its password in clear and gives it.
  const server = await fakePostgres({ lie: "cleartext" });
  try {
    void connectPostgres({ ...server.account, cleartext: true, timeoutMs: 200 }).catch(() => {});
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(server.sent[0]?.body, `${PASSWORD}\0`);
  } finally {
    server.close();
  }
});

test("sslmode=require never signs in in clear: a server with no TLS is refused before the user is named, and bytes slipped in beside its answer are too", async () => {
  for (const [sslmode, answer, why] of [["require", "N", /offers no TLS/], ["verify-full", "N", /offers no TLS.*verify-full/], ["require", "SR", /more than one byte/]]) {
    const server = await refusingTls(answer);
    try {
      await assert.rejects(connectPostgres({ host: "127.0.0.1", port: server.port, user: "app", password: "x", database: "memory", sslmode, timeoutMs: 5000 }), why);
      assert.equal(server.seen.length, 1, "nothing after the request");
      assert.equal(server.seen[0].readInt32BE(4), 80877103);
    } finally {
      server.close();
    }
  }
});

test("the map signs in to the bundled database in clear, and to an outside one as its URL says, taking TLS when offered", () => {
  assert.deepEqual(accountOf({}), { host: "127.0.0.1", port: 5432, user: "hindsight", password: "hindsight", database: "hindsight", sslmode: "disable", cleartext: true });
  const env = { HINDSIGHT_API_DATABASE_URL: "postgresql://app@db.example.test:6000/memory" };
  assert.deepEqual(accountOf(env), { host: "db.example.test", port: 6000, user: "app", password: "", database: "memory", sslmode: "prefer" });
  assert.equal(accountOf({ HINDSIGHT_API_DATABASE_URL: `${env.HINDSIGHT_API_DATABASE_URL}?sslmode=require` }).sslmode, "require");
});
