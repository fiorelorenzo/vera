// LOR-1170: the certificate authority of one run's proxy is trusted for the hosts of its injected keys and for nothing else. Proved against the TLS stack that will use it (OpenSSL under Node), not against this file's own reading.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, connect } from "node:tls";
import { createSecureContext } from "node:tls";
import { createAuthority, createRunCa } from "./egress-ca.mjs";

/** Serves `context` and connects as a client that trusts `ca` only and asks for `servername`; resolves `{ ok }` or `{ error }`. */
async function handshake({ context, ca, servername }) {
  const server = createServer({ SNICallback: (name, cb) => cb(null, context) }, (socket) => socket.end("ok"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await new Promise((resolve) => {
      const client = connect({ port: server.address().port, host: "127.0.0.1", servername, ca }, () => {
        client.end();
        resolve({ ok: client.authorized });
      });
      client.on("error", (error) => resolve({ error: error.message }));
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a client that trusts the run's authority accepts the certificate for a host of its keys", async () => {
  const ca = createRunCa(["api.example.com"]);
  assert.deepEqual(await handshake({ context: ca.context("api.example.com"), ca: ca.certPem, servername: "api.example.com" }), { ok: true });
});

test("the authority is permitted for its hosts alone: a certificate it signs for another name is refused by the client, not by this code", async () => {
  const authority = createAuthority(["api.example.com"]);
  // The authority is made to sign a name it does not permit: the name constraint in ITS CERTIFICATE is what refuses it.
  const forged = createSecureContext(authority.issue("bank.example.org"));
  const refused = await handshake({ context: forged, ca: authority.certPem, servername: "bank.example.org" });
  assert.match(refused.error ?? "", /permitted subtree|name constraints|CERT_|certificate/i, refused.error);
  assert.equal(refused.ok, undefined);
  // Not even a sibling name under the same registrable domain.
  const sibling = await handshake({ context: createSecureContext(authority.issue("other.example.com")), ca: authority.certPem, servername: "other.example.com" });
  assert.ok(sibling.error, "other.example.com is not api.example.com");
});

test("the run's authority makes certificates only for the hosts it was made for, and another run's authority does not vouch for this one's", async () => {
  const mine = createRunCa(["api.example.com"]);
  assert.throws(() => mine.context("elsewhere.example.com"), /not a host of this run's injected keys/);
  const other = createRunCa(["api.example.com"]);
  const crossed = await handshake({ context: mine.context("api.example.com"), ca: other.certPem, servername: "api.example.com" });
  assert.ok(crossed.error, "each run has an authority of its own");
  assert.notEqual(mine.certPem, other.certPem);
});

test("what cannot be a name in a certificate is refused when the authority is made", () => {
  for (const host of ["localhost", "10.0.0.1", "*.example.com", "a b.example.com", "api.example.com:443", ""]) assert.throws(() => createRunCa([host]), /not a host name/, host);
  assert.deepEqual(createRunCa([]).hosts, [], "no keys, no hosts: nothing to end TLS for");
});
