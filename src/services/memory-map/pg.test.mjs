import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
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

test("sslmode=require never signs in in clear: a server with no TLS is refused before the user is named, and bytes slipped in beside its answer are too", async () => {
  for (const [answer, why] of [["N", /offers no TLS/], ["SR", /more than one byte/]]) {
    const server = await refusingTls(answer);
    try {
      await assert.rejects(connectPostgres({ host: "127.0.0.1", port: server.port, user: "app", password: "x", database: "memory", sslmode: "require", timeoutMs: 5000 }), why);
      assert.equal(server.seen.length, 1, "nothing after the request");
      assert.equal(server.seen[0].readInt32BE(4), 80877103);
    } finally {
      server.close();
    }
  }
});

test("the map signs in to the bundled database in clear, and to an outside one as its URL says, taking TLS when offered", () => {
  assert.deepEqual(accountOf({}), { host: "127.0.0.1", port: 5432, user: "hindsight", password: "hindsight", database: "hindsight", sslmode: "disable" });
  const env = { HINDSIGHT_API_DATABASE_URL: "postgresql://app@db.example.test:6000/memory" };
  assert.deepEqual(accountOf(env), { host: "db.example.test", port: 6000, user: "app", password: "", database: "memory", sslmode: "prefer" });
  assert.equal(accountOf({ HINDSIGHT_API_DATABASE_URL: `${env.HINDSIGHT_API_DATABASE_URL}?sslmode=require` }).sslmode, "require");
});
